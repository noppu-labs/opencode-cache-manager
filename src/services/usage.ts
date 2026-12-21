import { SSE_DATA_PREFIX } from '../constants/sse.ts';
import type { CacheUsage, ResponseParsers, Ttl } from '../models/cache.ts';
import { isRecord } from '../utils/is-record.ts';
import { num } from '../utils/num.ts';

/** Total prompt size: uncached input plus cache reads plus cache writes. */
function contextTokens(usage: CacheUsage): number {
  return usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
}

function hasCacheActivity(usage: CacheUsage): boolean {
  return usage.cacheReadTokens + usage.cacheWriteTokens > 0;
}

/** Write fields in ascending TTL order, across both provider families. */
const WRITE_TTLS: readonly (readonly [Ttl, Extract<keyof CacheUsage, `write${string}Tokens`>])[] = [
  ['5m', 'write5mTokens'],
  ['30m', 'write30mTokens'],
  ['1h', 'write1hTokens'],
  ['12h', 'write12hTokens'],
];

/** The shortest TTL with a write, since the cache expires at its earliest breakpoint; `undefined` when there was no write or no breakdown. */
function grantedTtl(usage: CacheUsage): Ttl | undefined {
  return WRITE_TTLS.find(([, field]) => (usage[field] ?? 0) > 0)?.[0];
}

type PartialUsage = Partial<CacheUsage>;

/** Claude's 5m/1h write split from a `cache_creation` record; both `undefined` when `raw` is not a record. */
function readEphemeralBreakdown(raw: unknown): Pick<CacheUsage, 'write1hTokens' | 'write5mTokens'> {
  if (!isRecord(raw)) return { write1hTokens: undefined, write5mTokens: undefined };
  return {
    write1hTokens: num(raw.ephemeral_1h_input_tokens) ?? 0,
    write5mTokens: num(raw.ephemeral_5m_input_tokens) ?? 0,
  };
}

/** Reads only the fields actually present so later events can override selectively. */
function readUsage(raw: unknown): PartialUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const out: PartialUsage = {
    cacheReadTokens: num(raw.cache_read_input_tokens),
    cacheWriteTokens: num(raw.cache_creation_input_tokens),
    inputTokens: num(raw.input_tokens),
    outputTokens: num(raw.output_tokens),
  };
  if (isRecord(raw.cache_creation)) Object.assign(out, readEphemeralBreakdown(raw.cache_creation));
  return out;
}

function finalize(partial: PartialUsage): CacheUsage {
  return {
    cacheReadTokens: partial.cacheReadTokens ?? 0,
    cacheWriteTokens: partial.cacheWriteTokens ?? 0,
    inputTokens: partial.inputTokens ?? 0,
    outputTokens: partial.outputTokens ?? 0,
    write1hTokens: partial.write1hTokens,
    write5mTokens: partial.write5mTokens,
    write12hTokens: undefined,
    write30mTokens: undefined,
  };
}

/** Parses the `usage` block of a non-streaming Messages response body. */
function parseUsageFromJson(body: unknown): CacheUsage | undefined {
  if (!isRecord(body)) return undefined;
  const partial = readUsage(body.usage);
  return partial && finalize(partial);
}

/** The usage a `message_start` or `message_delta` event carries. */
function eventUsage(event: Record<string, unknown>): unknown {
  if (event.type === 'message_start' && isRecord(event.message)) return event.message.usage;
  if (event.type === 'message_delta') return event.usage;
  return undefined;
}

/**
 * Parses a streamed Messages response: `message_start` carries the prompt
 * usage and `message_delta` updates the fields it reports.
 */
function parseUsageFromSse(text: string): CacheUsage | undefined {
  let merged: PartialUsage | undefined;

  for (const line of text.split('\n')) {
    if (!line.startsWith(SSE_DATA_PREFIX)) continue;
    let event: unknown;
    try {
      event = JSON.parse(line.slice(SSE_DATA_PREFIX.length).trim());
    } catch {
      continue;
    }
    if (!isRecord(event)) continue;

    const partial = readUsage(eventUsage(event));
    if (!partial) continue;

    merged ??= {};
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `partial` is built by readUsage, so its keys are exactly PartialUsage's
    for (const key of Object.keys(partial) as (keyof PartialUsage)[]) {
      if (partial[key] !== undefined) merged[key] = partial[key];
    }
  }

  return merged && finalize(merged);
}

/** The top-level `stop_reason` of a non-streaming Messages response. */
function parseStopReasonFromJson(body: unknown): string | undefined {
  return isRecord(body) && typeof body.stop_reason === 'string' ? body.stop_reason : undefined;
}

/** The last `message_delta.delta.stop_reason` of a streamed Messages response. */
function parseStopReasonFromSse(text: string): string | undefined {
  let stopReason: string | undefined;
  for (const line of text.split('\n')) {
    if (!line.startsWith(SSE_DATA_PREFIX)) continue;
    try {
      const event: unknown = JSON.parse(line.slice(SSE_DATA_PREFIX.length).trim());
      if (isRecord(event) && event.type === 'message_delta' && isRecord(event.delta)) {
        const reason = event.delta.stop_reason;
        if (typeof reason === 'string') stopReason = reason;
      }
    } catch {
      continue;
    }
  }
  return stopReason;
}

/** The top-level `model` of a non-streaming Messages response. */
function parseModelFromJson(body: unknown): string | undefined {
  return isRecord(body) && typeof body.model === 'string' && body.model !== ''
    ? body.model
    : undefined;
}

/** The `message.model` of the first `message_start` event of a streamed Messages response. */
function parseModelFromSse(text: string): string | undefined {
  for (const line of text.split('\n')) {
    if (!line.startsWith(SSE_DATA_PREFIX)) continue;
    try {
      const event: unknown = JSON.parse(line.slice(SSE_DATA_PREFIX.length).trim());
      if (isRecord(event) && event.type === 'message_start' && isRecord(event.message)) {
        const { model } = event.message;
        if (typeof model === 'string' && model !== '') return model;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

/** The Anthropic Messages parsers; the wire reports the resolved model but no provider. */
const ANTHROPIC_PARSERS: ResponseParsers = {
  fromJson: (body) => {
    const model = parseModelFromJson(body);
    return {
      identity: model === undefined ? undefined : { model },
      stopReason: parseStopReasonFromJson(body),
      usage: parseUsageFromJson(body),
    };
  },
  fromSse: (text) => {
    const model = parseModelFromSse(text);
    return {
      identity: model === undefined ? undefined : { model },
      stopReason: parseStopReasonFromSse(text),
      usage: parseUsageFromSse(text),
    };
  },
};

export {
  contextTokens,
  hasCacheActivity,
  grantedTtl,
  readEphemeralBreakdown,
  parseUsageFromJson,
  parseUsageFromSse,
  parseStopReasonFromJson,
  parseStopReasonFromSse,
  parseModelFromJson,
  parseModelFromSse,
  ANTHROPIC_PARSERS,
};
