import { describe, expect, spyOn, test } from 'bun:test';

import { parseCacheProfiles } from '../../src/config/model-patterns.ts';
import type { PluginOptions } from '../../src/config/settings.ts';
import { createWsSendHook } from '../../src/middleware/ws-send.ts';
import type { CacheProfileId, CacheTtlMode, ModelRef } from '../../src/models/cache.ts';
import type { PrimaryMessages, SkipReason } from '../../src/models/keepalive.ts';
import type { WsSendEvent } from '../../src/models/socket.ts';
import type { KeepaliveEngine, RequestInfo } from '../../src/services/keepalive-engine.ts';
import { openaiProfile } from '../../src/services/profiles/openai.ts';
import { SettingsStore } from '../../src/services/settings-store.ts';
import { SocketTurns } from '../../src/services/socket-turns.ts';
import { useDebugTrace } from '../helpers/debug-log.ts';
import { memoryKv } from '../helpers/memory-kv.ts';

type Rec = Record<string, unknown>;

const BREAKPOINT = { mode: 'explicit', ttl: '12h' };

const developer = (): Rec => ({
  content: [{ text: 'You are a helpful assistant.', type: 'input_text' }],
  role: 'developer',
  type: 'message',
});
const user = (text: string): Rec => ({
  content: [{ text, type: 'input_text' }],
  role: 'user',
  type: 'message',
});
const fullFrame = (model = 'gpt-5.6'): Rec => ({
  input: [developer(), user('Hello there')],
  model,
  type: 'response.create',
});
const continuation = (previous: string): Rec => ({
  input: [user('And then?')],
  model: 'gpt-5.6',
  previous_response_id: previous,
  type: 'response.create',
});

function harness(
  config: {
    mode?: CacheTtlMode;
    options?: Partial<PluginOptions>;
    learned?: Map<string, CacheProfileId>;
  } = {}
) {
  const options: PluginOptions = {
    cacheProfiles: [],
    modelsDevPrices: false,
    respectOpenCodeTtl: false,
    openaiCompatible: true,
    ...config.options,
  };
  const learned = config.learned ?? new Map<string, CacheProfileId>();
  const profiles = { get: (ref: ModelRef) => learned.get(`${ref.providerID}/${ref.id}`) };
  const store = new SettingsStore(memoryKv().kv, { mode: config.mode ?? 'hybrid' });
  const turns = new SocketTurns();
  const primaryMessages = new Map<string, PrimaryMessages>();
  const sent: { sessionID: string; info: RequestInfo }[] = [];
  const fake = { skipReason: null as SkipReason | null, failRequestSent: false };
  const engine = {
    requestSent: (sessionID: string, info: RequestInfo) => {
      sent.push({ sessionID, info });
      if (fake.failRequestSent) throw new Error('engine down');
    },
    snapshot: () => ({ skipReason: fake.skipReason }),
  } as unknown as KeepaliveEngine;
  const hook = createWsSendHook({ engine, options, primaryMessages, profiles, store, turns });
  return { fake, hook, primaryMessages, sent, store, turns };
}

function event(frame: unknown, overrides: Partial<WsSendEvent> = {}): WsSendEvent {
  return {
    frame: typeof frame === 'string' ? frame : JSON.stringify(frame),
    kind: 'primary',
    model: { id: 'gpt-5.6', providerID: 'openai' },
    sessionID: 'ses_a',
    ...overrides,
  };
}

/** An event whose `frame` records every write. */
function watched(frame: unknown, overrides: Partial<WsSendEvent> = {}) {
  const base = event(frame, overrides);
  const writes: string[] = [];
  let current = base.frame;
  const evt = {
    ...base,
    get frame() {
      return current;
    },
    set frame(value: string) {
      writes.push(value);
      current = value;
    },
  };
  return { evt, writes };
}

const parts = (item: unknown): Rec[] => (item as Rec).content as Rec[];
const sentItems = (evt: WsSendEvent): Rec[] => (JSON.parse(evt.frame) as Rec).input as Rec[];

