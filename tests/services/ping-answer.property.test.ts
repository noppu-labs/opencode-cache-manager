import { describe, expect, test } from 'bun:test';

import * as fc from 'fast-check';

import { PING_PROMPT } from '../../src/constants/keepalive.ts';
import type { ResponseParsers, Wire } from '../../src/models/cache.ts';
import { PING_SKIPS } from '../../src/models/keepalive.ts';
import { answerPing, skippedPingResponse } from '../../src/services/ping-answer.ts';
import { observeResponseUsage } from '../../src/services/response-observer.ts';
import { OPENAI_PARSERS } from '../../src/services/usage-openai.ts';
import { RESPONSES_PARSERS } from '../../src/services/usage-responses.ts';
import { ANTHROPIC_PARSERS } from '../../src/services/usage.ts';
import { anyBody, wire } from '../helpers/arbitraries.ts';
import { makeRequest } from '../helpers/fixtures.ts';

const PARSERS: Record<Wire, ResponseParsers> = {
  'anthropic-messages': ANTHROPIC_PARSERS,
  'openai-chat': OPENAI_PARSERS,
  'openai-responses': RESPONSES_PARSERS,
};

const reason = fc.constantFrom(...PING_SKIPS);

/** A message carrying the ping prompt, as a string or as one part among others. */
const pingMessage = fc.oneof(
  fc.constant({ content: PING_PROMPT, role: 'user' }),
  fc.constant({ content: [{ text: PING_PROMPT, type: 'text' }], role: 'user' }),
  fc.constant({
    content: [
      { text: 'earlier', type: 'input_text' },
      { text: PING_PROMPT, type: 'input_text' },
    ],
    role: 'user',
    type: 'message',
  })
);

/** Bodies whose message list may hold a ping message anywhere, including last. */
const bodyWithPing = fc
  .tuple(anyBody, pingMessage, fc.nat(), fc.constantFrom('messages', 'input'))
  .map(([body, ping, at, key]) => {
    const list = Array.isArray(body[key]) ? [...(body[key] as unknown[])] : [];
    list.splice(at % (list.length + 1), 0, ping);
    return { ...body, [key]: list };
  });

/** The rule, stated apart from the code: the body's message list ends in a message that is exactly the ping prompt. */
function endsInPing(body: Record<string, unknown>): boolean {
  let list: unknown[] | undefined;
  if (Array.isArray(body.messages)) list = body.messages;
  else if (Array.isArray(body.input)) list = body.input;
  const last: unknown = list?.at(-1);
  if (typeof last !== 'object' || last === null) return false;
  const { content } = last as { content?: unknown };
  if (content === PING_PROMPT) return true;
  return (
    Array.isArray(content) &&
    content.some(
      (part: unknown) =>
        typeof part === 'object' &&
        part !== null &&
        (part as { text?: unknown }).text === PING_PROMPT
    )
  );
}

describe('answerPing', () => {
  test('answers exactly when the last message is the ping prompt', async () => {
    await fc.assert(
      fc.property(fc.oneof(anyBody, bodyWithPing), wire, reason, async (body, w, why) => {
        const answer = await answerPing(makeRequest(JSON.stringify(body)), w, why, 'fallback');
        expect(answer !== undefined).toBe(endsInPing(body));
      })
    );
  });
});

describe('skippedPingResponse', () => {
  test("every wire's stream parses back through that wire's parsers to zero usage, for any model", async () => {
    await fc.assert(
      fc.property(wire, reason, fc.string(), async (w, why, model) => {
        const observed = observeResponseUsage(skippedPingResponse(w, why, model), PARSERS[w]);
        const drained = observed.response.text();
        const [usage, stopReason] = await Promise.all([observed.usage, observed.stopReason]);
        await drained;
        expect(usage?.inputTokens ?? 0).toBe(0);
        expect(usage?.cacheReadTokens ?? 0).toBe(0);
        expect(usage?.cacheWriteTokens ?? 0).toBe(0);
        expect(usage?.outputTokens ?? 0).toBe(0);
        expect(stopReason).toBeDefined();
      })
    );
  });
});
