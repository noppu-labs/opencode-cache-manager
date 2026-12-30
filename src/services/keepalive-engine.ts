import { BUILTIN_DEFAULTS, type Settings } from '../config/settings.ts';
import {
  EXPIRY_MARGIN_MS,
  HIT_RATIO,
  PING_OFFSET_MS,
  RETRY_DELAY_MS,
  TTL_MS,
} from '../constants/keepalive.ts';
import { OPENAI_TTLS } from '../constants/openai.ts';
import { ESTIMATED_RESCUE_FACTOR, SAVINGS_EXPIRY_MARGIN_MS } from '../constants/savings.ts';
import type { CacheUsage, ModelRef, Ttl } from '../models/cache.ts';
import type {
  CacheReadout,
  KeepaliveRecord,
  KeepaliveSnapshot,
  KeptWarm,
  PingSkip,
  RequestKind,
  SkipReason,
  TtlSource,
} from '../models/keepalive.ts';
import type { SavingsReadout, WriteBasis } from '../models/savings.ts';
import { dbg } from '../utils/debug-log.ts';
import type { KeepaliveStore } from './keepalive-store.ts';
import type { SavingsLedger } from './savings-ledger.ts';
import { contextTokens, grantedTtl, hasCacheActivity } from './usage.ts';

type EngineLedger = Pick<
  SavingsLedger,
  'stretchStarted' | 'pingCharged' | 'stretchRescued' | 'readout' | 'modelReadout'
>;

interface EngineDeps {
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  /** Sends one ping; rejects on failure. */
  ping: (sessionID: string) => Promise<void>;
  settings: (sessionID: string) => Promise<Settings>;
  isChild: (sessionID: string) => Promise<boolean>;
  onChange: (snapshot: KeepaliveSnapshot) => void;
  /** Told of charged pings and rescued stretches; never awaited. */
  savings?: EngineLedger;
  /** Keeps an armed session's record, so its schedule outlives a plugin reload; never awaited. */
  persist?: Pick<KeepaliveStore, 'save' | 'remove'>;
}

/** `split`: the active mode is `hybrid` on a profile that sets the TTL. */
interface RequestInfo {
  requestedTtl: Ttl | null;
  /** Set when `requestedTtl` is an assumed lifetime: the provider caches automatically and is asked for nothing. */
  keptWarm?: KeptWarm;
  isPing: boolean;
  /** The request's last message is exactly the ping prompt; only such a request can be the host's retry of a ping. */
  pingPrompt?: boolean;
  kind?: RequestKind;
  split?: boolean;
  model?: ModelRef;
}

interface PingInFlight {
  firedAt: number;
  sentAt: number | null;
  contextBefore: number | null;
}

interface ResponseInfo {
  usage: CacheUsage | undefined;
  ok: boolean;
  isPing: boolean;
  kind: RequestKind;
  stopReason?: string;
  unmanaged?: boolean;
  model?: ModelRef;
  /** The model the response named. */
  reportedModel?: string;
}

/** A return request that may rescue its stretch, decided by its response. */
interface PendingReturn {
  contextBefore: number;
  /** What the rescued stretch's cache writes are priced as. */
  basis: WriteBasis;
  /** The model of the stretch's last turn; null when unknown, which counts a return to any model. */
  model: ModelRef | null;
  /** Tokens of the long-lived prefix on a split cache; null when unknown. */
  prefix: number | null;
  split: boolean;
}

