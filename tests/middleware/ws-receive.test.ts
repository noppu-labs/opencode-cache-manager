import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';

import type { PluginOptions } from '../../src/config/settings.ts';
import { createWsReceiveHook } from '../../src/middleware/ws-receive.ts';
import type { ModelRef, ResponseIdentity } from '../../src/models/cache.ts';
import type { WsReceiveEvent } from '../../src/models/socket.ts';
import type { KeepaliveEngine, ResponseInfo } from '../../src/services/keepalive-engine.ts';
import { SocketTurns } from '../../src/services/socket-turns.ts';
import { useDebugTrace } from '../helpers/debug-log.ts';
import { responsesUsage } from '../helpers/fixtures.ts';

/** The probe's error message for a breakpoint the model does not accept. */
const REJECTION =
  "[_PromptCacheBreakpointTTLParam] [input[0].content[0].prompt_cache_breakpoint.ttl] [invalid_enum_value] Invalid enum value. Expected '5m' | '1h', received '12h'";

async function flush() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

function harness(options: Partial<PluginOptions> = {}) {
  const observed: { sessionID: string; info: ResponseInfo }[] = [];
  const learned: { ref: ModelRef; identity: ResponseIdentity | undefined }[] = [];
  const engine = {
    responseObserved: async (sessionID: string, info: ResponseInfo) => {
      observed.push({ info, sessionID });
    },
  } as unknown as KeepaliveEngine;
  const profiles = {
    learnFromResponse: async (ref: ModelRef, identity: ResponseIdentity | undefined) => {
      learned.push({ identity, ref });
    },
  };
  const turns = new SocketTurns();
  const hook = createWsReceiveHook({
    engine,
    options: {
      cacheProfiles: [],
      modelsDevPrices: false,
      respectOpenCodeTtl: false,
      openaiCompatible: true,
      ...options,
    },
    profiles,
    turns,
  });
  return { hook, learned, observed, turns };
}

function event(frame: unknown, overrides: Partial<WsReceiveEvent> = {}): WsReceiveEvent {
  return {
    frame: typeof frame === 'string' ? frame : JSON.stringify(frame),
    kind: 'primary',
    model: { id: 'gpt-5.6', providerID: 'openai' },
    sessionID: 'ses_a',
    ...overrides,
  };
}

/** Runs the hook on a frame and checks the frame was never written. */
async function receive(
  hook: (evt: WsReceiveEvent) => Promise<void>,
  frame: unknown,
  overrides: Partial<WsReceiveEvent> = {}
) {
  const evt = event(frame, overrides);
  const original = evt.frame;
  let writes = 0;
  const watched = {
    ...evt,
    get frame() {
      return original;
    },
    set frame(_value: string) {
      writes++;
    },
  };
  await hook(watched);
  expect(writes).toBe(0);
}

const fullFrame = () => ({
  input: [{ content: [{ text: 'hi', type: 'input_text' }], role: 'user', type: 'message' }],
  model: 'gpt-5.6',
  type: 'response.create',
});
const itemDone = { item: { type: 'message' }, type: 'response.output_item.done' };
const outputItem = { content: [], role: 'assistant', type: 'message' };
const completed = (
  model = 'gpt-5.6-2026-11-01',
  output: unknown[] = [outputItem],
  id = 'resp_1'
) => ({
  response: {
    id,
    model,
    output,
    status: 'completed',
    usage: responsesUsage.write,
  },
  type: 'response.completed',
});
const errorFrame = (message = REJECTION) => ({
  error: { code: null, message, param: null, type: 'invalid_request_error' },
  status: 400,
  type: 'error',
});