describe('createWsSendHook on a managed GPT-5.6 turn', () => {
  test('hybrid puts the breakpoint on the developer text and records the turn', async () => {
    const h = harness();
    const evt = event(fullFrame());

    await h.hook(evt);

    const [first, second] = sentItems(evt);
    expect(parts(first)[0].prompt_cache_breakpoint).toEqual(BREAKPOINT);
    expect(parts(second)[0].prompt_cache_breakpoint).toBeUndefined();
    expect(h.sent).toEqual([
      {
        info: {
          isPing: false,
          kind: 'primary',
          model: { id: 'gpt-5.6', providerID: 'openai' },
          requestedTtl: '30m',
          split: true,
        },
        sessionID: 'ses_a',
      },
    ]);
    expect(h.primaryMessages.get('ses_a')?.messages).toEqual(sentItems(evt));
    expect(h.turns.rewrote('ses_a')).toBe(true);
  });

  test("the handshake's mode overrides the setting", async () => {
    const h = harness();
    h.turns.handshake('ses_a', '1h');
    const evt = event(fullFrame());

    await h.hook(evt);

    const [first, second] = sentItems(evt);
    expect(parts(first)[0].prompt_cache_breakpoint).toBeUndefined();
    expect(parts(second)[0].prompt_cache_breakpoint).toEqual(BREAKPOINT);
    expect(h.sent[0].info).toMatchObject({ requestedTtl: '12h', split: false });
  });

  test("the handshake's mode applies to one frame only", async () => {
    const h = harness();
    h.turns.handshake('ses_a', '1h');
    await h.hook(event(fullFrame()));
    await h.hook(event(fullFrame()));

    expect(h.sent.map((s) => s.info.requestedTtl)).toEqual(['12h', '30m']);
    expect(h.sent[1].info.split).toBe(true);
  });

  test('the session setting applies when there is no handshake mode', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '5m' });
    const { evt, writes } = watched(fullFrame());

    await h.hook(evt);

    expect(writes).toEqual([]);
    expect(h.sent[0].info).toMatchObject({ requestedTtl: '30m', split: false });
  });

  test('a body model matching GPT-5.6 is managed under an alias ID', async () => {
    const h = harness();
    const evt = event(fullFrame('gpt-5.6'), { model: { id: 'my-alias', providerID: 'openai' } });

    await h.hook(evt);

    expect(parts(sentItems(evt)[0])[0].prompt_cache_breakpoint).toEqual(BREAKPOINT);
  });

  test('a continuation of the recorded response extends primaryMessages', async () => {
    const h = harness({ mode: '1h' });
    await h.hook(event(fullFrame()));
    h.turns.itemDone('ses_a');
    h.turns.completed('ses_a', 'resp_1');

    await h.hook(
      event({
        input: [user('And then?')],
        model: 'gpt-5.6',
        previous_response_id: 'resp_1',
        type: 'response.create',
      })
    );

    const stored = h.primaryMessages.get('ses_a')?.messages as (Rec | undefined)[];
    expect(stored).toHaveLength(4);
    expect(stored[2]).toBeUndefined();
    expect(parts(stored[1])[0].prompt_cache_breakpoint).toBeUndefined();
    expect(parts(stored[3])[0].prompt_cache_breakpoint).toEqual(BREAKPOINT);
  });

  test('a child session is reported but leaves no messages and no record', async () => {
    const h = harness();
    h.fake.skipReason = 'child';

    await h.hook(event(fullFrame()));
    h.turns.completed('ses_a', 'resp_1');

    expect(h.primaryMessages.has('ses_a')).toBe(false);
    expect(h.sent).toHaveLength(1);
    expect(h.turns.rewrote('ses_a')).toBe(false);
    expect(h.turns.sent('ses_a', continuation('resp_1'), true)).toBeUndefined();
  });

  test('a child session keeps the flag a back-off needs', async () => {
    const h = harness();
    h.fake.skipReason = 'child';

    await h.hook(event(fullFrame()));

    expect(h.turns.rewrote('ses_a')).toBe(true);
  });

  test('a turn that cannot extend the record drops the stored messages', async () => {
    const h = harness();
    h.primaryMessages.set('ses_a', { keptWarm: false, messages: [user('old')] });

    await h.hook(event(continuation('resp_unknown')));

    expect(h.primaryMessages.has('ses_a')).toBe(false);
  });

  test('a hybrid continuation is reported as hybrid', async () => {
    const h = harness();
    await h.hook(event(fullFrame()));
    h.turns.completed('ses_a', 'resp_1');
    const { evt, writes } = watched(continuation('resp_1'));

    await h.hook(evt);

    expect(writes).toEqual([]);
    expect(h.sent[1].info).toMatchObject({ requestedTtl: '30m', split: true });
  });

  test('a backed-off hybrid continuation is reported as 5m', async () => {
    const h = harness();
    await h.hook(event(fullFrame()));
    h.turns.completed('ses_a', 'resp_1');
    h.turns.backOff();

    await h.hook(event(continuation('resp_1')));

    expect(h.sent[1].info).toMatchObject({ requestedTtl: '30m', split: false });
  });

  test('a 1h frame the rewrite throws on is reported as 5m', async () => {
    const h = harness({ mode: '1h' });
    const rewrite = spyOn(openaiProfile, 'rewrite').mockImplementation(() => {
      throw new Error('boom');
    });
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await h.hook(event(fullFrame()));
    } finally {
      rewrite.mockRestore();
      warn.mockRestore();
    }

    expect(h.sent[0].info).toMatchObject({ requestedTtl: '30m', split: false });
    expect(h.turns.rewrote('ses_a')).toBe(false);
  });

  test('a 1h frame the rewrite leaves unchanged is reported as 5m', async () => {
    const h = harness({ mode: '1h' });
    const rewrite = spyOn(openaiProfile, 'rewrite').mockImplementation(() => false);
    try {
      await h.hook(event(fullFrame()));
    } finally {
      rewrite.mockRestore();
    }

    expect(h.sent[0].info).toMatchObject({ requestedTtl: '30m', split: false });
  });

  test('a compaction turn drops the stored messages', async () => {
    const h = harness();
    h.primaryMessages.set('ses_a', { keptWarm: false, messages: [user('old')] });

    await h.hook(event(fullFrame(), { kind: 'compaction' }));

    expect(h.primaryMessages.has('ses_a')).toBe(false);
    expect(h.sent[0].info.kind).toBe('compaction');
  });

  test('after a back-off the frame goes out unchanged and bookkeeping still runs', async () => {
    const h = harness();
    h.turns.backOff();
    const { evt, writes } = watched(fullFrame());

    await h.hook(evt);

    expect(writes).toEqual([]);
    expect(h.sent[0].info).toMatchObject({ requestedTtl: '30m', split: false });
    expect(h.primaryMessages.get('ses_a')?.messages).toEqual(fullFrame().input as unknown[]);
    expect(h.turns.rewrote('ses_a')).toBe(false);
  });

  test('a failing engine does not throw into the host', async () => {
    const h = harness();
    h.fake.failRequestSent = true;
    const evt = event(fullFrame());

    await h.hook(evt);

    expect(parts(sentItems(evt)[0])[0].prompt_cache_breakpoint).toEqual(BREAKPOINT);
  });
});