interface SessionState {
  ttl: Ttl | null;
  ttlSource: KeepaliveSnapshot['ttlSource'];
  /** Null for sessions with nothing to keep warm. */
  requestedTtl: Ttl | null;
  /** Set when the latest primary or compaction request had an assumed lifetime; `ttlSource` says whether that is the TTL in use. */
  keptWarm: KeptWarm | undefined;
  lastRequestAt: number | null;
  /** Send time of the latest request that was neither a ping nor a title, whether or not it has succeeded yet. */
  requestSentAt: number | null;
  /** Send time of the latest request (real or ping) the provider answered ok; the cache expiry is anchored here. */
  confirmedAt: number | null;
  nextPingAt: number | null;
  pingsUsed: number;
  maxPings: number;
  minContextTokens: number;
  lastPing: 'hit' | 'miss' | 'failed' | null;
  skipReason: SkipReason | null;
  contextTokens: number | null;
  lastCache: CacheReadout | null;
  cacheSeen: boolean;
  /** The latest confirmed session turn explicitly reported too little cached context for a hit. */
  insufficientCache: boolean;
  missed: boolean;
  /** A ping went, or would have gone, to another model; cleared by the next session turn. */
  modelChanged: boolean;
  /** The last primary response stopped for a tool call; cleared by the next session turn. */
  busy: boolean;
  retryAt: number | null;
  inflight: PingInFlight | null;
  /** Send time of the host's own retry of a ping whose first attempt failed; its response is judged like an in-flight ping's. */
  hostRetrySentAt: number | null;
  /** A `deps.ping` call that has not settled yet, whether or not its response was seen. */
  pingPending: boolean;
  /** A timer fired while `pingPending`; the schedule runs again once the call settles. */
  deferred: boolean;
  timer: { handle: unknown } | null;
  /** Bumped by every schedule and non-ping request; invalidates older timers and async computations. */
  generation: number;
  child: Promise<boolean> | undefined;
  /** The latest resolved child lookup; null before one resolves. */
  childResult: boolean | null;
  lastEmitted: string;
  showSavings: boolean;
  /**
   * When the cache is gone without pings: the send time of the latest confirmed primary or compaction plus its TTL, or
   * plus ESTIMATED_RESCUE_FACTOR times an estimated one, which the cache may well outlive.
   */
  originalExpiry: number | null;
  /** Hit pings on the stretch's model since the latest session turn. */
  stretchHits: number;
  /** A ping was charged since the ledger last heard of a new stretch. */
  stretchCharged: boolean;
  /** What the latest ping's cost is charged at, set when it fires. */
  pingBasis: WriteBasis | null;
  /** Bumped by every real request; a ping charged under another value was answered after its stretch ended. */
  stretch: number;
  pingStretch: number;
  /** The latest primary or compaction request ran in `hybrid` mode. */
  split: boolean;
  /** Claude split prefix: the largest 1h write of a primary or compaction response. */
  prefix1hTokens: number | null;
  /** OpenAI split prefix: the context of the first primary response on an OpenAI TTL. */
  firstPrimaryContext: number | null;
  pendingReturn: PendingReturn | null;
  model: ModelRef | null;
  /** The model of the latest primary request; null before one, also after a restart. */
  turnModel: ModelRef | null;
  /** The model of the latest primary or compaction response the provider answered ok; null before one. */
  confirmedModel: ModelRef | null;
  /** The latest request that was neither a ping nor a title failed; cleared by the next session turn sent or answered ok. */
  lastTurnFailed: boolean;
  /** The record last handed to `persist`, serialized; null when none is stored. */
  lastPersisted: string | null;
}

/** The TTL in use is an assumed lifetime, not one asked for or reported. */
function isOnEstimate(state: SessionState): boolean {
  return state.ttlSource === 'estimated';
}

function writeBasis(state: SessionState): WriteBasis | null {
  return isOnEstimate(state) ? 'estimated' : state.ttl;
}

/** The `ttlSource` of a TTL taken from the session's latest turn rather than from a response. */
function requestedSource(state: SessionState): Exclude<TtlSource, 'detected'> {
  return state.keptWarm === undefined ? 'requested' : 'estimated';
}

/** The response shows a cache, or comes from a provider that caches automatically and need not report its writes. */
function countsAsCached(state: SessionState, usage: CacheUsage): boolean {
  return state.keptWarm !== undefined || hasCacheActivity(usage);
}

function expiryWithoutPings(state: SessionState): number | null {
  if (state.ttl === null || state.requestSentAt === null) return null;
  const lifetimes = isOnEstimate(state) ? ESTIMATED_RESCUE_FACTOR : 1;
  return state.requestSentAt + lifetimes * TTL_MS[state.ttl];
}

/** The turn moves to another model, or its requested TTL to the other family (5m/1h vs 30m/12h). */
function switchesCache(
  requested: Ttl,
  before: Ttl | null,
  model: ModelRef | undefined,
  previousModel: ModelRef | null
): boolean {
  if (before !== null && OPENAI_TTLS.has(requested) !== OPENAI_TTLS.has(before)) return true;
  if (model === undefined || previousModel === null) return false;
  return !sameModel(model, previousModel);
}

/**
 * Takes the model and requested TTL of a session turn, and drops a TTL in use that no longer describes its cache: a
 * detected one when the session starts or stops being kept warm, or as `switchesCache` says; an estimate, or a
 * requested TTL on a kept-warm turn, on the next turn that asks for a TTL. An unmanaged turn (`requestedTtl: null`)
 * leaves it as it is.
 */
function followRequest(state: SessionState, info: RequestInfo): void {
  const { model, requestedTtl: requested } = info;
  const previousTtl = state.requestedTtl;
  const previousModel = state.model;
  const wasKeptWarm = state.keptWarm !== undefined;
  if (model) state.model = model;
  state.requestedTtl = requested;
  state.keptWarm = info.keptWarm;
  if (requested === null) return;
  const isKeptWarm = state.keptWarm !== undefined;
  const outdated =
    state.ttlSource === 'detected'
      ? wasKeptWarm !== isKeptWarm ||
        switchesCache(requested, previousTtl ?? state.ttl, model, previousModel)
      : isOnEstimate(state) || (isKeptWarm && state.ttlSource === 'requested');
  if (!outdated) return;
  state.ttl = requested;
  state.ttlSource = requestedSource(state);
}

function sameModel(left: ModelRef, right: ModelRef): boolean {
  return left.providerID === right.providerID && left.id === right.id;
}

function differsFromTurn(state: SessionState, model: ModelRef): boolean {
  return state.model !== null && !sameModel(model, state.model);
}

/** The session moved to another model since its latest confirmed turn, so the current model has no confirmed cache. */
function unconfirmedModel(state: SessionState): boolean {
  return (
    state.model !== null &&
    state.confirmedModel !== null &&
    !sameModel(state.model, state.confirmedModel)
  );
}

