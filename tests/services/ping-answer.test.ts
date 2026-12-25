import { describe, expect, test } from 'bun:test';

import { PING_PROMPT, SKIPPED_PING_HEADER } from '../../src/constants/keepalive.ts';
import type { ResponseParsers, Wire } from '../../src/models/cache.ts';
import {
  answerPing,
  carriesPingPrompt,
  skippedPingReason,
  skippedPingResponse,
} from '../../src/services/ping-answer.ts';
import { observeResponseUsage } from '../../src/services/response-observer.ts';
import { OPENAI_PARSERS } from '../../src/services/usage-openai.ts';
import { RESPONSES_PARSERS } from '../../src/services/usage-responses.ts';
import { ANTHROPIC_PARSERS } from '../../src/services/usage.ts';
import { makeRequest } from '../helpers/fixtures.ts';

const PARSERS: Record<Wire, ResponseParsers> = {
  'anthropic-messages': ANTHROPIC_PARSERS,
  'openai-chat': OPENAI_PARSERS,
  'openai-responses': RESPONSES_PARSERS,
};

const STOP: Record<Wire, string> = {
  'anthropic-messages': 'end_turn',
  'openai-chat': 'stop',
  'openai-responses': 'stop',
};

const WIRES: Wire[] = ['anthropic-messages', 'openai-chat', 'openai-responses'];

describe('skippedPingResponse', () => {
  for (const wire of WIRES) {
    test(`${wire}: a 200 event stream marked with the skip reason`, () => {
      const response = skippedPingResponse(wire, 'too-late', 'claude-sonnet-5-5');
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/event-stream');
      expect(response.headers.get(SKIPPED_PING_HEADER)).toBe('too-late');
    });

    test(`${wire}: parses as a finished reply that used no tokens`, async () => {
      const observed = observeResponseUsage(
        skippedPingResponse(wire, 'overtaken', 'claude-sonnet-5-5'),
        PARSERS[wire]
      );
      const drained = observed.response.text();
      const [usage, stopReason] = await Promise.all([observed.usage, observed.stopReason]);
      await drained;
      expect(usage?.inputTokens ?? 0).toBe(0);
      expect(usage?.cacheReadTokens ?? 0).toBe(0);
      expect(usage?.cacheWriteTokens ?? 0).toBe(0);
      expect(stopReason).toBe(STOP[wire]);
    });
  }

  test('names the requested model', async () => {
    const text = await skippedPingResponse('openai-chat', 'too-late', 'openai/gpt-5.6').text();
    expect(text).toContain('"model":"openai/gpt-5.6"');
  });
});

describe('skippedPingReason', () => {
  test('reads the reason back from a skipped-ping response', () => {
    expect(skippedPingReason(skippedPingResponse('anthropic-messages', 'overtaken', 'm'))).toBe(
      'overtaken'
    );
  });

  test('is undefined for a provider response', () => {
    expect(skippedPingReason(new Response('{}', { status: 200 }))).toBeUndefined();
  });

  test('ignores a header value it does not know', () => {
    const response = new Response('', { headers: { [SKIPPED_PING_HEADER]: 'whatever' } });
    expect(skippedPingReason(response)).toBeUndefined();
  });
});

describe('answerPing', () => {
  const answer = async (request: Request) =>
    answerPing(request, 'anthropic-messages', 'too-late', 'fallback-model');
  const ask = async (body: unknown) =>
    (await answer(makeRequest(JSON.stringify(body)))) !== undefined;
  const earlier = { role: 'user', content: 'earlier question' };

  test('a Messages body whose last message is the ping prompt in a text part', async () => {
    const last = { role: 'user', content: [{ type: 'text', text: PING_PROMPT }] };
    expect(await ask({ messages: [earlier, last] })).toBe(true);
  });

  test('a chat body whose last message is the ping prompt as a string', async () => {
    expect(await ask({ messages: [earlier, { role: 'user', content: PING_PROMPT }] })).toBe(true);
  });

  test('a Responses body whose last input item is the ping prompt', async () => {
    const last = { role: 'user', content: [{ type: 'input_text', text: PING_PROMPT }] };
    expect(await ask({ input: [earlier, last] })).toBe(true);
  });

  test("another caller's generate request is not a ping", async () => {
    expect(await ask({ messages: [{ role: 'user', content: 'Summarize this session' }] })).toBe(
      false
    );
  });

  test('the ping prompt earlier in the history does not count', async () => {
    const older = { role: 'user', content: PING_PROMPT };
    expect(await ask({ messages: [older, earlier] })).toBe(false);
  });

  test('a body that is not JSON is not a ping', async () => {
    expect(await answer(makeRequest('not json'))).toBeUndefined();
  });

  test("names the body's model, else the fallback", async () => {
    const last = { role: 'user', content: PING_PROMPT };
    const named = await answer(
      makeRequest(JSON.stringify({ messages: [last], model: 'claude-x' }))
    );
    expect(await named?.text()).toContain('"model":"claude-x"');
    const unnamed = await answer(makeRequest(JSON.stringify({ messages: [last] })));
    expect(await unnamed?.text()).toContain('"model":"fallback-model"');
  });
});

describe('carriesPingPrompt', () => {
  const carries = async (body: unknown) => carriesPingPrompt(makeRequest(JSON.stringify(body)));
  const earlier = { parts: [{ text: 'earlier question' }], role: 'user' };
  const ping = { parts: [{ text: PING_PROMPT }], role: 'user' };

  test('a Gemini body whose last turn holds the ping prompt', async () => {
    expect(await carries({ contents: [earlier, ping] })).toBe(true);
    // The host merges consecutive user turns, so the prompt can be one part among others.
    expect(
      await carries({ contents: [{ parts: [...earlier.parts, ...ping.parts], role: 'user' }] })
    ).toBe(true);
  });

  test('a Bedrock body whose last message is the ping prompt', async () => {
    expect(await carries({ messages: [{ content: [{ text: PING_PROMPT }], role: 'user' }] })).toBe(
      true
    );
  });

  test("another caller's Gemini request, or an earlier ping prompt, does not count", async () => {
    expect(await carries({ contents: [earlier] })).toBe(false);
    expect(await carries({ contents: [ping, earlier] })).toBe(false);
    expect(await carries({ contents: [] })).toBe(false);
    expect(await carries({ contents: 'text' })).toBe(false);
  });

  test("Gemini's parts only count in a Gemini body", async () => {
    expect(await carries({ messages: [ping] })).toBe(false);
    expect(await carries({ input: [ping] })).toBe(false);
  });

  test('a body that is not JSON does not count', async () => {
    expect(await carriesPingPrompt(makeRequest('not json'))).toBe(false);
  });
});
