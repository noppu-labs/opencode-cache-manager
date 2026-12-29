import type { Ttl } from './cache.ts';

/**
 * What a cache write is priced as: the TTL in use (detected or requested), or `estimated` for a
 * model that caches automatically, whose lifetime is a guess.
 */
type WriteBasis = Ttl | 'estimated';

/** USD per million tokens. */
interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** What the ledger counts, per session and per model. */
interface LedgerCounters {
  pings: number;
  rescues: number;
  avoidedTokens: number;
  pingUnits: number;
  avoidedUnits: number;
  pingUsd: number;
  avoidedUsd: number;
  unpricedEvents: number;
}

/** Running totals of one session's keepalive ledger. */
interface LedgerTotals extends LedgerCounters {
  version: 1;
  /** Keyed by `modelKey`. */
  models?: Readonly<Record<string, LedgerCounters>>;
}

/** What the sidebar shows for a session's ledger. */
interface SavingsReadout {
  /** `unpricedEvents === 0 && pings > 0`. */
  priced: boolean;
  pings: number;
  rescues: number;
  avoidedTokens: number;
  /** `avoidedUsd - pingUsd` when priced. */
  netUsd: number | null;
  /** Avoided / spent, in dollars when priced and units otherwise; null while rescues is 0 or the spend is 0. */
  returnRatio: number | null;
  /** Ping cost in the current stretch; null when unpriced or none. */
  stretchUsd: number | null;
}

export type { WriteBasis, ModelPrice, LedgerCounters, LedgerTotals, SavingsReadout };