/**
 * Nothing to ping: no cache activity seen, no TTL or no anchor. Nor after a failed turn on a model other than the
 * confirmed one, since the fallback to the confirmed turn would send the ping to the new model's cold cache.
 */
function noCacheSeen(state: SessionState): boolean {
  if (!state.cacheSeen || state.ttl === null || state.lastRequestAt === null) return true;
  return state.lastTurnFailed && unconfirmedModel(state);
}

/** Records the model an ok session turn was answered on; a first answer on another model sets `cacheSeen` on its own. */
function confirmTurn(
  state: SessionState,
  model: ModelRef | null,
  usage: CacheUsage | undefined
): void {
  if (model !== null && state.confirmedModel !== null && !sameModel(model, state.confirmedModel)) {
    state.cacheSeen = usage !== undefined && countsAsCached(state, usage);
  }
  state.confirmedModel = model;
  state.lastTurnFailed = false;
}

/**
 * In `1h` mode on GPT the 30m write is the tail after the last 12h breakpoint. A 10h ping still scores a hit while that
 * tail leaves at least HIT_RATIO of the context, so a small tail keeps 12h and a large one schedules on 30m.
 */
function keeps12h(state: SessionState, usage: CacheUsage): boolean {
  const holds12h =
    (usage.write12hTokens ?? 0) > 0 || (state.ttlSource === 'detected' && state.ttl === '12h');
  const context = contextTokens(usage);
  // The same test `judgePing` applies to the 10h ping: what the 30m tail leaves must still be a hit.
  return holds12h && context - (usage.write30mTokens ?? 0) >= HIT_RATIO * context;
}

/** How the snapshot names the stop a skipped ping leaves; an overtaken one leaves none. */
const SKIP_REASONS: Record<Exclude<PingSkip, 'overtaken'>, SkipReason> = {
  'other-model': 'other-model',
  'too-late': 'too-late',
  'unmanaged': 'implicit',
};

class KeepaliveEngine {
  private readonly sessions = new Map<string, SessionState>();
  private disposed = false;

  public constructor(private readonly deps: EngineDeps) {}

  /**
   * `kind` defaults to `primary`; only `primary` and `compaction` requests decide the session's requested TTL and
   * restore its pings. Another caller's `generate` moves the expiry, and with it the next ping. A title is ignored:
   * OpenCode builds it from its own prompt, so it never reads the session's cache.
   */
  public requestSent(sessionID: string, info: RequestInfo): void {
    if (this.disposed || info.kind === 'title') return;
    const state = this.state(sessionID);

    if (info.isPing) {
      if (state.inflight) state.inflight.sentAt = this.deps.now();
      else if (
        info.pingPrompt === true &&
        state.lastPing === 'failed' &&
        state.pingStretch === state.stretch
      ) {
        state.hostRetrySentAt = this.deps.now();
      }
      return;
    }

    this.cancelTimer(state);
    state.generation++;
    // A ping or host retry sent before this request: its hit would move the anchor back.
    state.inflight = null;
    state.hostRetrySentAt = null;
    state.lastRequestAt = this.deps.now();
    state.requestSentAt = state.lastRequestAt;
    const kind = info.kind ?? 'primary';
    const sessionTurn = kind === 'primary' || kind === 'compaction';
    if (sessionTurn) {
      // Only a session turn overtakes an earlier pending return and ends the stretch; a generate call does neither.
      state.pendingReturn = this.returnCheck(state, state.lastRequestAt, info.split === true);
      this.startStretch(sessionID, state);
      state.split = info.split === true;
      state.lastTurnFailed = false;
      state.modelChanged = false;
      // Left in place, it would be emitted and make the server drop the primary messages this request just stored.
      if (state.skipReason === 'other-model') state.skipReason = null;
      state.pingsUsed = 0;
      state.lastPing = null;
      state.missed = false;
      state.busy = false;
      if (state.skipReason === 'missed' || state.skipReason === 'exhausted') {
        state.skipReason = null;
      }
      followRequest(state, info);
    }
    if (kind === 'primary' && info.model) state.turnModel = info.model;
    // The retry was timed for the old expiry. The next ping follows the anchor, which goes back if this request fails.
    state.retryAt = null;
    state.nextPingAt = null;
    // A stale `implicit` here would make the server drop the primary messages this request just stored.
    if (state.skipReason === 'implicit' && state.requestedTtl !== null) state.skipReason = null;
    this.commit(sessionID, state);
    void this.schedule(sessionID);
  }

  /**
   * `unmanaged` on a primary or compaction response stops keeping the session warm until the next request sets a TTL. A
   * title's response is ignored, as its request is.
   */
  public async responseObserved(sessionID: string, info: ResponseInfo): Promise<void> {
    if (this.disposed || info.kind === 'title') return;
    const state = this.state(sessionID);
    if (
      info.unmanaged === true &&
      !info.isPing &&
      (info.kind === 'primary' || info.kind === 'compaction')
    ) {
      state.requestedTtl = null;
    }

    if (info.isPing) {
      await this.pingObserved(sessionID, state, info);
      return;
    }

    if (info.ok) {
      this.recordResponse(sessionID, state, info);
    } else {
      // The request did not reach the cache, so the expiry goes back to the last confirmed request.
      state.lastRequestAt = state.confirmedAt;
      state.pendingReturn = null;
      state.lastTurnFailed = true;
    }
    this.commit(sessionID, state);
    await this.schedule(sessionID);
  }

