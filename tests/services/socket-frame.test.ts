import { describe, expect, test } from 'bun:test';

import { isBreakpointRejection, rewriteSocketFrame } from '../../src/services/socket-frame.ts';

type Rec = Record<string, unknown>;

const BREAKPOINT = { mode: 'explicit', ttl: '12h' };

/** A full `response.create` frame, as the probe sent it: a developer string message, then the user turn. */
const fullFrame = (): Rec => ({
  input: [
    { content: 'You are a helpful assistant.', role: 'developer' },
    { content: [{ text: 'Hello there', type: 'input_text' }], role: 'user', type: 'message' },
  ],
  model: 'gpt-5.6',
  type: 'response.create',
});

/** A continuation frame: the previous response's ID and only the new user item. */
const continuationFrame = (): Rec => ({
  input: [{ content: [{ text: 'And then?', type: 'input_text' }], role: 'user', type: 'message' }],
  model: 'gpt-5.6',
  previous_response_id: 'resp_123',
  type: 'response.create',
});

const items = (body: Rec): Rec[] => body.input as Rec[];
const parts = (item: Rec): Rec[] => item.content as Rec[];

describe('rewriteSocketFrame on a full frame', () => {
  test('hybrid puts the breakpoint on the developer text part', () => {
    const body = fullFrame();
    expect(rewriteSocketFrame(body, 'hybrid')).toBe(true);
    const [developer, user] = items(body);
    expect(parts(developer)[0].prompt_cache_breakpoint).toEqual(BREAKPOINT);
    expect(parts(user)[0].prompt_cache_breakpoint).toBeUndefined();
    expect(body.prompt_cache_options).toBeUndefined();
  });

  test('1h puts the breakpoint on the last user text', () => {
    const body = fullFrame();
    expect(rewriteSocketFrame(body, '1h')).toBe(true);
    const [developer, user] = items(body);
    expect(parts(user)[0].prompt_cache_breakpoint).toEqual(BREAKPOINT);
    expect(developer.content).toBe('You are a helpful assistant.');
    expect(body.prompt_cache_options).toBeUndefined();
  });

  test('5m adds no breakpoint', () => {
    const body = fullFrame();
    expect(rewriteSocketFrame(body, '5m')).toBe(false);
    expect(body).toEqual(fullFrame());
  });
});

describe('rewriteSocketFrame on a continuation frame', () => {
  test('hybrid leaves it alone: its system prompt is already cached upstream', () => {
    const body = continuationFrame();
    expect(rewriteSocketFrame(body, 'hybrid')).toBe(false);
    expect(body).toEqual(continuationFrame());
  });

  test("1h puts the breakpoint on the delta's user text", () => {
    const body = continuationFrame();
    expect(rewriteSocketFrame(body, '1h')).toBe(true);
    expect(parts(items(body)[0])[0].prompt_cache_breakpoint).toEqual(BREAKPOINT);
    expect(body.prompt_cache_options).toBeUndefined();
  });

  test('5m leaves it alone', () => {
    const body = continuationFrame();
    expect(rewriteSocketFrame(body, '5m')).toBe(false);
    expect(body).toEqual(continuationFrame());
  });
});

describe('isBreakpointRejection', () => {
  test("matches the probe's error frame by its message", () => {
    const frame = {
      error: {
        code: null,
        message:
          "[_PromptCacheBreakpointTTLParam] [input[0].content[0].prompt_cache_breakpoint.ttl] [invalid_enum_value] Invalid enum value. Expected '5m' | '1h', received '12h'",
        param: null,
        type: 'invalid_request_error',
      },
      status: 400,
      type: 'error',
    };
    expect(isBreakpointRejection(frame)).toBe(true);
  });

  test('matches a response.failed naming prompt_cache_options', () => {
    const event = {
      response: { error: { message: "Unknown parameter: 'prompt_cache_options'." } },
      type: 'response.failed',
    };
    expect(isBreakpointRejection(event)).toBe(true);
  });

  test('ignores an unrelated 400', () => {
    const frame = {
      error: { code: null, message: 'Invalid value for input.', param: null },
      status: 400,
      type: 'error',
    };
    expect(isBreakpointRejection(frame)).toBe(false);
  });

  test('ignores the field name outside an error event', () => {
    expect(
      isBreakpointRejection({
        delta: 'prompt_cache_breakpoint',
        type: 'response.output_text.delta',
      })
    ).toBe(false);
  });

  test('ignores anything that is not an object', () => {
    expect(isBreakpointRejection('prompt_cache_breakpoint')).toBe(false);
    expect(isBreakpointRejection(null)).toBe(false);
    expect(isBreakpointRejection([])).toBe(false);
  });
});
