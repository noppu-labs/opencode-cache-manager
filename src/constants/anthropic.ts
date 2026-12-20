import type { Ttl } from '../models/cache.ts';

/** Anthropic beta flag that unlocks the 1-hour cache TTL. */
const EXTENDED_CACHE_BETA = 'extended-cache-ttl-2025-04-11';

/** Internal sentinel header used by model variants to override the active mode. */
const SENTINEL_HEADER = 'x-cache-ttl';

/** Provider IDs whose requests are always rewritten and observed. */
const ANTHROPIC_PROVIDER_IDS: readonly string[] = ['anthropic', 'omniroute-anthropic'];

/** Runs through the `claude` CLI rather than OpenCode's HTTP layer, so the plugin's hooks never see it. */
const CLAUDE_AGENT_PROVIDER_ID = 'claude-agent';

/** What the CLI's own usage reports for its cache writes; the plugin can't read this per session. */
const CLAUDE_AGENT_TTL: Ttl = '1h';

/** The only `cache.ttl` values OpenCode can set that the plugin keeps (`respectOpenCodeTtl`); OpenCode accepts others. */
const ANTHROPIC_TTLS = ['5m', '1h'] as const;

/** Path suffix of the Anthropic Messages endpoint. */
const MESSAGES_SUFFIX = '/messages';

/** Request header carrying Anthropic beta flags. */
const BETA_HEADER = 'anthropic-beta';

const HTTP_BAD_REQUEST = 400;
const HTTP_UNPROCESSABLE_CONTENT = 422;

/** Response statuses that mean the upstream rejected the request itself, so a learned profile may be wrong. */
const REJECTED_REQUEST_STATUSES: readonly number[] = [HTTP_BAD_REQUEST, HTTP_UNPROCESSABLE_CONTENT];

export {
  EXTENDED_CACHE_BETA,
  SENTINEL_HEADER,
  ANTHROPIC_PROVIDER_IDS,
  CLAUDE_AGENT_PROVIDER_ID,
  CLAUDE_AGENT_TTL,
  ANTHROPIC_TTLS,
  MESSAGES_SUFFIX,
  BETA_HEADER,
  REJECTED_REQUEST_STATUSES,
};