  public async reevaluate(sessionID?: string): Promise<void> {
    if (this.disposed) return;
    const ids =
      sessionID === undefined
        ? [...this.sessions.keys()]
        : [sessionID].filter((id) => this.sessions.has(id));
    await Promise.all(ids.map(async (id) => this.schedule(id)));
  }

  /** Re-commits the session's snapshot, emitting it only if it changed (a new ledger readout). */
  public refresh(sessionID: string): void {
    if (this.disposed) return;
    const state = this.sessions.get(sessionID);
    if (state) this.commit(sessionID, state);
  }

  /** Resumes a session from its stored record after a reload; one that has already made a request here keeps its live state. */
  public async restore(sessionID: string, record: KeepaliveRecord): Promise<void> {
    dbg('engine.restore', {
      disposed: this.disposed,
      known: this.sessions.has(sessionID),
      lastRequestAt: record.lastRequestAt,
      pingsUsed: record.pingsUsed,
      sessionID,
    });
    if (this.disposed || this.sessions.has(sessionID)) return;
    const state = this.state(sessionID);
    Object.assign(state, record, {
      cacheSeen: true,
      confirmedAt: record.lastRequestAt,
      confirmedModel: record.model,
      lastPersisted: JSON.stringify(record),
      requestSentAt: record.lastRequestAt,
    });
    await this.schedule(sessionID);
  }

  /**
   * Checked when a ping's HTTP request is built, which can be long after `fire()`: `overtaken` once a session turn has
   * gone out since the ping fired, `too-late` past `expiresAt - EXPIRY_MARGIN_MS` (a host retry after a 429 or 529 can
   * wait minutes). Null sends the ping, as does a session with no known expiry.
   */
  public pingVerdict(sessionID: string): PingSkip | null {
    const state = this.sessions.get(sessionID);
    if (this.disposed || !state) return null;
    if (state.pingStretch !== state.stretch) return 'overtaken';
    if (state.lastRequestAt === null || state.ttl === null) return null;
    const expiresAt = state.lastRequestAt + TTL_MS[state.ttl];
    return this.deps.now() > expiresAt - EXPIRY_MARGIN_MS ? 'too-late' : null;
  }

  /** True while the session's latest primary or compaction request went to `model` and asked for a TTL. */
  public isKeepingWarm(sessionID: string, model: ModelRef): boolean {
    const state = this.sessions.get(sessionID);
    if (!state || state.requestedTtl === null || state.model === null) return false;
    return sameModel(state.model, model);
  }

  /** True when the session's latest turn is known to have gone to a model other than `model`. */
  public isOtherModel(sessionID: string, model: ModelRef): boolean {
    const state = this.sessions.get(sessionID);
    return state !== undefined && differsFromTurn(state, model);
  }

  /**
   * A ping answered locally instead of sent. An overtaking turn has already reset the schedule, as has any session turn
   * since the ping fired. A late one ends it as `too-late`, without counting as failed or charged; the ping is refunded
   * unless an earlier attempt was sent. An `unmanaged` one ends it as `implicit` until a turn asks for a TTL again, an
   * `other-model` one until the next session turn. Either can also be reported for a ping that had to be sent, after
   * `requestSent`, so that ping is not refunded. Reporting the same skip twice changes nothing more.
   */
  public pingSkipped(sessionID: string, reason: PingSkip): void {
    const state = this.sessions.get(sessionID);
    dbg('engine.pingSkipped', {
      hasInflight: state?.inflight !== null && state?.inflight !== undefined,
      reason,
      sessionID,
    });
    if (this.disposed || !state || state.pingStretch !== state.stretch) return;
    state.hostRetrySentAt = null;
    if (reason === 'overtaken') return;
    if (state.inflight) {
      if (state.inflight.sentAt === null) state.pingsUsed = Math.max(0, state.pingsUsed - 1);
      state.inflight = null;
    }
    this.cancelTimer(state);
    state.generation++;
    state.nextPingAt = null;
    state.retryAt = null;
    if (reason === 'unmanaged') state.requestedTtl = null;
    if (reason === 'other-model') state.modelChanged = true;
    state.skipReason = SKIP_REASONS[reason];
    this.commit(sessionID, state);
  }

  public snapshot(sessionID: string): KeepaliveSnapshot {
    const state = this.sessions.get(sessionID);
    return state
      ? this.toSnapshot(sessionID, state)
      : this.toSnapshot(sessionID, this.newState(sessionID));
  }

  public dispose(): void {
    this.disposed = true;
    for (const state of this.sessions.values()) {
      this.cancelTimer(state);
      state.generation++;
      state.inflight = null;
    }
  }

