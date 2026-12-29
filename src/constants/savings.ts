import type { LedgerCounters, LedgerTotals, WriteBasis } from '../models/savings.ts';

/** Cache read price as a multiple of the base input price. */
const READ_MULTIPLIER = 0.1;
/** Output price as a multiple of the base input price. */
const OUTPUT_MULTIPLIER = 5;

/** Cache write price as a multiple of the base input price, per write basis. */
const WRITE_MULTIPLIER: Record<WriteBasis, number> = {
  '1h': 2,
  '5m': 1.25,
  '12h': 2.5,
  '30m': 1.25,
  'estimated': 1,
};

/** Write bases priced at the catalog `cacheWrite`; the others are derived from `input`. */
const DEFAULT_WRITE_TTLS: ReadonlySet<WriteBasis> = new Set<WriteBasis>(['5m', '30m', 'estimated']);

const EMPTY_COUNTERS: LedgerCounters = Object.freeze({
  avoidedTokens: 0,
  avoidedUnits: 0,
  avoidedUsd: 0,
  pingUnits: 0,
  pingUsd: 0,
  pings: 0,
  rescues: 0,
  unpricedEvents: 0,
});

const EMPTY_TOTALS: LedgerTotals = Object.freeze({ ...EMPTY_COUNTERS, version: 1 });

/**
 * A return counts as a rescue only when sent this long after the original expiry: the
 * provider's cache clock starts a little after the send time, so an earlier return may
 * have hit without pings.
 */
const SAVINGS_EXPIRY_MARGIN_MS = 30_000;

/** A warm return on an estimated lifetime counts as a rescue only after this many lifetimes. */
const ESTIMATED_RESCUE_FACTOR = 3;

const MODELS_DEV_URL = 'https://models.dev/api.json';
const MODELS_DEV_MAX_AGE_MS = 86_400_000;
/** Wait after a failed models.dev fetch before trying again. */
const MODELS_DEV_RETRY_MS = 900_000;
const MODELS_DEV_STORAGE_KEY = 'models-dev';
/** A models.dev fetch that takes longer is aborted, so a hung request cannot stall price lookups. */
const MODELS_DEV_FETCH_TIMEOUT_MS = 10_000;
/** A `ctx.model.list()` call that has not settled by then counts as a failed catalog load. */
const CATALOG_LOAD_TIMEOUT_MS = 10_000;
/** After a failed catalog load, wait this long before another reload for a missing model. */
const CATALOG_RETRY_MS = 60_000;
/** A trailing `-YYYYMMDD` release date on a model name. */
const DATE_SUFFIX = /-\d{8}$/u;
/** A trailing `-latest` alias on a model name. */
const LATEST_SUFFIX = /-latest$/u;
/** Vendors whose own listing wins over resellers. */
const MODELS_DEV_VENDORS: readonly string[] = ['anthropic', 'openai'];

export {
  READ_MULTIPLIER,
  OUTPUT_MULTIPLIER,
  WRITE_MULTIPLIER,
  DEFAULT_WRITE_TTLS,
  EMPTY_COUNTERS,
  EMPTY_TOTALS,
  SAVINGS_EXPIRY_MARGIN_MS,
  ESTIMATED_RESCUE_FACTOR,
  MODELS_DEV_URL,
  MODELS_DEV_MAX_AGE_MS,
  MODELS_DEV_RETRY_MS,
  MODELS_DEV_STORAGE_KEY,
  MODELS_DEV_FETCH_TIMEOUT_MS,
  MODELS_DEV_VENDORS,
  CATALOG_LOAD_TIMEOUT_MS,
  CATALOG_RETRY_MS,
  DATE_SUFFIX,
  LATEST_SUFFIX,
};
