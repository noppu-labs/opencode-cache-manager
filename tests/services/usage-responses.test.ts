import { describe, expect, test } from 'bun:test';

import { RESPONSES_PARSERS, observeResponsesEvent } from '../../src/services/usage-responses.ts';
import { responsesSse, responsesUsage } from '../helpers/fixtures.ts';

const writeParsed = {
  inputTokens: 3,
  cacheReadTokens: 0,
  cacheWriteReported: true,
  cacheWriteTokens: 8885,
  write5mTokens: undefined,
  write30mTokens: undefined,
  write12hTokens: undefined,
  outputTokens: 5,
  write1hTokens: undefined,
};
const readParsed = {
  inputTokens: 3,
  cacheReadTokens: 8885,
  cacheWriteReported: true,
  cacheWriteTokens: 19,
  write5mTokens: undefined,
  write30mTokens: undefined,
  write12hTokens: undefined,
  outputTokens: 16,
  write1hTokens: undefined,
};

const jsonBody = (usage: unknown, extra: Record<string, unknown> = {}) => ({
  model: 'openai/gpt-6-luna',
  status: 'completed',
  output: [{ type: 'message', content: [] }],
  usage,
  ...extra,
});

describe('RESPONSES_PARSERS.fromJson', () => {
  const breakdownParsed = {
    inputTokens: 3,
    cacheReadTokens: 0,
    cacheWriteReported: true,
    cacheWriteTokens: 8160,
    outputTokens: 5,
    write5mTokens: undefined,
    write1hTokens: undefined,
    write30mTokens: 33,
    write12hTokens: 8127,
  };

  test('reads the per-TTL write breakdown', () => {
    const body = jsonBody(responsesUsage.probe12h);
    expect(RESPONSES_PARSERS.fromJson(body).usage).toEqual(breakdownParsed);
    expect(RESPONSES_PARSERS.fromSse(responsesSse(responsesUsage.probe12h)).usage).toEqual(
      breakdownParsed
    );
    expect(observeResponsesEvent({ type: 'response.completed', response: body })?.usage).toEqual(
      breakdownParsed
    );
  });

  test('a breakdown missing one key reads it as 0', () => {
    const usage = {
      input_tokens: 600,
      input_tokens_details: {
        cache_write_tokens: 500,
        cache_write_tokens_details: { ttl_12h_tokens: 500 },
      },
    };
    expect(RESPONSES_PARSERS.fromJson(jsonBody(usage)).usage).toMatchObject({
      write30mTokens: 0,
      write12hTokens: 500,
    });
  });

  test('a non-object breakdown is undefined', () => {
    const usage = {
      input_tokens: 600,
      input_tokens_details: { cache_write_tokens: 500, cache_write_tokens_details: 'x' },
    };
    expect(RESPONSES_PARSERS.fromJson(jsonBody(usage)).usage).toMatchObject({
      write30mTokens: undefined,
      write12hTokens: undefined,
    });
  });

  test('reads cache writes and reads from input_tokens_details', () => {
    expect(RESPONSES_PARSERS.fromJson(jsonBody(responsesUsage.write)).usage).toEqual(writeParsed);
    expect(RESPONSES_PARSERS.fromJson(jsonBody(responsesUsage.read)).usage).toEqual(readParsed);
  });

  test('distinguishes a reported zero write from a missing write count', () => {
    const readOnly = { input_tokens: 100, input_tokens_details: { cached_tokens: 30 } };
    const zeroWrite = {
      ...readOnly,
      input_tokens_details: { ...readOnly.input_tokens_details, cache_write_tokens: 0 },
    };
    expect(
      RESPONSES_PARSERS.fromJson(jsonBody(readOnly)).usage?.cacheWriteReported
    ).toBeUndefined();
    expect(RESPONSES_PARSERS.fromJson(jsonBody(zeroWrite)).usage?.cacheWriteReported).toBe(true);
    expect(
      observeResponsesEvent({ type: 'response.completed', response: jsonBody(zeroWrite) })?.usage
        ?.cacheWriteReported
    ).toBe(true);
  });

  test('without cache details the whole input is uncached', () => {
    const { usage } = RESPONSES_PARSERS.fromJson(jsonBody({ input_tokens: 100, output_tokens: 3 }));
    expect(usage).toEqual({
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      write5mTokens: undefined,
      write30mTokens: undefined,
      write12hTokens: undefined,
      outputTokens: 3,
      write1hTokens: undefined,
    });
  });

  test('reads output_tokens as outputTokens, 0 when absent', () => {
    const out = (usage: unknown) => RESPONSES_PARSERS.fromJson(jsonBody(usage)).usage?.outputTokens;
    expect(out({ input_tokens: 100, output_tokens: 12 })).toBe(12);
    expect(out({ input_tokens: 100 })).toBe(0);
  });

  test('input never goes negative', () => {
    const { usage } = RESPONSES_PARSERS.fromJson(
      jsonBody({ input_tokens: 10, input_tokens_details: { cached_tokens: 50 } })
    );
    expect(usage?.inputTokens).toBe(0);
  });

  test('a body without usage, or with a non-numeric input_tokens, has none', () => {
    expect(RESPONSES_PARSERS.fromJson({ model: 'm' }).usage).toBeUndefined();
    expect(RESPONSES_PARSERS.fromJson(jsonBody({ input_tokens: 'x' })).usage).toBeUndefined();
    expect(RESPONSES_PARSERS.fromJson(null).usage).toBeUndefined();
    expect(RESPONSES_PARSERS.fromJson('text').usage).toBeUndefined();
  });

  test('completed is stop, a trailing function call is tool_use', () => {
    expect(RESPONSES_PARSERS.fromJson(jsonBody(responsesUsage.write)).stopReason).toBe('stop');
    const withTool = jsonBody(responsesUsage.write, {
      output: [
        { type: 'message', content: [] },
        { type: 'function_call', name: 'read' },
      ],
    });
    expect(RESPONSES_PARSERS.fromJson(withTool).stopReason).toBe('tool_use');
  });

  test('another status passes through, and a missing one is undefined', () => {
    expect(
      RESPONSES_PARSERS.fromJson(jsonBody(responsesUsage.write, { status: 'incomplete' }))
        .stopReason
    ).toBe('incomplete');
    expect(RESPONSES_PARSERS.fromJson({ usage: responsesUsage.write }).stopReason).toBeUndefined();
  });

  test('identity is the model', () => {
    expect(RESPONSES_PARSERS.fromJson(jsonBody(responsesUsage.write)).identity).toEqual({
      model: 'openai/gpt-6-luna',
    });
    expect(RESPONSES_PARSERS.fromJson({ usage: responsesUsage.write }).identity).toBeUndefined();
  });
});