  private async pingObserved(
    sessionID: string,
    state: SessionState,
    info: ResponseInfo
  ): Promise<void> {
    const { inflight } = state;
    dbg('engine.pingObserved', {
      cacheRead: info.usage?.cacheReadTokens ?? null,
      hasInflight: inflight !== null,
      hasUsage: info.usage !== undefined,
      ok: info.ok,
      sessionID,
    });
    // Charged even when a real request already ended the ping's stretch: it was still billed.
    if (info.usage) this.chargePing(sessionID, state, info.usage, info);
    if (!inflight) {
      await this.hostRetryObserved(sessionID, state, info);
      return;
    }
    state.inflight = null;
    if (!info.ok || !info.usage) {
      dbg('engine.pingObserved.failing', {
        hasUsage: info.usage !== undefined,
        ok: info.ok,
        sessionID,
      });
      await this.failPing(sessionID, state);
      return;
    }
    await this.judgePing(
      sessionID,
      state,
      info.usage,
      inflight.contextBefore,
      inflight.sentAt ?? inflight.firedAt,
      info.model
    );
  }

  /** The host's own retry after a failed first attempt; a failed retry leaves the engine's retry armed. */
  private async hostRetryObserved(
    sessionID: string,
    state: SessionState,
    info: ResponseInfo
  ): Promise<void> {
    const sentAt = state.hostRetrySentAt;
    state.hostRetrySentAt = null;
    if (sentAt === null || state.pingStretch !== state.stretch || !info.ok || !info.usage) {
      dbg('engine.pingObserved.noInflight', { hostRetry: sentAt !== null, sessionID });
      return;
    }
    await this.judgePing(sessionID, state, info.usage, state.contextTokens, sentAt, info.model);
  }

  private async judgePing(
    sessionID: string,
    state: SessionState,
    usage: CacheUsage,
    contextBefore: number | null,
    sentAt: number,
    model: ModelRef | undefined
  ): Promise<void> {
    state.retryAt = null;
    if (model !== undefined && differsFromTurn(state, model)) {
      // Its usage says nothing about the cache of the latest turn's model.
      state.modelChanged = true;
      this.commit(sessionID, state);
      await this.schedule(sessionID);
      return;
    }
    const before = contextBefore ?? contextTokens(usage);
    const hit = usage.cacheReadTokens >= HIT_RATIO * before;
    // A miss did not refresh the whole prefix, so the expiry stays anchored where it was.
    if (hit) {
      state.lastRequestAt = sentAt;
      state.confirmedAt = state.lastRequestAt;
      state.stretchHits++;
    }
    state.lastPing = hit ? 'hit' : 'miss';
    state.missed = !hit;
    this.commit(sessionID, state);
    await this.schedule(sessionID);
  }

  /** Records a successful non-ping response: the expiry anchor, the cache readout, the learned TTL and a rescue. */
  private recordResponse(sessionID: string, state: SessionState, info: ResponseInfo): void {
    const pending = state.pendingReturn;
    state.pendingReturn = null;
    if (state.requestSentAt !== null) {
      // A ping can hit before a slow answer arrives, or before one whose request was never reported here.
      state.confirmedAt = Math.max(state.confirmedAt ?? state.requestSentAt, state.requestSentAt);
      state.lastRequestAt = state.confirmedAt;
    }
    if (info.usage && info.kind === 'primary') {
      const total = contextTokens(info.usage);
      state.lastCache = total > 0 ? { read: info.usage.cacheReadTokens, total } : null;
    }
    // Another caller's generate uses its own prompt; its usage says nothing about this session's cache.
    const sessionTurn = info.kind === 'primary' || info.kind === 'compaction';
    if (info.usage && sessionTurn) {
      state.contextTokens = contextTokens(info.usage);
      this.learn(state, info.usage);
      this.learnPrefix(state, info.usage, info.kind);
      if (pending) this.resolveReturn(sessionID, state, pending, info);
    }
    if (sessionTurn) {
      state.insufficientCache =
        state.keptWarm === undefined &&
        info.usage?.cacheWriteReported === true &&
        info.usage.cacheReadTokens + info.usage.cacheWriteTokens <
          HIT_RATIO * contextTokens(info.usage);
      confirmTurn(state, info.model ?? state.model, info.usage);
      state.originalExpiry = expiryWithoutPings(state);
    }
    if (info.kind === 'primary' && info.stopReason === 'tool_use') state.busy = true;
  }

  private learnPrefix(state: SessionState, usage: CacheUsage, kind: RequestKind): void {
    if (this.estimatesPrefix(state, usage)) {
      const context = contextTokens(usage);
      // A zero context says nothing about the prefix; subtracting it would count the whole read.
      if (kind === 'primary' && state.firstPrimaryContext === null && context > 0) {
        state.firstPrimaryContext = context;
      }
    } else if (state.split) {
      // A later turn may rewrite only the tail of the prefix; the largest write errs toward fewer avoided tokens.
      // A 1h-mode full write is no prefix, so only hybrid turns count.
      const write1h = usage.write1hTokens ?? 0;
      if (write1h > 0) state.prefix1hTokens = Math.max(state.prefix1hTokens ?? 0, write1h);
    }
  }

  /** OpenAI TTLs and wires that report no 1h/5m split give no measured prefix, so the first primary context stands in. */
  private estimatesPrefix(state: SessionState, usage: CacheUsage): boolean {
    const openai = state.requestedTtl !== null && OPENAI_TTLS.has(state.requestedTtl);
    return openai || usage.write1hTokens === undefined;
  }

