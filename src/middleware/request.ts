import type { PluginOptions } from '../config/settings.ts';
import { BETA_HEADER, SENTINEL_HEADER } from '../constants/anthropic.ts';
import type { CacheTtlMode, ModelRef, Wire } from '../models/cache.ts';
import type {
  KeepaliveSnapshot,
  KeptWarm,
  PrimaryMessages,
  RequestKind,
} from '../models/keepalive.ts';
import type { CacheProfile } from '../models/profile.ts';
import { resolveActiveMode, sentinelMode, transformHttpRequest } from '../services/cache-ttl.ts';
import {
  type Classification,
  type Route,
  classifyRequestWithBody,
  isAnthropicProvider,
  profileForRoute,
  routeRequest,
  shouldInject,
} from '../services/classify.ts';
import type { KeepaliveEngine, RequestInfo } from '../services/keepalive-engine.ts';
import { openCodeMode } from '../services/opencode-ttl.ts';
import {
  alignPingRequest,
  keepsMessages,
  messagesToAlign,
  readMessages,
} from '../services/ping-alignment.ts';
import { answerPing, carriesPingPrompt } from '../services/ping-answer.ts';
import type { PingTracker } from '../services/ping-tracker.ts';
import type { ProfileStore } from '../services/profile-store.ts';
import { profileFor } from '../services/profiles/index.ts';
import { type SentTurn, buildRequestInfo } from '../services/request-info.ts';
import type { SettingsStore } from '../services/settings-store.ts';
import { dbg, dbgUrl } from '../utils/debug-log.ts';
import { isRecord } from '../utils/is-record.ts';

/** The fields of OpenCode's `http.request` hook event this plugin reads or writes. */
interface HttpRequestEvent {
  readonly sessionID: string;
  readonly model: ModelRef;
  readonly kind: RequestKind;
  request: Request;
  /**
   * A local answer (`@opencode/plugin` 2.4.4+): set by an earlier `http.request` hook, or by this plugin for a skipped
   * ping; the host then sends nothing. Hosts from 2.4.4 on pass it as `undefined` and older hosts leave it out, so its
   * presence is the feature test.
   */
  response?: Response;
}

interface RequestHookDeps {
  store: SettingsStore;
  engine: Pick<KeepaliveEngine, 'pingVerdict' | 'requestSent'> & {
    snapshot: (sessionID: string) => Pick<KeepaliveSnapshot, 'skipReason'>;
  };
  pings: PingTracker;
  options: PluginOptions;
  profiles: Pick<ProfileStore, 'get'>;
  /** Latest primary request messages per session, in memory only, kept while a ping may still use them. */
  primaryMessages: Map<string, PrimaryMessages>;
  /** Requests an earlier plugin answered, so the response hook leaves their answers alone; shared with it. */
  answeredElsewhere: WeakSet<Request>;
}

/** Traces a request no profile applies to, so it can be told apart from one that never reached the hook. */
function logUnhandled(
  evt: HttpRequestEvent,
  cls: Classification | undefined,
  flags: { anthropicProvider: boolean; hasSentinel: boolean }
): void {
  dbg('request.unhandled', {
    ...flags,
    classified: cls?.profile ?? null,
    kind: evt.kind,
    model: evt.model.id,
    provider: evt.model.providerID,
    sessionID: evt.sessionID,
    url: dbgUrl(evt.request.url),
    wire: cls?.wire ?? null,
  });
}

/**
 * Answers a ping overtaken by a session turn, or built too late to land before the expiry, instead of sending it: an
 * overtaken one would pay for a read the turn already refreshed, a late one for a full write of a lapsed cache. Only on
 * hosts that offer `response`; any failure sends the ping as usual. True when the ping was answered.
 */
async function answerLocally(
  evt: HttpRequestEvent,
  { engine, pings }: Pick<RequestHookDeps, 'engine' | 'pings'>,
  wire: Wire | undefined
): Promise<boolean> {
  if (wire === undefined || !('response' in evt)) return false;
  try {
    const reason = engine.pingVerdict(evt.sessionID);
    if (reason === null) return false;
    const answer = await answerPing(evt.request, wire, reason, evt.model.id);
    if (answer === undefined) return false;
    evt.response = answer;
    pings.answered(evt.request, reason);
    dbg('request.pingAnswered', { reason, sessionID: evt.sessionID });
    return true;
  } catch {
    return false;
  }
}

/** The ping's request aligned with the last primary request, or null once it was answered locally. */
async function preparePing(
  evt: HttpRequestEvent,
  deps: Pick<RequestHookDeps, 'engine' | 'pings'>,
  wire: Wire | undefined,
  primary: unknown[] | undefined
): Promise<Request | null> {
  if (await answerLocally(evt, deps, wire)) return null;
  try {
    return await alignPingRequest(evt.request, primary);
  } catch {
    return evt.request;
  }
}

