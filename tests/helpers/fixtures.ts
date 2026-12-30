import type { CacheUsage } from '../../src/models/cache.ts';
import type { TransformOptions } from '../../src/services/cache-ttl.ts';
import { anthropicProfile } from '../../src/services/profiles/anthropic.ts';

function ephemeral(extra: Record<string, unknown> = {}) {
  return { type: 'ephemeral', ...extra };
}

/** A representative Anthropic payload with breakpoints on tools, system and messages. */
function sampleBody() {
  return {
    model: 'claude-sonnet-5-5',
    tools: [
      { name: 'tool_a', cache_control: ephemeral() },
      { name: 'tool_b' },
      {
        name: 'namespace',
        tools: [{ name: 'nested_a', cache_control: ephemeral() }, { name: 'nested_b' }],
      },
    ],
    system: [
      { type: 'text', text: 'You are helpful.', cache_control: ephemeral() },
      { type: 'text', text: 'Extra system text.' },
    ],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'hello', cache_control: ephemeral() },
          { type: 'text', text: 'world' },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
      {
        role: 'user',
        cache_control: ephemeral(),
        content: [{ type: 'text', text: 'tail' }],
      },
    ],
  } as Record<string, unknown>;
}

/** Collects every cache_control object found anywhere in a payload. */
function collectCacheControls(
  node: unknown,
  out: Record<string, unknown>[] = []
): Record<string, unknown>[] {
  if (typeof node !== 'object' || node === null) return out;
  if (Array.isArray(node)) {
    for (const item of node) collectCacheControls(item, out);
    return out;
  }
  const rec = node as Record<string, unknown>;
  const cc = rec.cache_control;
  if (typeof cc === 'object' && cc !== null) out.push(cc as Record<string, unknown>);
  for (const value of Object.values(rec)) collectCacheControls(value, out);
  return out;
}

function makeRequest(
  body: string | undefined,
  headers: Record<string, string> = {},
  options: { method?: string } = {}
) {
  return new Request('https://api.anthropic.com/v1/messages', {
    method: options.method ?? 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });
}

function parsedBodyOf(request: Request) {
  return request.clone().json() as Promise<Record<string, unknown>>;
}

/** Usage objects captured from OpenAI-compatible endpoints (see the plan's "Usage shapes seen on the wire"). */
const openaiUsage = {
  omnirouteAutoWrite: {
    prompt_tokens: 1698,
    completion_tokens: 4,
    total_tokens: 1702,
    reasoning_tokens: 0,
    completion_tokens_details: { reasoning_tokens: 0 },
    cache_creation_input_tokens: 14_845,
    prompt_tokens_details: { cache_creation_in_prompt: false },
  },
  omnirouteAutoRead: {
    prompt_tokens: 16_543,
    completion_tokens: 4,
    total_tokens: 16_547,
    reasoning_tokens: 0,
    prompt_tokens_details: { cached_tokens: 14_845 },
    completion_tokens_details: { reasoning_tokens: 0 },
    cache_read_input_tokens: 14_845,
  },
  omnirouteClaudeWrite: {
    prompt_tokens: 11,
    completion_tokens: 6,
    total_tokens: 17,
    prompt_tokens_details: {
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 30_626 },
      cache_creation_input_tokens: 30_626,
      cache_creation_tokens: 30_626,
      cache_creation_in_prompt: false,
    },
    cache_creation_input_tokens: 30_626,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 30_626 },
  },
  lunaSplitWrite: {
    prompt_tokens: 27_913,
    completion_tokens: 6,
    total_tokens: 27_919,
    prompt_tokens_details: {
      cached_tokens: 0,
      cache_write_tokens: 27_910,
      cache_write_tokens_details: { ttl_30m_tokens: 7, ttl_12h_tokens: 27_903 },
    },
  },
  lunaWrite: {
    prompt_tokens: 8887,
    completion_tokens: 5,
    total_tokens: 8892,
    cached_tokens: 0,
    reasoning_tokens: 0,
    prompt_tokens_details: { cached_tokens: 0 },
    cache_creation_input_tokens: 8884,
    cost: 0.0011133,
  },
  lunaRead: {
    prompt_tokens: 8906,
    completion_tokens: 61,
    total_tokens: 8967,
    cached_tokens: 8884,
    reasoning_tokens: 53,
    prompt_tokens_details: { cached_tokens: 8884 },
    cache_creation_input_tokens: 19,
    cost: 0.000122015,
  },
  deepseekRead: {
    prompt_tokens: 10_195,
    completion_tokens: 3,
    total_tokens: 10_198,
    cached_tokens: 10_112,
    reasoning_tokens: 0,
    prompt_tokens_details: { cached_tokens: 10_112 },
    cache_creation_input_tokens: 0,
  },
};