describe('createWsReceiveHook on a completed turn', () => {
  test('reports usage once, learns the profile and closes the turn', async () => {
    const h = harness();
    h.turns.sent('ses_a', fullFrame(), true);
    await receive(h.hook, itemDone);
    await receive(h.hook, itemDone);
    await receive(h.hook, completed(undefined, [outputItem, outputItem]));
    await flush();

    expect(h.observed).toHaveLength(1);
    expect(h.observed[0]).toEqual({
      info: {
        isPing: false,
        kind: 'primary',
        model: { id: 'gpt-5.6', providerID: 'openai' },
        ok: true,
        reportedModel: 'gpt-5.6-2026-11-01',
        stopReason: 'stop',
        unmanaged: false,
        usage: {
          cacheReadTokens: 0,
          cacheWriteReported: true,
          cacheWriteTokens: 8885,
          inputTokens: 3,
          outputTokens: 5,
          write1hTokens: undefined,
          write5mTokens: undefined,
          write30mTokens: undefined,
          write12hTokens: undefined,
        },
      },
      sessionID: 'ses_a',
    });
    expect(h.learned).toEqual([
      { identity: { model: 'gpt-5.6-2026-11-01' }, ref: { id: 'gpt-5.6', providerID: 'openai' } },
    ]);
    expect(h.turns.rewrote('ses_a')).toBe(false);
    const next = h.turns.sent(
      'ses_a',
      { ...fullFrame(), input: [], previous_response_id: 'resp_1' },
      true
    );
    expect(next).toHaveLength(3);
    expect(next?.slice(1)).toEqual([undefined, undefined]);
  });

  test("the record's holes follow response.output, else the counted output items", async () => {
    const h = harness();
    const next = () =>
      h.turns.sent('ses_a', { ...fullFrame(), input: [], previous_response_id: 'resp_1' }, true);
    h.turns.sent('ses_a', fullFrame(), true);
    await receive(h.hook, itemDone);
    await receive(h.hook, completed(undefined, [outputItem, outputItem, outputItem]));
    expect(next()).toHaveLength(4);

    h.turns.sent('ses_a', fullFrame(), true);
    await receive(h.hook, itemDone);
    await receive(h.hook, itemDone);
    await receive(h.hook, completed(undefined, []));
    expect(next()).toHaveLength(3);
  });

  test('a title or generate call on the session leaves the turn in flight alone', async () => {
    const h = harness();
    h.turns.sent('ses_a', fullFrame(), true);
    for (const kind of ['title', 'generate'] as const) {
      await receive(h.hook, itemDone, { kind });
      await receive(h.hook, completed(undefined, [outputItem], `resp_${kind}`), { kind });
      await receive(h.hook, errorFrame(), { kind });
    }
    await flush();

    expect(h.turns.rewrote('ses_a')).toBe(true);
    expect(h.turns.backedOff).toBe(false);
    expect(h.observed).toHaveLength(4);
    await receive(h.hook, completed());
    const next = h.turns.sent(
      'ses_a',
      { ...fullFrame(), input: [], previous_response_id: 'resp_1' },
      true
    );
    expect(next).toHaveLength(2);
  });

  test('an incomplete response is reported too', async () => {
    const h = harness();
    const incomplete = completed();
    incomplete.type = 'response.incomplete';
    incomplete.response.status = 'incomplete';
    await receive(h.hook, incomplete);
    await flush();

    expect(h.observed[0].info).toMatchObject({ ok: true, stopReason: 'incomplete' });
  });

  test('a session with no recorded send is still observed', async () => {
    const h = harness();
    await receive(h.hook, completed());
    await flush();

    expect(h.observed).toHaveLength(1);
    expect(h.learned).toHaveLength(1);
  });

  test('ignores every other event', async () => {
    const h = harness();
    await receive(h.hook, { delta: 'hi', type: 'response.output_text.delta' });
    await receive(h.hook, { response: { id: 'resp_1' }, type: 'response.created' });
    await receive(h.hook, 'not json');
    await flush();

    expect(h.observed).toEqual([]);
    expect(h.learned).toEqual([]);
  });

  test('parses only frames that can be a handled event', async () => {
    const h = harness();
    const deltas = [
      { delta: 'hi', type: 'response.output_text.delta' },
      { delta: 'an "error" in "response.completed" text', type: 'response.output_text.delta' },
      { response: { id: 'resp_1' }, type: 'response.created' },
    ];
    const frames = deltas.map((frame) => JSON.stringify(frame));
    const parse = spyOn(JSON, 'parse');
    let parsed: unknown[] = [];
    try {
      for (const frame of frames) await receive(h.hook, frame);
      parsed = parse.mock.calls.map(([text]) => text);
    } finally {
      parse.mockRestore();
    }

    expect(parsed).toEqual([]);
  });

  test('does nothing with openaiCompatible off', async () => {
    const h = harness({ openaiCompatible: false });
    await receive(h.hook, completed());
    await flush();

    expect(h.observed).toEqual([]);
    expect(h.learned).toEqual([]);
  });
});

describe('createWsReceiveHook on a failed turn', () => {
  let warn: ReturnType<typeof spyOn>;

  beforeEach(() => {
    warn = spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
  });

  test('a breakpoint rejection of a rewritten turn backs off once', async () => {
    const h = harness();
    h.turns.sent('ses_a', fullFrame(), true);
    await receive(h.hook, errorFrame());
    await flush();

    expect(h.observed).toHaveLength(1);
    expect(h.observed[0].info).toMatchObject({ isPing: false, ok: false, usage: undefined });
    expect(h.turns.backedOff).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toStartWith('[opencode-cache-manager]');
    expect(h.learned).toEqual([]);
  });

  test('a response.failed rejection backs off too', async () => {
    const h = harness();
    h.turns.sent('ses_a', fullFrame(), true);
    await receive(h.hook, {
      response: { error: { code: null, message: REJECTION }, id: 'resp_1', status: 'failed' },
      type: 'response.failed',
    });
    await flush();

    expect(h.observed[0].info.ok).toBe(false);
    expect(h.turns.backedOff).toBe(true);
  });

  test('the same rejection of a turn the plugin did not rewrite does not back off', async () => {
    const h = harness();
    h.turns.sent('ses_a', fullFrame(), false);
    await receive(h.hook, errorFrame());
    await flush();

    expect(h.observed[0].info.ok).toBe(false);
    expect(h.turns.backedOff).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  test('another error on a rewritten turn does not back off', async () => {
    const h = harness();
    h.turns.sent('ses_a', fullFrame(), true);
    await receive(h.hook, errorFrame('Rate limit reached'));
    await flush();

    expect(h.observed[0].info.ok).toBe(false);
    expect(h.turns.backedOff).toBe(false);
  });

  test('a failed turn does not extend the record', async () => {
    const h = harness();
    h.turns.sent('ses_a', fullFrame(), true);
    await receive(h.hook, errorFrame('Rate limit reached'));

    expect(h.turns.rewrote('ses_a')).toBe(false);
  });
});

describe('createWsReceiveHook debug trace', () => {
  const trace = useDebugTrace();

  test('logs ws.receive for the terminal and error events only', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const h = harness();
      await receive(h.hook, itemDone);
      await receive(h.hook, completed());
      h.turns.sent('ses_a', fullFrame(), true);
      await receive(h.hook, errorFrame());
      await flush();

      const logged = trace.events().filter((e) => e.ev === 'ws.receive');
      expect(logged).toEqual([
        expect.objectContaining({
          backOff: false,
          event: 'response.completed',
          responseID: 'resp_1',
          sessionID: 'ses_a',
        }),
        expect.objectContaining({ backOff: true, event: 'error', sessionID: 'ses_a' }),
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});