describe('createWsSendHook leaves the frame alone', () => {
  test('on an older GPT model, and records it as observed', async () => {
    const h = harness();
    const { evt, writes } = watched(fullFrame('gpt-5.4'), {
      model: { id: 'gpt-5.4', providerID: 'openai' },
    });

    await h.hook(evt);

    expect(writes).toEqual([]);
    expect(h.sent[0].info).toMatchObject({ kind: 'primary', requestedTtl: null, split: false });
    expect(h.turns.rewrote('ses_a')).toBe(false);
  });

  test('with openaiCompatible off: no rewrite and no bookkeeping', async () => {
    const h = harness({ options: { openaiCompatible: false } });
    h.turns.handshake('ses_a', '1h');
    const { evt, writes } = watched(fullFrame());

    await h.hook(evt);

    expect(writes).toEqual([]);
    expect(h.sent).toEqual([]);
    expect(h.primaryMessages.size).toBe(0);
  });

  test('on a frame that is not JSON', async () => {
    const h = harness();
    const { evt, writes } = watched('not json {');

    await h.hook(evt);

    expect(writes).toEqual([]);
    expect(evt.frame).toBe('not json {');
    expect(h.sent).toEqual([]);
  });

  test('on a frame that is not response.create', async () => {
    const h = harness();
    h.turns.handshake('ses_a', '1h');
    const { evt, writes } = watched({ type: 'session.update' });

    await h.hook(evt);

    expect(writes).toEqual([]);
    expect(h.sent).toEqual([]);
    expect(h.turns.takeHandshakeMode('ses_a')).toBe('1h');
  });

  test('on a title call, which is observed but never rewritten or recorded', async () => {
    const h = harness();
    const { evt, writes } = watched(fullFrame(), { kind: 'title' });

    await h.hook(evt);

    expect(writes).toEqual([]);
    expect(h.sent[0].info.kind).toBe('title');
    expect(h.primaryMessages.size).toBe(0);
    expect(h.turns.rewrote('ses_a')).toBe(false);
  });

  test('on a 5m turn, which needs no breakpoint', async () => {
    const h = harness({ mode: '5m' });
    const { evt, writes } = watched(fullFrame());

    await h.hook(evt);

    expect(writes).toEqual([]);
  });
});

describe('createWsSendHook debug trace', () => {
  const trace = useDebugTrace();

  test('logs ws.send with the mode, profile and whether it rewrote', async () => {
    const h = harness();
    await h.hook(event(fullFrame()));

    expect(trace.events().filter((e) => e.ev === 'ws.send')).toEqual([
      expect.objectContaining({
        continuation: false,
        kind: 'primary',
        mode: 'hybrid',
        model: 'gpt-5.6',
        profile: 'openai',
        provider: 'openai',
        rewritten: true,
        sessionID: 'ses_a',
      }),
    ]);
  });
});

describe('createWsSendHook on a kept-warm model', () => {
  test('a turn of a keepWarm model is observed only', async () => {
    const h = harness({
      options: { cacheProfiles: parseCacheProfiles({ kimi: { keepWarm: '30m' } }) },
    });
    const model = { id: 'kimi-k3', providerID: 'openai' };
    const { evt, writes } = watched(fullFrame('kimi-k3'), { model });

    await h.hook(evt);

    expect(writes).toEqual([]);
    expect(h.sent).toEqual([
      {
        info: { isPing: false, kind: 'primary', model, requestedTtl: null, split: false },
        sessionID: 'ses_a',
      },
    ]);
    expect(h.primaryMessages.size).toBe(0);
  });
});
