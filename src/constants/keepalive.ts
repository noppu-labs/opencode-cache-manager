import type { CacheUsage, Ttl } from '../models/cache.ts';

const TTL_MS: Record<Ttl, number> = {
  '1h': 3_600_000,
  '5m': 300_000,
  '12h': 43_200_000,
  '30m': 1_800_000,
};
const PING_OFFSET_MS: Record<Ttl, number> = {
  '1h': 3_000_000,
  '5m': 240_000,
  '12h': 36_000_000,
  '30m': 1_500_000,
};
const HIT_RATIO = 0.9;
/** Write fields in ascending TTL order, across both provider families. */
const WRITE_TTLS: readonly (readonly [Ttl, Extract<keyof CacheUsage, `write${string}Tokens`>])[] = [
  ['5m', 'write5mTokens'],
  ['30m', 'write30mTokens'],
  ['1h', 'write1hTokens'],
  ['12h', 'write12hTokens'],
];
/** A socket turn with no terminal event (aborted, socket dropped) is swept once in flight this long. */
const STALE_TURN_MS = TTL_MS['1h'];
const RETRY_DELAY_MS = 30_000;
/** A ping is never sent later than `expiresAt - EXPIRY_MARGIN_MS`. */
const EXPIRY_MARGIN_MS = 15_000;
/** How often the sidebar refetches the shown session's snapshot. */
const SIDEBAR_REFRESH_MS = 5000;
/** What a ping asks the model to reply, and what a ping answered locally replies. */
const PING_REPLY = 'OK';
const PING_PROMPT = `Do not perform any work and do not use tools. Reply with exactly: ${PING_REPLY}`;
/** Suffix of the IDs in a ping answered locally (message, completion and response IDs). */
const SKIPPED_PING_ID = 'skipped_ping';
/** Marks a ping the request hook answered itself instead of sending; its value is the `PingSkip` reason. */
const SKIPPED_PING_HEADER = 'x-cache-manager-skipped-ping';

export {
  TTL_MS,
  PING_OFFSET_MS,
  HIT_RATIO,
  WRITE_TTLS,
  STALE_TURN_MS,
  RETRY_DELAY_MS,
  EXPIRY_MARGIN_MS,
  SIDEBAR_REFRESH_MS,
  PING_REPLY,
  PING_PROMPT,
  SKIPPED_PING_ID,
  SKIPPED_PING_HEADER,
};
