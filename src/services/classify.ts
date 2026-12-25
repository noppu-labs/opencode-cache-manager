import { ANTHROPIC_PROVIDER_IDS, MESSAGES_SUFFIX } from '../constants/anthropic.ts';
import { TTL_MS } from '../constants/keepalive.ts';
import {
  CHAT_COMPLETIONS_SUFFIX,
  CLAUDE_MODEL,
  OPENAI_CACHE_MODEL,
  RESPONSES_SUFFIX,
} from '../constants/openai.ts';
import { ESTIMATED_RESCUE_FACTOR } from '../constants/savings.ts';
import { SAVANT_KEEP_WARM, SAVANT_MODEL } from '../constants/subq.ts';
import type {
  CacheProfileId,
  KeepWarm,
  ModelRef,
  ProfileMatch,
  ProfilePattern,
  Wire,
} from '../models/cache.ts';
import type { KeepaliveRecord, KeptWarm, RequestKind } from '../models/keepalive.ts';
import { isRecord } from '../utils/is-record.ts';
import { isPostToPathSuffix } from '../utils/request-path.ts';
import { matchProfilePatterns } from './model-patterns.ts';
import { profileFor } from './profiles/index.ts';

/** The built-in rule for SubQ Savant on chat completions. */
const SAVANT_RULE: KeepWarm = { by: 'savant', ttl: SAVANT_KEEP_WARM };

/** True for the provider IDs whose requests are always rewritten and observed. */
function isAnthropicProvider(providerID: string): boolean {
  return ANTHROPIC_PROVIDER_IDS.includes(providerID);
}

/** True for a POST whose path ends in `/messages`, on any host (direct or proxied). */
function isAnthropicMessagesRequest(request: Request): boolean {
  return isPostToPathSuffix(request, MESSAGES_SUFFIX);
}

interface ClassifyDeps {
  patterns: readonly ProfilePattern[];
  learned?: (ref: ModelRef) => CacheProfileId | undefined;
}

/** The wire of an outgoing request, or `undefined` when it is not an Anthropic Messages, chat completions or Responses call. */
function requestWire(request: Request): Wire | undefined {
  if (isAnthropicMessagesRequest(request)) return 'anthropic-messages';
  if (isPostToPathSuffix(request, CHAT_COMPLETIONS_SUFFIX)) return 'openai-chat';
  return isPostToPathSuffix(request, RESPONSES_SUFFIX) ? 'openai-responses' : undefined;
}

/** True for the two OpenAI-format wires, which share one profile resolution. */
function isOpenAiWire(wire: Wire | undefined): wire is 'openai-chat' | 'openai-responses' {
  return wire === 'openai-chat' || wire === 'openai-responses';
}

interface Classification extends ProfileMatch {
  wire: Wire;
}

/**
 * Decides the wire and cache profile of an outgoing request, or `undefined` when it is not a known wire.
 * Precedence on the Messages wire: an Anthropic provider ID, user patterns, built-in Claude regex, learned, implicit;
 * an `openai` outcome there is `implicit`, since that profile has no Messages rewrite.
 * Precedence on the OpenAI wires: user patterns, built-in Claude regex, built-in OpenAI regex, built-in Savant
 * regex (chat completions only), learned, implicit.
 * `keepWarm` comes with a user's `keepWarm` entry or the Savant regex.
 * A learned `openai` only counts when the request's own model matches the OpenAI regex: a router alias can
 * send its next turn to a model that answers `prompt_cache_*` with a 400.
 */
function classifyRequest(
  request: Request,
  ref: ModelRef,
  deps: ClassifyDeps,
  bodyModel?: string
): Classification | undefined {
  const wire = requestWire(request);
  if (wire === undefined) return undefined;
  if (wire === 'anthropic-messages' && isAnthropicProvider(ref.providerID)) {
    return { profile: 'anthropic', wire };
  }

  const match = modelProfile(ref, deps, bodyModel, wire);
  return wire === 'anthropic-messages' && match.profile === 'openai'
    ? { profile: 'implicit', wire }
    : { ...match, wire };
}

