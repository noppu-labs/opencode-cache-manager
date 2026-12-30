import type { KeepWarmReason, ModelRef, Ttl, Wire } from './cache.ts';
import type { SavingsReadout } from './savings.ts';

/** Cache reads and total prompt tokens of one response. */
interface CacheReadout {
  read: number;
  total: number;
}

const SKIP_REASON_VALUES = [
  'disabled',
  'small-context',
  'child',
  'implicit',
  'busy',
  'exhausted',
  'no-cache-seen',
  'insufficient-cache',
  'missed',
  /** No ping can reach the provider before the cache expires, so none is scheduled. */
  'too-late',
  /** A ping went, or would have gone, to a model other than that of the session's latest turn. */
  'other-model',
] as const;
type SkipReason = (typeof SKIP_REASON_VALUES)[number];

/**
 * Why a ping was answered locally instead of sent: a session turn went out after it was fired (`overtaken`), or it
 * would reach the provider later than `expiresAt - EXPIRY_MARGIN_MS` (`too-late`), or the plugin does not keep the model
 * it goes to warm (`unmanaged`), or that model is not the one of the session's latest turn (`other-model`).
 */
const PING_SKIPS = ['overtaken', 'too-late', 'unmanaged', 'other-model'] as const;
type PingSkip = (typeof PING_SKIPS)[number];

const TTL_SOURCES = ['detected', 'requested', 'estimated'] as const;
/**
 * Where a session's TTL comes from: reported by a response, asked for by the request, or assumed for a model that
 * caches automatically.
 */
type TtlSource = (typeof TTL_SOURCES)[number];

/** OpenCode's request kind for a model call. */
type RequestKind = 'primary' | 'compaction' | 'title' | 'generate';

// oxlint-disable-next-line typescript/consistent-type-definitions -- the host's RPC event payload must be assignable to Record<string, unknown>, which an interface is not
type KeepaliveSnapshot = {
  sessionID: string;
  ttl: Ttl | null;
  ttlSource: TtlSource | null;
  lastRequestAt: number | null;
  expiresAt: number | null;
  nextPingAt: number | null;
  pingsUsed: number;
  maxPings: number;
  minContextTokens: number;
  lastPing: 'hit' | 'miss' | 'failed' | null;
  skipReason: SkipReason | null;
  contextTokens: number | null;
  /** Cache reads and total prompt tokens of the latest non-ping response; null before one arrives. */
  lastCache: CacheReadout | null;
  showSavings: boolean;
  /** The session's ledger readout; null with savings off, for unmanaged or child sessions and before the ledger loads. */
  savings: SavingsReadout | null;
  /**
   * The part of `savings` of the latest primary request's model; before one, of a compaction's or a restored record's.
   * Null until another model was pinged, while the per-model counters miss some pings or rescues, and whenever `savings`
   * is null.
   */
  modelSavings: SavingsReadout | null;
};

/** What keeps a session on an automatically cached model warm, and the wire its turns go out on. */
interface KeptWarm {
  by: KeepWarmReason;
  wire: Wire;
}

/** The messages of a session's last primary turn as they were sent, which its pings are aligned with. */
interface PrimaryMessages {
  /** Whether the turn's model was kept warm. If not, the messages may carry the cache fields of a rewrite. */
  keptWarm: boolean;
  messages: unknown[];
}

/** What a session's schedule needs to carry on after the plugin reloads; the rest of its state is rebuilt by the next request. */
interface KeepaliveRecord {
  contextTokens: number | null;
  firstPrimaryContext: number | null;
  /** Absent unless the latest session turn was on a kept-warm model, whatever its `ttlSource`. */
  keptWarm?: KeptWarm;
  lastCache: CacheReadout | null;
  lastPing: KeepaliveSnapshot['lastPing'];
  lastRequestAt: number;
  model: ModelRef | null;
  originalExpiry: number | null;
  pingsUsed: number;
  prefix1hTokens: number | null;
  requestedTtl: Ttl;
  split: boolean;
  stretchCharged: boolean;
  stretchHits: number;
  ttl: Ttl;
  ttlSource: KeepaliveSnapshot['ttlSource'];
}

export type {
  CacheReadout,
  SkipReason,
  PingSkip,
  TtlSource,
  RequestKind,
  KeepaliveSnapshot,
  KeptWarm,
  PrimaryMessages,
  KeepaliveRecord,
};
export { PING_SKIPS, SKIP_REASON_VALUES, TTL_SOURCES };