  /**
   * A real primary or compaction request may rescue its stretch when the stretch had a hit
   * ping and the request goes out past the margin after the cache would have been gone without pings.
   */
  private returnCheck(state: SessionState, now: number, split: boolean): PendingReturn | null {
    if (
      state.stretchHits === 0 ||
      state.originalExpiry === null ||
      now <= state.originalExpiry + SAVINGS_EXPIRY_MARGIN_MS
    ) {
      return null;
    }
    const basis = writeBasis(state);
    if (basis === null || state.contextTokens === null) return null;
    const openai = state.requestedTtl !== null && OPENAI_TTLS.has(state.requestedTtl);
    return {
      basis,
      contextBefore: state.contextTokens,
      model: state.model,
      // Claude prefers the measured 1h write and falls back to the estimate when its wire reports no split.
      prefix: openai
        ? state.firstPrimaryContext
        : (state.prefix1hTokens ?? state.firstPrimaryContext),
      // Either side being split means the long-lived prefix may have stayed warm on its own.
      split: state.split || split,
    };
  }

  /**
   * Reports the rescue when the return read the cache warm; a split cache counts only the part past the prefix. A
   * return to a model other than that of the stretch's last turn counts nothing: its cache is not the one that turn left.
   */
  private resolveReturn(
    sessionID: string,
    state: SessionState,
    pending: PendingReturn,
    info: ResponseInfo
  ): void {
    const { usage } = info;
    const ref = info.model ?? state.model;
    if (!usage || !ref || usage.cacheReadTokens < HIT_RATIO * pending.contextBefore) return;
    if (pending.model !== null && !sameModel(ref, pending.model)) return;
    let avoided = usage.cacheReadTokens;
    if (pending.split) avoided = pending.prefix === null ? 0 : avoided - pending.prefix;
    if (avoided <= 0) return;
    const model = { ref, reportedModel: info.reportedModel };
    const returnContext = contextTokens(usage);
    this.report(async (ledger) =>
      ledger.stretchRescued(sessionID, model, avoided, pending.basis, returnContext)
    );
  }

  private chargePing(
    sessionID: string,
    state: SessionState,
    usage: CacheUsage,
    info: ResponseInfo
  ): void {
    const ref = info.model ?? state.model;
    const basis = state.pingBasis;
    if (!ref || basis === null) return;
    // A late ping's cost belongs to the stretch that ended, not to the one now shown.
    const inStretch = state.pingStretch === state.stretch;
    if (inStretch) state.stretchCharged = true;
    const model = { ref, reportedModel: info.reportedModel };
    this.report(async (ledger) => ledger.pingCharged(sessionID, model, usage, basis, inStretch));
  }

  /** A real request ends the stretch; the ledger only needs to hear of it after a charged ping. */
  private startStretch(sessionID: string, state: SessionState): void {
    state.stretch++;
    state.stretchHits = 0;
    if (!state.stretchCharged) return;
    state.stretchCharged = false;
    this.report((ledger) => {
      ledger.stretchStarted(sessionID);
    });
  }

  /** Fire and forget: a ledger call never blocks or breaks scheduling. */
  private report(call: (ledger: EngineLedger) => Promise<void> | void): void {
    const ledger = this.deps.savings;
    if (!ledger) return;
    try {
      void Promise.resolve(call(ledger)).catch(() => {});
    } catch {
      // Ledger failures never reach scheduling.
    }
  }

  /** Only managed, non-child sessions with savings shown read the ledger; any other read would load it for nothing. */
  private readout(
    state: SessionState,
    read: (ledger: EngineLedger) => SavingsReadout | null
  ): SavingsReadout | null {
    if (
      !this.deps.savings ||
      !state.showSavings ||
      state.childResult !== false ||
      state.requestedTtl === null
    ) {
      return null;
    }
    try {
      return read(this.deps.savings);
    } catch {
      return null;
    }
  }

  private state(sessionID: string): SessionState {
    let state = this.sessions.get(sessionID);
    if (!state) {
      state = this.newState(sessionID);
      this.sessions.set(sessionID, state);
    }
    return state;
  }

  private newState(sessionID: string): SessionState {
    const state: SessionState = {
      busy: false,
      cacheSeen: false,
      child: undefined,
      childResult: null,
      confirmedAt: null,
      confirmedModel: null,
      contextTokens: null,
      deferred: false,
      firstPrimaryContext: null,
      generation: 0,
      hostRetrySentAt: null,
      inflight: null,
      insufficientCache: false,
      keptWarm: undefined,
      lastCache: null,
      lastEmitted: '',
      lastPersisted: null,
      lastPing: null,
      lastRequestAt: null,
      lastTurnFailed: false,
      maxPings: BUILTIN_DEFAULTS.maxPings,
      minContextTokens: BUILTIN_DEFAULTS.minContextTokens,
      missed: false,
      model: null,
      modelChanged: false,
      nextPingAt: null,
      originalExpiry: null,
      pendingReturn: null,
      pingBasis: null,
      pingPending: false,
      pingStretch: 0,
      pingsUsed: 0,
      prefix1hTokens: null,
      requestSentAt: null,
      requestedTtl: null,
      retryAt: null,
      showSavings: BUILTIN_DEFAULTS.savings,
      skipReason: 'no-cache-seen',
      split: false,
      stretch: 0,
      stretchCharged: false,
      stretchHits: 0,
      timer: null,
      ttl: null,
      ttlSource: null,
      turnModel: null,
    };
    state.lastEmitted = JSON.stringify(this.toSnapshot(sessionID, state));
    return state;
  }