/** The part of `classifyRequest`'s precedence that depends on the model, from the user patterns down. */
function modelProfile(
  ref: ModelRef,
  deps: ClassifyDeps,
  bodyModel: string | undefined,
  wire: Wire
): ProfileMatch {
  const matches = (regex: RegExp): boolean =>
    regex.test(ref.id) || (bodyModel !== undefined && regex.test(bodyModel));
  const user = matchProfilePatterns(deps.patterns, ref);
  if (user !== undefined) return user;
  if (matches(CLAUDE_MODEL)) return { profile: 'anthropic' };
  if (isOpenAiWire(wire) && matches(OPENAI_CACHE_MODEL)) return { profile: 'openai' };
  if (wire === 'openai-chat' && matches(SAVANT_MODEL)) {
    return { keepWarm: SAVANT_RULE, profile: 'implicit' };
  }
  return { profile: learnedProfile(deps, ref, matches) ?? 'implicit' };
}

/** The cache profile of a WebSocket `response.create` turn: a Responses request's precedence, with no `Request` to read. A socket turn is never kept warm. */
function classifySocketTurn(ref: ModelRef, deps: ClassifyDeps, bodyModel?: string): CacheProfileId {
  return modelProfile(ref, deps, bodyModel, 'openai-responses').profile;
}

function learnedProfile(
  deps: ClassifyDeps,
  ref: ModelRef,
  matches: (regex: RegExp) => boolean
): CacheProfileId | undefined {
  const learned = deps.learned?.(ref);
  return learned === 'openai' && !matches(OPENAI_CACHE_MODEL) ? undefined : learned;
}

/**
 * `classifyRequest` plus `body.model` as a second look: OpenCode's model ID is its own key, while the
 * body carries the upstream ID. The body is read from a clone, and only when the first pass is
 * `implicit` with no keep-warm lifetime, no user pattern matched, and the wire is the Messages one or,
 * with `openaiWires`, an OpenAI one.
 * A learned `anthropic` therefore wins over a Savant or GPT name in the body until a response names the
 * new model. Looking first would cost a parse of every request of a learned Claude alias.
 */
async function classifyRequestWithBody(
  request: Request,
  ref: ModelRef,
  deps: ClassifyDeps,
  opts: { openaiWires: boolean }
): Promise<Classification | undefined> {
  const first = classifyRequest(request, ref, deps);
  if (first?.profile !== 'implicit' || first.keepWarm !== undefined) return first;
  if (first.wire !== 'anthropic-messages' && !(opts.openaiWires && isOpenAiWire(first.wire))) {
    return first;
  }
  if (matchProfilePatterns(deps.patterns, ref) !== undefined) return first;
  try {
    const body: unknown = await request.clone().json();
    const model = isRecord(body) && typeof body.model === 'string' ? body.model : undefined;
    return model === undefined ? first : classifyRequest(request, ref, deps, model);
  } catch {
    return first;
  }
}

interface RouteInput {
  cls: Classification | undefined;
  anthropicProvider: boolean;
  hasSentinel: boolean;
  openaiCompatible: boolean;
}

interface Route {
  /** The request body or headers are rewritten. */
  rewrites: boolean;
  /** The wire the request classified to, or `undefined` when it is not a known wire. */
  wire: Wire | undefined;
  /** The wire whose response and usage are observed; `undefined` leaves the request and response alone. */
  observedWire: Wire | undefined;
  /** The profile the request classified to, or `undefined` when it is not a known wire. */
  profile: CacheProfileId | undefined;
  /** What a kept-warm model was classified with; never on an OpenAI wire with `openaiCompatible` off. */
  keepWarm?: KeepWarm;
  /** A Claude Messages-wire request, or an OpenAI-wire one whose profile is not `implicit` (only with the option on). */
  managed: boolean;
  /** The wire to hand `transformHttpRequest`, or `undefined` to rewrite as an Anthropic body. */
  transformWire: Wire | undefined;
}