describe('RESPONSES_PARSERS.fromSse', () => {
  test('takes usage, stop reason and model from response.completed', () => {
    const parsed = RESPONSES_PARSERS.fromSse(responsesSse(responsesUsage.read));
    expect(parsed.usage).toEqual(readParsed);
    expect(parsed.stopReason).toBe('stop');
    expect(parsed.identity).toEqual({ model: 'openai/gpt-6-luna' });
  });

  test('a function call output reads as tool_use', () => {
    expect(
      RESPONSES_PARSERS.fromSse(responsesSse(responsesUsage.write, { toolCall: true })).stopReason
    ).toBe('tool_use');
  });

  test('response.incomplete carries usage too', () => {
    const text = responsesSse(responsesUsage.write, {
      event: 'response.incomplete',
      status: 'incomplete',
    });
    const parsed = RESPONSES_PARSERS.fromSse(text);
    expect(parsed.usage).toEqual(writeParsed);
    expect(parsed.stopReason).toBe('incomplete');
  });

  test('the in-progress response.created event is not read as the final one', () => {
    const created = `data: ${JSON.stringify({ type: 'response.created', response: { model: 'm', usage: responsesUsage.read } })}\n\n`;
    expect(RESPONSES_PARSERS.fromSse(created)).toEqual({});
  });

  test('the last terminal event wins', () => {
    const text = responsesSse(responsesUsage.write) + responsesSse(responsesUsage.read);
    expect(RESPONSES_PARSERS.fromSse(text).usage).toEqual(readParsed);
  });

  test('a bare response object on a data line is accepted', () => {
    const text = `data: ${JSON.stringify(jsonBody(responsesUsage.write))}\n\ndata: [DONE]\n\n`;
    const parsed = RESPONSES_PARSERS.fromSse(text);
    expect(parsed.usage).toEqual(writeParsed);
    expect(parsed.stopReason).toBe('stop');
  });

  test('junk, [DONE] and empty text yield nothing', () => {
    expect(RESPONSES_PARSERS.fromSse('')).toEqual({});
    expect(RESPONSES_PARSERS.fromSse('data: [DONE]\n\ndata: {oops\n\n')).toEqual({});
  });

  test('a stream cut before the terminal event yields nothing', () => {
    const cut = responsesSse(responsesUsage.write).split('event: response.completed')[0] ?? '';
    expect(RESPONSES_PARSERS.fromSse(cut)).toEqual({});
  });
});

describe('observeResponsesEvent', () => {
  test('reads the usage of a response.completed event', () => {
    const event = {
      response: {
        model: 'gpt-5.6',
        status: 'completed',
        usage: {
          input_tokens: 8163,
          input_tokens_details: { cache_write_tokens: 8160, cached_tokens: 0 },
          output_tokens: 20,
        },
      },
      type: 'response.completed',
    };
    expect(observeResponsesEvent(event)?.usage).toMatchObject({
      cacheReadTokens: 0,
      cacheWriteReported: true,
      cacheWriteTokens: 8160,
      inputTokens: 3,
      outputTokens: 20,
    });
  });

  test('ignores every non-terminal event', () => {
    expect(
      observeResponsesEvent({ delta: 'hi', type: 'response.output_text.delta' })
    ).toBeUndefined();
    expect(observeResponsesEvent({ response: {}, type: 'response.created' })).toBeUndefined();
    expect(observeResponsesEvent('nope')).toBeUndefined();
  });
});