  private toSnapshot(sessionID: string, state: SessionState): KeepaliveSnapshot {
    const model = state.turnModel ?? state.model;
    return {
      contextTokens: state.contextTokens,
      expiresAt:
        state.lastRequestAt !== null && state.ttl !== null
          ? state.lastRequestAt + TTL_MS[state.ttl]
          : null,
      lastCache: state.lastCache,
      lastPing: state.lastPing,
      lastRequestAt: state.lastRequestAt,
      maxPings: state.maxPings,
      minContextTokens: state.minContextTokens,
      modelSavings:
        model === null
          ? null
          : this.readout(state, (ledger) => ledger.modelReadout(sessionID, model)),
      nextPingAt: state.nextPingAt,
      pingsUsed: state.pingsUsed,
      savings: this.readout(state, (ledger) => ledger.readout(sessionID)),
      sessionID,
      showSavings: state.showSavings,
      skipReason: state.skipReason,
      ttl: state.ttl,
      ttlSource: state.ttlSource,
    };
  }

  /** The session's record while a ping is armed or on its way; null once there is no schedule to resume. */
  private toRecord(state: SessionState): KeepaliveRecord | null {
    const { lastRequestAt, requestedTtl, ttl } = state;
    if (state.nextPingAt === null && state.inflight === null) return null;
    if (lastRequestAt === null || requestedTtl === null || ttl === null) return null;
    return {
      contextTokens: state.contextTokens,
      firstPrimaryContext: state.firstPrimaryContext,
      ...(state.keptWarm === undefined ? {} : { keptWarm: state.keptWarm }),
      lastCache: state.lastCache,
      lastPing: state.lastPing,
      lastRequestAt,
      model: state.model,
      originalExpiry: state.originalExpiry,
      pingsUsed: state.pingsUsed,
      prefix1hTokens: state.prefix1hTokens,
      requestedTtl,
      split: state.split,
      stretchCharged: state.stretchCharged,
      stretchHits: state.stretchHits,
      ttl,
      ttlSource: state.ttlSource,
    };
  }

  private persist(sessionID: string, state: SessionState): void {
    const { persist } = this.deps;
    if (!persist) return;
    const record = this.toRecord(state);
    const serialized = record === null ? null : JSON.stringify(record);
    if (serialized === state.lastPersisted) return;
    state.lastPersisted = serialized;
    try {
      if (record === null) persist.remove(sessionID);
      else persist.save(sessionID, record);
    } catch {
      // Losing the record only costs the schedule on the next reload.
    }
  }

  private commit(sessionID: string, state: SessionState): void {
    this.persist(sessionID, state);
    const snapshot = this.toSnapshot(sessionID, state);
    const serialized = JSON.stringify(snapshot);
    if (serialized === state.lastEmitted) return;
    state.lastEmitted = serialized;
    try {
      this.deps.onChange(snapshot);
    } catch {
      // A failing listener must not break scheduling.
    }
  }

  /** Updates cacheSeen and the TTL from a response that carries usage. */
  private learn(state: SessionState, usage: CacheUsage): void {
    const cached = countsAsCached(state, usage);
    if (cached) state.cacheSeen = true;
    const detected = grantedTtl(usage);
    const granted =
      state.requestedTtl === '12h' && detected === '30m' && keeps12h(state, usage)
        ? '12h'
        : detected;
    if (granted) {
      state.ttl = granted;
      state.ttlSource = 'detected';
    } else if (cached && state.requestedTtl !== null && state.ttlSource !== 'detected') {
      state.ttl = state.requestedTtl;
      state.ttlSource = requestedSource(state);
    }
  }

  private cancelTimer(state: SessionState): void {
    if (!state.timer) return;
    this.deps.clearTimer(state.timer.handle);
    state.timer = null;
  }

  /** Cached once resolved; a failed lookup counts as a child for this computation only and is retried next time. */
  private async isChild(sessionID: string, state: SessionState): Promise<boolean> {
    if (!state.child) {
      const lookup = Promise.resolve().then(async () => this.deps.isChild(sessionID));
      state.child = lookup;
      lookup.catch(() => {
        if (state.child === lookup) state.child = undefined;
      });
    }
    return state.child.catch(() => true);
  }