/** The wire whose response is observed, or `undefined` to leave it alone. With the option off, the OpenAI wires behave as before the option existed. */
function observedWireFor(
  wire: Wire | undefined,
  anthropicProvider: boolean,
  openaiCompatible: boolean
): Wire | undefined {
  if (isOpenAiWire(wire) && openaiCompatible) return wire;
  return anthropicProvider || wire === 'anthropic-messages' ? 'anthropic-messages' : undefined;
}

/** Decides, from one classification, what both HTTP hooks do with a request: rewrite it, observe it, and on which wire. */
function routeRequest({
  cls,
  anthropicProvider,
  hasSentinel,
  openaiCompatible,
}: RouteInput): Route {
  const openaiWire = isOpenAiWire(cls?.wire) ? cls.wire : undefined;
  const managed =
    (openaiWire !== undefined && openaiCompatible && cls?.profile !== 'implicit') ||
    (cls?.wire === 'anthropic-messages' && cls.profile === 'anthropic');
  return {
    ...(cls?.keepWarm === undefined || (openaiWire !== undefined && !openaiCompatible)
      ? {}
      : { keepWarm: cls.keepWarm }),
    managed,
    observedWire: observedWireFor(cls?.wire, anthropicProvider, openaiCompatible),
    profile: cls?.profile,
    rewrites: anthropicProvider || hasSentinel || managed,
    transformWire: openaiCompatible || hasSentinel ? openaiWire : undefined,
    wire: cls?.wire,
  };
}

/**
 * The profile a routed request is rewritten and kept warm through, or `undefined` to leave it alone.
 * A Messages-wire request uses its classified profile when that profile lists the wire, else `implicit`.
 * Any other request rewritten as an Anthropic body uses `anthropic`. With the option
 * off an OpenAI-wire request is only reached through the sentinel, and keeps the Claude rewrite it had
 * before profiles existed, so an `openai` model never gets fields it was not opted into. A profile that
 * cannot handle the request's wire (Claude on `/responses`) falls back to `implicit`: observed only.
 */
function profileForRoute(route: Route, openaiCompatible: boolean): CacheProfileId | undefined {
  if (!route.rewrites && route.observedWire === undefined) return undefined;
  if (route.wire === 'anthropic-messages') {
    const id = route.profile ?? 'implicit';
    return profileFor(id).wires.includes(route.wire) ? id : 'implicit';
  }
  const wire = route.transformWire;
  if (wire === undefined) return 'anthropic';
  const id = openaiCompatible ? (route.profile ?? 'anthropic') : 'anthropic';
  return profileFor(id).wires.includes(wire) ? id : 'implicit';
}

/**
 * True when a ping on this route can keep its session warm: its profile pings, and its response is read as the wire it
 * is sent on. The second fails for an Anthropic provider ID on an OpenAI wire with the option off, whose stream is read
 * as an Anthropic one and so never shows any usage. On an unknown path that provider's response can only be Anthropic's.
 */
function canBePinged(route: Route, openaiCompatible: boolean): boolean {
  const { keepWarm, observedWire, wire } = route;
  const id = profileForRoute(route, openaiCompatible);
  if (id === undefined || observedWire === undefined) return false;
  return (wire ?? observedWire) === observedWire && profileFor(id, keepWarm?.ttl).pings;
}

/**
 * True when only a learned entry can make the route's model Claude: the Messages wire with no pattern for the model.
 * That entry is shared by every session, so another one's rejected request or response can drop it under a warm cache.
 * OpenCode sets the breakpoints on this wire itself, so a ping can still hit without it; on the OpenAI wires the plugin
 * adds them, so there it cannot.
 */
function dependsOnLearning(
  route: Route,
  model: ModelRef,
  patterns: readonly ProfilePattern[]
): boolean {
  return route.wire === 'anthropic-messages' && matchProfilePatterns(patterns, model) === undefined;
}