/** The TTL OpenCode set on a Claude request's breakpoints; undefined when the body is unreadable or has none. */
async function openCodeTtlOf(request: Request): Promise<CacheTtlMode | undefined> {
  try {
    const parsed: unknown = JSON.parse(await request.clone().text());
    return isRecord(parsed) ? openCodeMode(parsed) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The mode a request is managed in (`source` says what decided it): a valid `x-cache-ttl` header first, then OpenCode's own `cache.ttl` when the
 * option is on and the session has no mode of its own on a rewritten Claude request, else the plugin's stored mode.
 */
async function resolveMode(
  { options, store }: Pick<RequestHookDeps, 'options' | 'store'>,
  request: Request,
  sessionID: string,
  eligible: boolean
): Promise<{ mode: CacheTtlMode; source: 'header' | 'opencode' | 'plugin' }> {
  const header = sentinelMode(request.headers.get(SENTINEL_HEADER));
  if (header !== undefined) return { mode: header, source: 'header' };
  if (options.respectOpenCodeTtl && eligible && !(await store.hasSessionMode(sessionID))) {
    const detected = await openCodeTtlOf(request);
    if (detected !== undefined) return { mode: detected, source: 'opencode' };
  }
  return { mode: await store.modeFor(sessionID), source: 'plugin' };
}

function keptWarmBy({ keepWarm, wire }: Route): KeptWarm | undefined {
  return keepWarm === undefined || wire === undefined ? undefined : { by: keepWarm.by, wire };
}

/** What the engine is told of a request that went out; `original` is the request as the host built it. */
async function sentInfo(
  original: Request,
  mode: CacheTtlMode,
  profile: CacheProfile,
  turn: SentTurn
): Promise<RequestInfo> {
  const info = buildRequestInfo(resolveActiveMode(original, mode), profile, turn);
  if (turn.isPing) info.pingPrompt = await carriesPingPrompt(original);
  return info;
}

/** `http.request`: aligns pings with the last primary request, rewrites cache TTLs, and records the request. */
function createRequestHook({
  answeredElsewhere,
  store,
  engine,
  pings,
  options,
  profiles,
  primaryMessages,
}: RequestHookDeps) {
  return async (evt: HttpRequestEvent): Promise<void> => {
    // Answered by another plugin, so nothing reaches the provider: no cache to rewrite or to treat as refreshed.
    if (evt.response !== undefined) {
      answeredElsewhere.add(evt.request);
      return;
    }
    const ref: ModelRef = { id: evt.model.id, providerID: evt.model.providerID };
    const anthropicProvider = isAnthropicProvider(ref.providerID);
    const deps = {
      learned: (model: ModelRef) => profiles.get(model),
      patterns: options.cacheProfiles,
    };
    const cls = await classifyRequestWithBody(evt.request, ref, deps, {
      openaiWires: options.openaiCompatible,
    });
    const hasSentinel = evt.request.headers.has(SENTINEL_HEADER);
    const route = routeRequest({
      anthropicProvider,
      cls,
      hasSentinel,
      openaiCompatible: options.openaiCompatible,
    });
    const profileId = profileForRoute(route, options.openaiCompatible);
    if (profileId === undefined) {
      logUnhandled(evt, cls, { anthropicProvider, hasSentinel });
      return;
    }
    const profile = profileFor(profileId, route.keepWarm?.ttl);
    const { rewrites } = route;
    const observed = route.observedWire !== undefined;

    const { sessionID } = evt;
    const original = evt.request;
    const { mode, source: modeSource } = await resolveMode(
      { options, store },
      original,
      sessionID,
      profileId === 'anthropic' && rewrites
    );
    const isPing = observed && pings.isPing(evt.kind, sessionID);
    const pinged = observed && profile.pings;
    const keptWarm = keptWarmBy(route);

    /*
     * Alignment runs before the TTL rewrite so the copied primary messages
     * take the ping's own mode and beta header, keeping 1h ahead of 5m.
     */
    let request = original;
    if (isPing && pinged) {
      const prepared = await preparePing(
        evt,
        { engine, pings },
        route.wire,
        messagesToAlign(primaryMessages.get(sessionID), keptWarm !== undefined)
      );
      if (prepared === null) return;
      request = prepared;
    }
    if (rewrites) {
      try {
        request = await transformHttpRequest(request, mode, {
          inject: shouldInject(route, evt.kind, isPing),
          isPing,
          kind: evt.kind,
          profile,
          wire: route.transformWire ?? 'anthropic-messages',
        });
      } catch (error) {
        // The request goes out as it was rather than failing; this is the only trace of that.
        // oxlint-disable-next-line no-console -- server plugins have no log API; the host's docs use console, which lands in its log
        console.warn(
          '[opencode-cache-manager] cache rewrite failed, request sent unchanged:',
          error
        );
      }
    }
    evt.request = request;
    dbg('request.hook', {
      beta: request.headers.get(BETA_HEADER),
      inject: shouldInject(route, evt.kind, isPing),
      isPing,
      kind: evt.kind,
      mode,
      modeSource,
      model: ref.id,
      observed,
      profile: profileId,
      provider: ref.providerID,
      rewrites,
      rewritten: request !== original,
      sessionID,
      url: dbgUrl(request.url),
    });
    if (!observed) return;

    try {
      if (evt.kind === 'compaction') primaryMessages.delete(sessionID);
      if (pinged && keepsMessages(evt.kind, engine.snapshot(sessionID))) {
        const parsed = await readMessages(request);
        if (parsed) {
          primaryMessages.set(sessionID, {
            keptWarm: keptWarm !== undefined,
            messages: parsed.messages,
          });
        }
      }
      engine.requestSent(
        sessionID,
        await sentInfo(original, mode, profile, {
          isPing,
          keptWarm,
          kind: evt.kind,
          ref,
        })
      );
    } catch {
      // Keepalive bookkeeping must never fail the host's request.
    }
  };
}

export type { HttpRequestEvent, RequestHookDeps };
export { createRequestHook };