/** A streamed Chat Completions response: content chunk, finish chunk, usage-only chunk, `[DONE]`. */
function openaiSse(
  usage: unknown,
  options: { finishReason?: string; model?: string; provider?: string } = {}
): string {
  const { finishReason = 'stop', model = 'openai/gpt-6-luna', provider = 'OpenAI' } = options;
  const chunk = (value: Record<string, unknown>) => `data: ${JSON.stringify(value)}\n\n`;
  return `${
    chunk({
      model,
      provider,
      choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }],
    }) +
    chunk({ model, provider, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] }) +
    chunk({ model, provider, choices: [], usage })
  }data: [DONE]\n\n`;
}

/** Anthropic usage with cache reads and a 1h write. */
const fullUsage = {
  input_tokens: 10,
  cache_read_input_tokens: 60_000,
  cache_creation_input_tokens: 500,
  cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 500 },
};

/** `fullUsage` as parsed. */
const fullParsed: CacheUsage = {
  inputTokens: 10,
  cacheReadTokens: 60_000,
  cacheWriteReported: true,
  cacheWriteTokens: 500,
  outputTokens: 0,
  write5mTokens: 0,
  write30mTokens: undefined,
  write12hTokens: undefined,
  write1hTokens: 500,
};

/** An Anthropic SSE stream: usage in `message_start`, a cache-read update in `message_delta`. */
function sse(usage: unknown): string {
  return (
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage } })}\n\n` +
    `event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":5,"cache_read_input_tokens":61000}}\n\n`
  );
}

/** Usage objects captured from OpenRouter's `/responses` endpoint on `openai/gpt-6-luna` (probe notes, "Responses wire"). */
const responsesUsage = {
  probe12h: {
    input_tokens: 8163,
    input_tokens_details: {
      cached_tokens: 0,
      cache_write_tokens: 8160,
      cache_write_tokens_details: { ttl_30m_tokens: 33, ttl_12h_tokens: 8127 },
    },
    output_tokens: 5,
  },
  write: {
    input_tokens: 8888,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 8885 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 8893,
  },
  read: {
    input_tokens: 8907,
    input_tokens_details: { cached_tokens: 8885, cache_write_tokens: 19 },
    output_tokens: 16,
    output_tokens_details: { reasoning_tokens: 8 },
    total_tokens: 8923,
  },
};

/** A streamed Responses reply: created, a text delta, the output item, then the closing `response.completed` (or `response.incomplete`). */
function responsesSse(
  usage: unknown,
  options: { model?: string; status?: string; toolCall?: boolean; event?: string } = {}
): string {
  const {
    model = 'openai/gpt-6-luna',
    status = 'completed',
    toolCall = false,
    event = 'response.completed',
  } = options;
  const frame = (name: string, value: Record<string, unknown>) =>
    `event: ${name}\ndata: ${JSON.stringify({ type: name, ...value })}\n\n`;
  const output = toolCall
    ? [{ type: 'function_call', name: 'read', call_id: 'call_1', arguments: '{}' }]
    : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hi' }] }];
  return (
    frame('response.created', { response: { model, status: 'in_progress', output: [] } }) +
    frame('response.output_text.delta', { delta: 'hi' }) +
    frame(event, { response: { model, status, output, usage } })
  );
}

/** `transformHttpRequest` options for a primary request through the anthropic profile, with overrides. */
function transformOpts(overrides: Partial<TransformOptions> = {}): TransformOptions {
  return {
    wire: 'anthropic-messages',
    profile: anthropicProfile,
    kind: 'primary',
    isPing: false,
    inject: false,
    ...overrides,
  };
}

export {
  ephemeral,
  sampleBody,
  collectCacheControls,
  makeRequest,
  parsedBodyOf,
  openaiUsage,
  openaiSse,
  fullUsage,
  fullParsed,
  sse,
  responsesUsage,
  responsesSse,
  transformOpts,
};