/** True when `request`, classified as the Messages-wire request hook does (body included), goes through a profile that pings. */
async function keepsWarm(request: Request, ref: ModelRef, deps: ClassifyDeps): Promise<boolean> {
  const cls = await classifyRequestWithBody(request, ref, deps, { openaiWires: false });
  if (cls === undefined) return false;
  const profile = profileFor(cls.profile, cls.keepWarm?.ttl);
  return profile.pings && profile.wires.includes(cls.wire);
}

/** What keeps a stored session's model warm today, or `undefined` when nothing does any more. */
function currentKeepWarm(
  model: ModelRef,
  { by, wire }: KeptWarm,
  patterns: readonly ProfilePattern[]
): KeepWarm | undefined {
  const user = matchProfilePatterns(patterns, model);
  if (user !== undefined) return user.keepWarm;
  // A record holds no body model, so a Savant session under another model key is known only by its reason.
  const savant = by === 'savant' || (wire === 'openai-chat' && SAVANT_MODEL.test(model.id));
  return savant ? SAVANT_RULE : undefined;
}

/**
 * True when the user's patterns set `model` to `implicit` with no `keepWarm`. False for any Anthropic provider: it
 * ignores the patterns on the Messages wire only, but the record does not name its wire.
 */
function isSetToImplicit(model: ModelRef, patterns: readonly ProfilePattern[]): boolean {
  if (isAnthropicProvider(model.providerID)) return false;
  const user = matchProfilePatterns(patterns, model);
  return user?.profile === 'implicit' && user.keepWarm === undefined;
}

/**
 * A stored session as today's config resumes it, or null to drop it.
 * A kept-warm one is dropped when nothing keeps its model warm any more, or when it is on an OpenAI wire with
 * `openaiWires` off. An estimated TTL moves to today's lifetime, a detected one stays.
 * Any other is dropped when its model is now set to `implicit`. `openaiWires` does not count there, since the record
 * does not name its wire. An estimate with no `keptWarm` is dropped too: nothing says what kept it warm.
 */
function resumeUnderConfig(
  record: KeepaliveRecord,
  { patterns, openaiWires }: { patterns: readonly ProfilePattern[]; openaiWires: boolean }
): KeepaliveRecord | null {
  const { keptWarm, model, originalExpiry, ttlSource } = record;
  const estimated = ttlSource === 'estimated';
  if (keptWarm === undefined) {
    const dropped = estimated || (model !== null && isSetToImplicit(model, patterns));
    return dropped ? null : record;
  }
  if (model === null || (isOpenAiWire(keptWarm.wire) && !openaiWires)) return null;
  const today = currentKeepWarm(model, keptWarm, patterns);
  if (today === undefined) return null;
  const { by, ttl } = today;
  if (by === keptWarm.by && ttl === record.requestedTtl) return record;
  const resumed = { ...record, keptWarm: { ...keptWarm, by }, requestedTtl: ttl };
  if (!estimated) return resumed;
  const shift = ESTIMATED_RESCUE_FACTOR * (TTL_MS[ttl] - TTL_MS[record.ttl]);
  return {
    ...resumed,
    originalExpiry: originalExpiry === null ? null : originalExpiry + shift,
    ttl,
  };
}

/** True when breakpoints are injected into the request: a managed Claude-profile `openai-chat` primary or compaction request that is not a ping. */
function shouldInject(route: Route, kind: RequestKind, isPing: boolean): boolean {
  return (
    route.managed &&
    route.profile === 'anthropic' &&
    route.transformWire === 'openai-chat' &&
    !isPing &&
    (kind === 'primary' || kind === 'compaction')
  );
}

export type { ClassifyDeps, Classification, RouteInput, Route };
export {
  isAnthropicProvider,
  isAnthropicMessagesRequest,
  requestWire,
  classifyRequest,
  classifyRequestWithBody,
  classifySocketTurn,
  observedWireFor,
  routeRequest,
  profileForRoute,
  canBePinged,
  dependsOnLearning,
  keepsWarm,
  resumeUnderConfig,
  shouldInject,
};
