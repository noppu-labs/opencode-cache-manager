import {
  PING_PROMPT,
  PING_REPLY,
  SKIPPED_PING_HEADER,
  SKIPPED_PING_ID,
} from '../constants/keepalive.ts';
import type { Wire } from '../models/cache.ts';
import { PING_SKIPS, type PingSkip } from '../models/keepalive.ts';
import { isRecord } from '../utils/is-record.ts';
import { readMessages } from './ping-alignment.ts';

function isPingSkip(value: string | null): value is PingSkip {
  return PING_SKIPS.some((reason) => reason === value);
}

/** One `event:`/`data:` frame; `name` is omitted on Chat Completions, which sends bare `data:` lines. */
function frame(data: unknown, name?: string): string {
  return `${name === undefined ? '' : `event: ${name}\n`}data: ${JSON.stringify(data)}\n\n`;
}

function anthropicStream(model: string): string {
  const usage = { input_tokens: 0, output_tokens: 0 };
  const message = {
    content: [],
    id: `msg_${SKIPPED_PING_ID}`,
    model,
    role: 'assistant',
    type: 'message',
  };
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
      { delta: { text: PING_REPLY, type: 'text_delta' }, index: 0, type: 'content_block_delta' },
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

function chatStream(model: string): string {
  const chunk = (rest: Record<string, unknown>): string =>
    frame({
      created: 0,
      id: `chatcmpl-${SKIPPED_PING_ID}`,
      model,
      object: 'chat.completion.chunk',
      ...rest,
    });
  return `${[
    chunk({
      choices: [
        { delta: { content: PING_REPLY, role: 'assistant' }, finish_reason: null, index: 0 },
      ],
    }),
    chunk({ choices: [{ delta: {}, finish_reason: 'stop', index: 0 }] }),
    chunk({ choices: [], usage: { completion_tokens: 0, prompt_tokens: 0, total_tokens: 0 } }),
  ].join('')}data: [DONE]\n\n`;
}

function responsesStream(model: string): string {
  const part = { annotations: [], text: PING_REPLY, type: 'output_text' };
  const item = {
    content: [part],
    id: `msg_${SKIPPED_PING_ID}`,
    role: 'assistant',
    status: 'completed',
    type: 'message',
  };
  const response = { created_at: 0, id: `resp_${SKIPPED_PING_ID}`, model, object: 'response' };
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
    event('response.output_text.delta', { ...at, delta: PING_REPLY }),
    event('response.output_text.done', { ...at, text: PING_REPLY }),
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

function skippedPingReason(response: Response): PingSkip | undefined {
  const value = response.headers.get(SKIPPED_PING_HEADER);
  return isPingSkip(value) ? value : undefined;
}

/** True for content that is the ping prompt, or that has it as one of its parts. */
function isPingPrompt(content: unknown): boolean {
  if (typeof content === 'string') return content === PING_PROMPT;
  return (
    Array.isArray(content) && content.some((part) => isRecord(part) && part.text === PING_PROMPT)
  );
}

function isPingPromptMessage(message: unknown): boolean {
  return isRecord(message) && isPingPrompt(message.content);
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
  const parsed = await readPing(request);
  if (!parsed) return undefined;
  const model = typeof parsed.body.model === 'string' ? parsed.body.model : fallbackModel;
  return skippedPingResponse(wire, reason, model);
}

async function readPing(request: Request): ReturnType<typeof readMessages> {
  const parsed = await readMessages(request);
  return parsed && isPingPromptMessage(parsed.messages.at(-1)) ? parsed : undefined;
}

/**
 * Whether the request's last message is exactly the ping prompt. Also reads Gemini's `contents`, a wire the plugin has
 * no answer for: a ping can go there once the user has changed the model.
 */
async function carriesPingPrompt(request: Request): Promise<boolean> {
  if ((await readPing(request)) !== undefined) return true;
  try {
    const body: unknown = JSON.parse(await request.clone().text());
    const last: unknown =
      isRecord(body) && Array.isArray(body.contents) ? body.contents.at(-1) : undefined;
    return isRecord(last) && isPingPrompt(last.parts);
  } catch {
    return false;
  }
}

export { answerPing, carriesPingPrompt, skippedPingReason, skippedPingResponse };
