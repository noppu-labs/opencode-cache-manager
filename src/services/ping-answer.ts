import { PING_PROMPT, SKIPPED_PING_HEADER } from '../constants/keepalive.ts';
import type { Wire } from '../models/cache.ts';
import type { PingSkip } from '../models/keepalive.ts';
import { isRecord } from '../utils/is-record.ts';
import { readMessages } from './ping-alignment.ts';

const REPLY = 'OK';
const ID = 'skipped_ping';

function isPingSkip(value: string | null): value is PingSkip {
  return value === 'overtaken' || value === 'too-late';
}

/** One `event:`/`data:` frame; `name` is omitted on Chat Completions, which sends bare `data:` lines. */
function frame(data: unknown, name?: string): string {
  return `${name === undefined ? '' : `event: ${name}\n`}data: ${JSON.stringify(data)}\n\n`;
}

/** The Messages stream of a finished reply: start, one text block, end_turn, stop. */
function anthropicStream(model: string): string {
  const usage = { input_tokens: 0, output_tokens: 0 };
  const message = { content: [], id: `msg_${ID}`, model, role: 'assistant', type: 'message' };
  return [
    frame(
      {
        message: { ...message, stop_reason: null, stop_sequence: null, usage },
        type: 'message_start',
      },
      'message_start'
    ),
    frame(
      { content_block: { text: '', type: 'text' }, index: 0, type: 'content_block_start' },
      'content_block_start'
    ),
    frame(
      { delta: { text: REPLY, type: 'text_delta' }, index: 0, type: 'content_block_delta' },
      'content_block_delta'
    ),
    frame({ index: 0, type: 'content_block_stop' }, 'content_block_stop'),
    frame(
      {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        type: 'message_delta',
        usage: { output_tokens: 0 },
      },
      'message_delta'
    ),
    frame({ type: 'message_stop' }, 'message_stop'),
  ].join('');
}

/** The Chat Completions stream of a finished reply: content, `stop`, a usage-only chunk, `[DONE]`. */
function chatStream(model: string): string {
  const chunk = (rest: Record<string, unknown>): string =>
    frame({ created: 0, id: `chatcmpl-${ID}`, model, object: 'chat.completion.chunk', ...rest });
  return `${[
    chunk({
      choices: [{ delta: { content: REPLY, role: 'assistant' }, finish_reason: null, index: 0 }],
    }),
    chunk({ choices: [{ delta: {}, finish_reason: 'stop', index: 0 }] }),
    chunk({ choices: [], usage: { completion_tokens: 0, prompt_tokens: 0, total_tokens: 0 } }),
  ].join('')}data: [DONE]\n\n`;
}

/** The Responses stream of a finished reply: created, one output message with its text, completed. */
function responsesStream(model: string): string {
  const part = { annotations: [], text: REPLY, type: 'output_text' };
  const item = {
    content: [part],
    id: `msg_${ID}`,
    role: 'assistant',
    status: 'completed',
    type: 'message',
  };
  const response = { created_at: 0, id: `resp_${ID}`, model, object: 'response' };
  const usage = {
    input_tokens: 0,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 0,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 0,
  };
  let sequence = 0;
  const event = (type: string, rest: Record<string, unknown>): string =>
    frame({ sequence_number: sequence++, type, ...rest }, type);
  const at = { content_index: 0, item_id: item.id, output_index: 0 };
  return [
    event('response.created', { response: { ...response, output: [], status: 'in_progress' } }),
    event('response.output_item.added', {
      item: { ...item, content: [], status: 'in_progress' },
      output_index: 0,
    }),
    event('response.content_part.added', { ...at, part: { ...part, text: '' } }),
    event('response.output_text.delta', { ...at, delta: REPLY }),
    event('response.output_text.done', { ...at, text: REPLY }),
    event('response.content_part.done', { ...at, part }),
    event('response.output_item.done', { item, output_index: 0 }),
    event('response.completed', {
      response: { ...response, output: [item], status: 'completed', usage },
    }),
  ].join('');
}

const STREAMS: Record<Wire, (model: string) => string> = {
  'anthropic-messages': anthropicStream,
  'openai-chat': chatStream,
  'openai-responses': responsesStream,
};

/**
 * The answer to a ping that is not sent: 200 with the wire's event stream of a finished reply that used no tokens, so
 * the host's `generate` resolves as for a real ping. Every OpenCode wire is requested with `stream: true`, so a JSON
 * body would not parse. `SKIPPED_PING_HEADER` carries the reason to this plugin's own `http.response` hook.
 */
function skippedPingResponse(wire: Wire, reason: PingSkip, model: string): Response {
  const headers = new Headers({ 'cache-control': 'no-cache', 'content-type': 'text/event-stream' });
  headers.set(SKIPPED_PING_HEADER, reason);
  return new Response(STREAMS[wire](model), { headers, status: 200 });
}

/** The skip reason of a response `skippedPingResponse` built; undefined for any other response. */
function skippedPingReason(response: Response): PingSkip | undefined {
  const value = response.headers.get(SKIPPED_PING_HEADER);
  return isPingSkip(value) ? value : undefined;
}

/** Whether a message, or one of its content parts, is exactly the ping prompt. */
function isPingPromptMessage(message: unknown): boolean {
  if (!isRecord(message)) return false;
  const { content } = message;
  if (typeof content === 'string') return content === PING_PROMPT;
  return (
    Array.isArray(content) && content.some((part) => isRecord(part) && part.text === PING_PROMPT)
  );
}

/**
 * The local answer to a ping, or undefined when the request's last message is not the ping prompt. The ping tracker
 * counts every `generate` call of a session as a ping while one is pending, so this check keeps a local answer from
 * reaching another caller's `generate`. The stream names the model the body asked for.
 */
async function answerPing(
  request: Request,
  wire: Wire,
  reason: PingSkip,
  fallbackModel: string
): Promise<Response | undefined> {
  const parsed = await readMessages(request);
  if (!parsed || !isPingPromptMessage(parsed.messages.at(-1))) return undefined;
  const model = typeof parsed.body.model === 'string' ? parsed.body.model : fallbackModel;
  return skippedPingResponse(wire, reason, model);
}

export { answerPing, skippedPingReason, skippedPingResponse };