  private async schedule(sessionID: string): Promise<void> {
    const state = this.state(sessionID);
    if (this.disposed || state.inflight) return;
    this.cancelTimer(state);
    const generation = ++state.generation;

    let settings: Settings;
    let child: boolean;
    try {
      [settings, child] = await Promise.all([
        this.deps.settings(sessionID),
        this.isChild(sessionID, state),
      ]);
    } catch {
      if (!this.disposed && state.generation === generation && state.inflight === null) {
        state.nextPingAt = null;
        this.commit(sessionID, state);
      }
      return;
    }
    if (this.disposed || state.generation !== generation || state.inflight !== null) return;

    state.childResult = child;
    state.maxPings = settings.maxPings;
    state.minContextTokens = settings.minContextTokens;
    state.showSavings = settings.savings;
    state.skipReason = this.skipReason(state, settings, child);
    state.nextPingAt = state.skipReason === null ? this.pingTime(state) : null;
    /*
     * Nothing blocks a ping, yet none could land before the cache expires: say so
     * rather than leave the session with no next ping and no reason for it.
     */
    if (state.skipReason === null && state.nextPingAt === null) state.skipReason = 'too-late';
    dbg('engine.schedule', {
      cacheSeen: state.cacheSeen,
      contextTokens: state.contextTokens,
      inMs: state.nextPingAt === null ? null : state.nextPingAt - this.deps.now(),
      lastPing: state.lastPing,
      nextPingAt: state.nextPingAt,
      pingsUsed: state.pingsUsed,
      requestedTtl: state.requestedTtl,
      sessionID,
      skipReason: state.skipReason,
      ttl: state.ttl,
      ttlSource: state.ttlSource,
    });

    if (state.nextPingAt !== null) {
      const delay = Math.max(0, state.nextPingAt - this.deps.now());
      state.timer = {
        handle: this.deps.setTimer(() => {
          this.fire(sessionID, generation);
        }, delay),
      };
    }
    this.commit(sessionID, state);
  }

  private skipReason(state: SessionState, settings: Settings, child: boolean): SkipReason | null {
    if (child) return 'child';
    if (state.requestedTtl === null) return 'implicit';
    if (state.busy) return 'busy';
    if (!settings.keepalive) return 'disabled';
    if (noCacheSeen(state)) return 'no-cache-seen';
    if ((state.contextTokens ?? 0) < settings.minContextTokens) return 'small-context';
    if (state.insufficientCache) return 'insufficient-cache';
    if (state.modelChanged) return 'other-model';
    if (state.missed) return 'missed';
    if (state.pingsUsed >= settings.maxPings) return 'exhausted';
    return null;
  }

  /** When the next ping is due, or null when it could not land before the cache expires. */
  private pingTime(state: SessionState): number | null {
    if (state.ttl === null || state.lastRequestAt === null) return null;
    const cutoff = state.lastRequestAt + TTL_MS[state.ttl] - EXPIRY_MARGIN_MS;
    const due =
      state.lastPing === 'failed' && state.retryAt !== null
        ? state.retryAt
        : state.lastRequestAt + PING_OFFSET_MS[state.ttl];
    if (due > cutoff || this.deps.now() > cutoff) return null;
    return due;
  }

  private fire(sessionID: string, generation: number): void {
    const state = this.sessions.get(sessionID);
    if (this.disposed || !state || state.generation !== generation) return;
    state.timer = null;

    if (state.pingPending) {
      state.deferred = true;
      return;
    }

    const now = this.deps.now();
    const expiresAt =
      state.lastRequestAt !== null && state.ttl !== null
        ? state.lastRequestAt + TTL_MS[state.ttl]
        : null;
    if (expiresAt === null || now > expiresAt - EXPIRY_MARGIN_MS) {
      // The timer fired too close to the expiry for a ping to help; record why.
      state.nextPingAt = null;
      state.skipReason = 'too-late';
      this.commit(sessionID, state);
      return;
    }

    state.pingsUsed++;
    state.nextPingAt = null;
    state.pingBasis = writeBasis(state);
    state.pingStretch = state.stretch;
    state.hostRetrySentAt = null;
    const inflight: PingInFlight = {
      contextBefore: state.contextTokens,
      firedAt: now,
      sentAt: null,
    };
    state.inflight = inflight;
    state.pingPending = true;
    this.commit(sessionID, state);
    dbg('engine.fire', {
      contextBefore: state.contextTokens,
      pingsUsed: state.pingsUsed,
      sessionID,
      ttl: state.ttl,
    });

    const settled = (): void => {
      state.pingPending = false;
      dbg('engine.ping.settled', {
        sessionID,
        stillInflight: state.inflight === inflight,
      });
      if (this.disposed) return;
      /*
       * Resolved without a response seen, or rejected: unless a response (or a
       * newer real request) already settled this ping, it failed.
       */
      if (state.inflight === inflight) {
        state.inflight = null;
        state.deferred = false;
        void this.failPing(sessionID, state);
      } else if (state.deferred) {
        state.deferred = false;
        void this.schedule(sessionID);
      }
    };
    this.deps.ping(sessionID).then(settled, settled);
  }

  private async failPing(sessionID: string, state: SessionState): Promise<void> {
    dbg('engine.failPing', { pingsUsed: state.pingsUsed, sessionID, ttl: state.ttl });
    state.lastPing = 'failed';
    state.retryAt = this.deps.now() + RETRY_DELAY_MS;
    this.commit(sessionID, state);
    await this.schedule(sessionID);
  }
}

export type { EngineDeps, RequestInfo, ResponseInfo };
export { KeepaliveEngine };
