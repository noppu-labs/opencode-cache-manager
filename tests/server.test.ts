import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EXTENDED_CACHE_BETA, SENTINEL_HEADER } from '../src/constants/anthropic.ts';
import { PING_PROMPT } from '../src/constants/keepalive.ts';
import type { SavingsReadout } from '../src/models/savings.ts';
import { CacheTtlRpc } from '../src/rpc.ts';
import plugin from '../src/server.ts';
import { SettingsStore } from '../src/services/settings-store.ts';
import { configureDebugLog, dbg, dbgEnabled } from '../src/utils/debug-log.ts';
import {
  collectCacheControls,
  makeRequest,
  openaiSse,
  openaiUsage,
  parsedBodyOf,
  responsesSse,
  sampleBody,
} from './helpers/fixtures.ts';

// ---------------------------------------------------------------------------
// Plugin.setup(ctx) integration
// ---------------------------------------------------------------------------

interface MockCtx {
  ctx: any;
  store: Map<string, unknown>;
  synthetic: { sessionID: string; text: string; resume?: boolean | null }[];
  command: () => any;
  hook: () => any;
  responseHook: () => any;
  wsHandshakeHook: () => any;
  wsSendHook: () => any;
  wsReceiveHook: () => any;
  rpc: () => any;
  emits: { name: string; data: unknown }[];
  generate: ReturnType<typeof mock>;
  sessionGet: ReturnType<typeof mock>;
  listModels: ReturnType<typeof mock>;
  cleanup?: () => unknown;
}

interface HostSeed {
  /** Plugin storage contents; pass another host's store to simulate a restart. */
  store?: Map<string, unknown>;
  /** What `ctx.model.list()` returns as `data`. */
  models?: unknown[];
  /** The directory this plugin instance is loaded for. */
  directory?: string;
  /** Hook names this host rejects, like a host older than those hooks. */
  missingHooks?: string[];
}

function createMockCtx(options: Record<string, unknown> = {}, seed: HostSeed = {}): MockCtx {
  const store = seed.store ?? new Map<string, unknown>();
  const synthetic: MockCtx['synthetic'] = [];
  let commandDef: any;
  let httpHook: any;
  let httpResponseHook: any;
  let wsHandshakeHook: any;
  let wsSendHook: any;
  let wsReceiveHook: any;
  let rpcHandlers: any;
  const emits: MockCtx['emits'] = [];
  const generate = mock(async (_input: unknown) => ({}));
  const sessionGet = mock(async (input: { sessionID: string }) => ({ id: input.sessionID }));
  const listModels = mock(async (): Promise<{ data: unknown[] }> => ({ data: seed.models ?? [] }));

  const ctx = {
    options,
    location: { directory: seed.directory ?? '/repo' },
    model: { list: listModels },
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => {
        store.set(key, value);
      },
      remove: async (key: string) => {
        store.delete(key);
      },
      scan: async (input: { prefix: string }) => ({
        entries: [...store.entries()]
          .filter(([key]) => key.startsWith(input.prefix))
          .map(([key, value]) => ({ key, value })),
      }),
    },
    session: {
      generate,
      get: sessionGet,
      synthetic: async (input: MockCtx['synthetic'][number]) => {
        synthetic.push(input);
      },
      hook: async (name: string, cb: any) => {
        if (seed.missingHooks?.includes(name) === true) throw new Error(`unknown hook: ${name}`);
        if (name === 'http.request') httpHook = cb;
        if (name === 'http.response') httpResponseHook = cb;
        if (name === 'experimental.ws.handshake') wsHandshakeHook = cb;
        if (name === 'experimental.ws.send') wsSendHook = cb;
        if (name === 'experimental.ws.receive') wsReceiveHook = cb;
        return { dispose: async () => {} };
      },
    },
    command: {
      transform: async (cb: (editor: any) => void) => {
        cb({ add: (def: any) => (commandDef = def) });
        return { dispose: async () => {} };
      },
    },
    rpc: {
      register: async (_definition: any, handlers: any) => {
        rpcHandlers = handlers;
        return {
          events: {
            emit: async (name: string, data: unknown) => {
              emits.push({ name, data });
            },
          },
          dispose: async () => {},
        };
      },
    },
  };

  return {
    ctx,
    store,
    synthetic,
    command: () => commandDef,
    hook: () => httpHook,
    responseHook: () => httpResponseHook,
    wsHandshakeHook: () => wsHandshakeHook,
    wsSendHook: () => wsSendHook,
    wsReceiveHook: () => wsReceiveHook,
    rpc: () => rpcHandlers,
    emits,
    generate,
    sessionGet,
    listModels,
  };
}

async function setup(overrides: Record<string, unknown> = {}, seed: HostSeed = {}) {
  const host = createMockCtx(overrides, seed);
  host.cleanup = await (plugin as any).setup(host.ctx);
  return host;
}

function invocation(text: string) {
  return {
    sessionID: 'ses_test',
    prompt: { text },
    delivery: 'queue' as const,
  };
}

describe('plugin.setup', () => {
  test('registers the cache-manager command, not cache-ttl', async () => {
    const host = await setup();
    expect(host.command().name).toBe('cache-manager');
  });

  test('registers a WebSocket handshake hook that strips x-cache-ttl', async () => {
    const host = await setup();
    const evt = {
      headers: { 'authorization': 'Bearer k', 'x-cache-ttl': '1h' } as Record<string, string>,
      kind: 'primary',
      model: { id: 'gpt-5.6', providerID: 'openai' },
      sessionID: 'ses_test',
      url: 'wss://api.openai.com/v1/responses',
    };

    await host.wsHandshakeHook()(evt);

    expect(evt.headers).toEqual({ authorization: 'Bearer k' });
  });

  test('registers the WebSocket send and receive hooks', async () => {
    const host = await setup();
    expect(host.wsSendHook()).toBeFunction();
    expect(host.wsReceiveHook()).toBeFunction();
  });

  test('a host without the WebSocket hooks still sets up the HTTP hooks and the command', async () => {
    const host = await setup(
      {},
      {
        missingHooks: [
          'experimental.ws.handshake',
          'experimental.ws.send',
          'experimental.ws.receive',
        ],
      }
    );
    expect(host.wsSendHook()).toBeUndefined();
    expect(host.hook()).toBeFunction();
    expect(host.responseHook()).toBeFunction();
    expect(host.command().name).toBe('cache-manager');
  });

  test('defaults to 5m when no stored mode or option is present', async () => {
    const host = await setup();
    await host.command().execute(invocation('status'));
    expect(host.synthetic).toHaveLength(1);
    expect(host.synthetic[0].text).toContain('Session');
    expect(host.synthetic[0].text).toContain('5m');
  });

  test.each([
    ['the legacy stored mode key seeds the global mode', 'hybrid', 'hybrid'],
    ['ignores an invalid stored mode', 'banana', '5m'],
  ])('%s', async (_label, stored, shown) => {
    const host = createMockCtx();
    host.store.set('mode', stored);
    await (plugin as any).setup(host.ctx);
    await host.command().execute(invocation('status'));
    expect(host.synthetic[0].text).toContain(shown);
  });

  test('falls back to ctx.options.defaultMode when storage is empty', async () => {
    const host = await setup({ defaultMode: '1h' });
    await host.command().execute(invocation('status'));
    expect(host.synthetic[0].text).toContain('1h');
  });

  test('reads keepalive options from ctx.options', async () => {
    const host = await setup({
      keepalive: { enabled: false, maxPings: 2, minContextTokens: 20_000 },
    });
    await host.command().execute(invocation('status'));
    const { text } = host.synthetic[0];
    expect(text).toContain('off');
    expect(text).toContain('2');
    expect(text).toContain('20000');
  });
});

/*
 * ---------------------------------------------------------------------------
 * keepalive wiring
 * ---------------------------------------------------------------------------
 */

describe('keepalive wiring', () => {
  const T0 = 1_700_000_000_000;
  const FIVE_MIN = 300_000;
  const FIFTY_MIN = 3_000_000;
  const TEN_HOURS = 36_000_000;
  const open: MockCtx[] = [];

  beforeEach(() => {
    jest.useFakeTimers({ now: T0 });
  });

  afterEach(() => {
    for (const host of open.splice(0)) host.cleanup?.();
    jest.useRealTimers();
  });

  /** Runs a host's cleanup now (a plugin shutdown) instead of after the test. */
  async function shutDown(host: MockCtx) {
    open.splice(open.indexOf(host), 1);
    await host.cleanup?.();
  }

  async function start(options: Record<string, unknown> = {}, seed: HostSeed = {}) {
    const host = await setup(options, seed);
    open.push(host);
    return host;
  }

  /** Lets the response tee, usage parsing and engine promises settle. */
  async function flush() {
    for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve));
  }

  const WRITE_1H = {
    input_tokens: 10,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 60_000,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 60_000 },
  };
  const READ_HIT = {
    input_tokens: 10,
    cache_read_input_tokens: 60_000,
    cache_creation_input_tokens: 0,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
  };

  interface Turn {
    sessionID?: string;
    kind?: string;
    providerID?: string;
    modelID?: string;
    contentType?: string;
    url?: string;
    usage?: Record<string, number | Record<string, number>>;
    status?: number;
    body?: Record<string, unknown>;
    responseText?: string;
    /** Another plugin's later hook puts a new request object in place of this plugin's. */
    replaced?: boolean;
  }

  /** Runs the request hook, then the response hook, the way the host does for one model call. */
  async function roundTrip(host: MockCtx, turn: Turn = {}) {
    const sessionID = turn.sessionID ?? 'ses_a';
    const kind = turn.kind ?? 'primary';
    const model = {
      providerID: turn.providerID ?? 'anthropic',
      id: turn.modelID ?? 'claude-sonnet-5-5',
    };
    const request = new Request(turn.url ?? 'https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(turn.body ?? sampleBody()),
    });
    const requestEvt = { sessionID, kind, model, request };
    await host.hook()(requestEvt);
    if (turn.replaced === true) requestEvt.request = new Request(requestEvt.request);
    const original = turn.responseText ?? JSON.stringify({ usage: turn.usage ?? WRITE_1H });
    const responseEvt = {
      sessionID,
      kind,
      model,
      request: requestEvt.request,
      response: new Response(original, {
        status: turn.status ?? 200,
        headers: { 'content-type': turn.contentType ?? 'application/json' },
      }),
    } as { response: Response } & Record<string, unknown>;
    await host.responseHook()(responseEvt);
    return { requestEvt, responseEvt, original };
  }

  const snapshots = (host: MockCtx, sessionID = 'ses_a') =>
    host.emits
      .filter((e) => e.name === 'keepalive.updated' && (e.data as any).sessionID === sessionID)
      .map((e) => e.data as any);
  const lastSnapshot = (host: MockCtx, sessionID = 'ses_a') => snapshots(host, sessionID).at(-1);

  /** A generate stand-in that performs the ping's own request/response round trip. */
  function pingingGenerate(host: MockCtx, gates: Record<string, Promise<void>> = {}) {
    host.generate.mockImplementation(async (input: any) => {
      await gates[input.sessionID];
      await roundTrip(host, { sessionID: input.sessionID, kind: 'generate', usage: READ_HIT });
      return {};
    });
  }

  test('an Anthropic response with cache activity publishes a detected 1h snapshot', async () => {
    const host = await start();
    await roundTrip(host);
    await flush();

    const snapshot = lastSnapshot(host);
    expect(snapshot).toMatchObject({
      sessionID: 'ses_a',
      ttl: '1h',
      ttlSource: 'detected',
      contextTokens: 60_010,
      minContextTokens: 50_000,
      skipReason: null,
    });
    expect(snapshot.nextPingAt).toBe(T0 + FIFTY_MIN);
    expect(snapshot.expiresAt).toBe(T0 + 3_600_000);
  });

  test('when the timer fires, generate is called with the ping prompt', async () => {
    const host = await start();
    pingingGenerate(host);
    await roundTrip(host);
    await flush();

    jest.advanceTimersByTime(FIFTY_MIN);
    await flush();

    expect(host.generate).toHaveBeenCalledTimes(1);
    expect(host.generate.mock.calls[0][0]).toEqual({ sessionID: 'ses_a', prompt: PING_PROMPT });
  });

  test('a ping is recorded as a hit only after its response is observed', async () => {
    const host = await start();
    pingingGenerate(host);
    await roundTrip(host);
    await flush();

    jest.advanceTimersByTime(FIFTY_MIN);
    await flush();

    expect(lastSnapshot(host)).toMatchObject({ lastPing: 'hit', pingsUsed: 1, skipReason: null });
  });

  test('a ping whose request never reaches an Anthropic hook counts as failed', async () => {
    const host = await start();
    await roundTrip(host);
    await flush();

    jest.advanceTimersByTime(FIFTY_MIN);
    await flush();

    expect(host.generate).toHaveBeenCalledTimes(1);
    expect(lastSnapshot(host)).toMatchObject({ lastPing: 'failed', pingsUsed: 1 });
  });

  test('a throwing generate counts as a failed ping', async () => {
    const host = await start();
    host.generate.mockImplementation(async () => {
      throw new Error('boom');
    });
    await roundTrip(host);
    await flush();

    jest.advanceTimersByTime(FIFTY_MIN);
    await flush();

    expect(lastSnapshot(host)).toMatchObject({ lastPing: 'failed' });
  });

  test('ping flag is per session', async () => {
    const host = await start();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    pingingGenerate(host, { ses_a: gate });

    await roundTrip(host, { sessionID: 'ses_a' });
    await roundTrip(host, { sessionID: 'ses_b' });
    await flush();

    jest.advanceTimersByTime(FIFTY_MIN);
    await flush();
    expect(lastSnapshot(host, 'ses_b')).toMatchObject({ pingsUsed: 1, lastPing: 'hit' });
    expect(lastSnapshot(host, 'ses_a')).toMatchObject({ pingsUsed: 1, nextPingAt: null });

    // `ses_b` has no ping pending, so this is another caller's request: it moves the next ping.
    jest.advanceTimersByTime(60_000);
    await roundTrip(host, { sessionID: 'ses_b', kind: 'generate', usage: WRITE_1H });
    await flush();
    expect(lastSnapshot(host, 'ses_b')).toMatchObject({
      lastPing: 'hit',
      nextPingAt: T0 + FIFTY_MIN + 60_000 + FIFTY_MIN,
      pingsUsed: 1,
    });

    release();
    await flush();
    expect(lastSnapshot(host, 'ses_a')).toMatchObject({ lastPing: 'hit' });
  });

  describe('openai-chat', () => {
    const CHAT_URL = 'https://omni.example/v1/chat/completions';
    const WRITE_CHAT = {
      ...openaiUsage.lunaWrite,
      prompt_tokens: 60_000,
      cache_creation_input_tokens: 59_000,
    };
    const READ_CHAT = {
      ...openaiUsage.lunaRead,
      prompt_tokens: 60_100,
      prompt_tokens_details: { cached_tokens: 59_000 },
    };
    const chatMessages = (last: string) => [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
      { role: 'user', content: last },
    ];
    const chatBody = (model: string, last = 'again') => ({
      model,
      tools: [{ type: 'function', function: { name: 'tool_a' } }],
      messages: chatMessages(last),
    });
    const chatTurn = (
      modelID: string,
      turn: Turn & { sse?: Parameters<typeof openaiSse> } = {}
    ): Turn => ({
      providerID: 'omniroute',
      modelID,
      url: CHAT_URL,
      contentType: 'text/event-stream',
      body: chatBody(modelID),
      responseText: openaiSse(...(turn.sse ?? [WRITE_CHAT])),
      ...turn,
    });

    test('a Claude model is injected, pinged with an aligned request and the ping is a hit', async () => {
      const host = await start({ defaultMode: '1h' });
      const pings: Record<string, any>[] = [];
      host.generate.mockImplementation(async (input: any) => {
        const ping = await roundTrip(host, {
          ...chatTurn('claude-opus-5-5', {
            sse: [READ_CHAT, { model: 'claude-opus-5-5', provider: 'Anthropic' }],
          }),
          sessionID: input.sessionID,
          kind: 'generate',
          body: chatBody('claude-opus-5-5', PING_PROMPT),
        });
        pings.push((await parsedBodyOf(ping.requestEvt.request)) as Record<string, any>);
        return {};
      });

      const first = await roundTrip(host, chatTurn('claude-opus-5-5'));
      await flush();
      const primary = (await parsedBodyOf(first.requestEvt.request)) as Record<string, any>;
      expect(collectCacheControls(primary).length).toBeGreaterThan(0);
      expect(first.requestEvt.request.headers.get('anthropic-beta')).toBe(EXTENDED_CACHE_BETA);
      expect(lastSnapshot(host)).toMatchObject({
        ttl: '1h',
        ttlSource: 'requested',
        contextTokens: 60_000,
        skipReason: null,
        nextPingAt: T0 + FIFTY_MIN,
      });

      jest.advanceTimersByTime(FIFTY_MIN);
      await flush();

      expect(host.generate).toHaveBeenCalledTimes(1);
      expect(pings[0]?.messages.slice(0, 3)).toEqual(primary.messages.slice(0, 3));
      expect(pings[0]?.messages[3]).toEqual({ role: 'user', content: PING_PROMPT });
      expect(lastSnapshot(host)).toMatchObject({ lastPing: 'hit', pingsUsed: 1 });
    });

    test('a GPT model is pinged on the 12h schedule with an aligned request and the ping is a hit', async () => {
      const host = await start({ defaultMode: '1h' });
      const model = 'gpt-6-luna';
      const drifted = chatBody(model, PING_PROMPT);
      drifted.messages[1] = { role: 'user', content: 'rewritten by another plugin' };
      const pings: Record<string, any>[] = [];
      host.generate.mockImplementation(async (input: any) => {
        const ping = await roundTrip(host, {
          ...chatTurn(model, { sse: [READ_CHAT] }),
          sessionID: input.sessionID,
          kind: 'generate',
          body: drifted,
        });
        pings.push((await parsedBodyOf(ping.requestEvt.request)) as Record<string, any>);
        return {};
      });

      const first = await roundTrip(host, chatTurn(model));
      await flush();
      const primary = (await parsedBodyOf(first.requestEvt.request)) as Record<string, any>;
      expect(primary.prompt_cache_options).toBeUndefined();
      const breakpoints = primary.messages.flatMap((message: any) =>
        Array.isArray(message.content)
          ? message.content.filter((part: any) => part.prompt_cache_breakpoint)
          : []
      );
      expect(breakpoints).toEqual([
        { type: 'text', text: 'again', prompt_cache_breakpoint: { mode: 'explicit', ttl: '12h' } },
      ]);
      expect(first.requestEvt.request.headers.get('anthropic-beta')).toBeNull();
      expect(lastSnapshot(host)).toMatchObject({
        ttl: '12h',
        ttlSource: 'requested',
        contextTokens: 60_000,
        skipReason: null,
        nextPingAt: T0 + TEN_HOURS,
      });

      jest.advanceTimersByTime(TEN_HOURS - 1);
      await flush();
      expect(host.generate).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      await flush();

      expect(host.generate).toHaveBeenCalledTimes(1);
      expect(pings[0]?.messages.slice(0, 3)).toEqual(primary.messages.slice(0, 3));
      expect(pings[0]?.messages[3]).toEqual({ role: 'user', content: PING_PROMPT });
      expect(pings[0]?.prompt_cache_options).toBeUndefined();
      expect(pings[0]).toEqual(chatBody(model, PING_PROMPT));
      expect(lastSnapshot(host)).toMatchObject({ lastPing: 'hit', pingsUsed: 1 });
    });

    /** Answers every ping of a GPT session with a cache read. */
    const pingChat = (host: MockCtx, model: string) => {
      host.generate.mockImplementation(async (input: { prompt: string; sessionID: string }) => {
        await roundTrip(host, {
          ...chatTurn(model, { sse: [READ_CHAT] }),
          sessionID: input.sessionID,
          kind: 'generate',
          body: chatBody(model, input.prompt),
        });
        return {};
      });
    };

    test("a GPT generate whose request another plugin replaced does not undo a ping's expiry", async () => {
      const host = await start();
      const model = 'gpt-6-luna';
      const twentyFiveMin = 1_500_000;
      pingChat(host, model);
      await roundTrip(host, chatTurn(model));
      await flush();
      jest.advanceTimersByTime(twentyFiveMin);
      await flush();
      const before = lastSnapshot(host);
      expect(before).toMatchObject({
        expiresAt: T0 + twentyFiveMin + 1_800_000,
        lastPing: 'hit',
      });

      jest.advanceTimersByTime(120_000);
      await roundTrip(
        host,
        chatTurn(model, { kind: 'generate', replaced: true, sse: [READ_CHAT] })
      );
      await flush();
      expect(lastSnapshot(host)).toEqual(before);
    });

    test.each([
      ['title', 200],
      ['title', 500],
      ['generate', 200],
      ['generate', 500],
    ])(
      'a GPT %s sent with caching off and answered %i leaves the schedule as the last ping set it',
      async (kind, status) => {
        const host = await start();
        const model = 'gpt-6-luna';
        const twentyFiveMin = 1_500_000;
        pingChat(host, model);
        await roundTrip(host, chatTurn(model));
        await flush();
        jest.advanceTimersByTime(twentyFiveMin);
        await flush();
        const before = lastSnapshot(host);
        expect(before).toMatchObject({
          expiresAt: T0 + twentyFiveMin + 1_800_000,
          lastPing: 'hit',
          nextPingAt: T0 + 2 * twentyFiveMin,
          pingsUsed: 1,
        });
        const emitted = snapshots(host).length;

        jest.advanceTimersByTime(FIVE_MIN);
        await roundTrip(host, chatTurn(model, { kind, status, sse: [READ_CHAT] }));
        await flush();

        expect(lastSnapshot(host)).toEqual(before);
        expect(snapshots(host)).toHaveLength(emitted);
        jest.advanceTimersByTime(twentyFiveMin - FIVE_MIN - 1);
        await flush();
        expect(host.generate).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(1);
        await flush();
        expect(host.generate).toHaveBeenCalledTimes(2);
      }
    );

    test('a DeepSeek session is observed but never pings', async () => {
      const host = await start({ defaultMode: '1h' });
      const model = 'deepseek/deepseek-v4.1-flash';
      const turn = chatTurn(model, {
        sse: [
          { ...openaiUsage.deepseekRead, prompt_tokens: 60_000 },
          { model, provider: 'DeepSeek' },
        ],
      });
      const raw = JSON.stringify(turn.body);
      const { requestEvt } = await roundTrip(host, turn);
      await flush();

      expect(await requestEvt.request.text()).toBe(raw);
      expect(lastSnapshot(host)).toMatchObject({
        skipReason: 'implicit',
        nextPingAt: null,
        lastCache: { read: 10_112, total: 60_000 },
      });
      jest.advanceTimersByTime(FIFTY_MIN);
      await flush();
      expect(host.generate).not.toHaveBeenCalled();
    });

    test('an alias is unmanaged on turn 1 and injected on turn 2 once learned', async () => {
      const host = await start({ defaultMode: '1h' });
      const alias = 'auto/opus-5';
      const learnedResponse: Parameters<typeof openaiSse> = [
        WRITE_CHAT,
        { model: 'claude-opus-5-5', provider: 'Anthropic' },
      ];

      const first = await roundTrip(host, chatTurn(alias, { sse: learnedResponse }));
      await flush();
      expect(collectCacheControls(await parsedBodyOf(first.requestEvt.request))).toHaveLength(0);
      expect(lastSnapshot(host)).toMatchObject({ skipReason: 'implicit' });
      expect(host.store.get('learned-models')).toEqual({ 'omniroute/auto/opus-5': 'anthropic' });

      const second = await roundTrip(host, chatTurn(alias, { sse: learnedResponse }));
      await flush();
      expect(
        collectCacheControls(await parsedBodyOf(second.requestEvt.request)).length
      ).toBeGreaterThan(0);
      expect(lastSnapshot(host)).toMatchObject({ ttl: '1h', skipReason: null });
    });

    test('a learned profile survives a restart', async () => {
      const before = await start({ defaultMode: '1h' });
      const learned: Parameters<typeof openaiSse> = [
        WRITE_CHAT,
        { model: 'claude-opus-5-5', provider: 'Anthropic' },
      ];
      await roundTrip(before, chatTurn('auto/opus-5', { sse: learned }));
      await flush();

      const after = createMockCtx({ defaultMode: '1h' });
      for (const [key, value] of before.store) after.store.set(key, value);
      after.cleanup = await (plugin as any).setup(after.ctx);
      open.push(after);

      const { requestEvt } = await roundTrip(after, chatTurn('auto/opus-5'));
      expect(collectCacheControls(await parsedBodyOf(requestEvt.request)).length).toBeGreaterThan(
        0
      );
    });

    test('openaiCompatible: false leaves chat completions alone', async () => {
      const host = await start({ openaiCompatible: false });
      const turn = chatTurn('claude-opus-5-5');
      const raw = JSON.stringify(turn.body);
      const { requestEvt } = await roundTrip(host, turn);
      await flush();
      expect(await requestEvt.request.text()).toBe(raw);
      expect(snapshots(host)).toHaveLength(0);
      expect(host.store.has('learned-models')).toBe(false);
    });
  });

  test('an Anthropic-shaped URL on an unknown provider is still observed', async () => {
    const host = await start();
    await roundTrip(host, {
      providerID: 'some-proxy',
      url: 'https://proxy.example/anthropic/v1/messages',
    });
    await flush();
    expect(lastSnapshot(host)).toMatchObject({ ttl: '1h' });
  });

  describe('anthropic-messages under a non-Anthropic provider ID', () => {
    const PROXY_URL = 'https://proxy.example/v1/messages';
    const messagesSse = (model: string, usage: unknown) =>
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model, usage } })}\n\n` +
      `event: message_stop\ndata: {"type":"message_stop"}\n\n`;
    const proxyTurn = (
      modelID: string,
      usage: unknown,
      resolvedModel = modelID,
      turn: Turn = {}
    ): Turn => ({
      providerID: 'some-proxy',
      modelID,
      url: PROXY_URL,
      contentType: 'text/event-stream',
      body: { ...sampleBody(), model: modelID },
      responseText: messagesSse(resolvedModel, usage),
      ...turn,
    });
    /** Routes every ping for `alias` through the hooks with a diverging first message; returns that message and the sent bodies. */
    const capturePings = (host: MockCtx, alias: string) => {
      const diverging = { role: 'user', content: [{ type: 'text', text: 'rewritten 0' }] };
      const pings: Record<string, any>[] = [];
      host.generate.mockImplementation(async (input: any) => {
        const body = {
          ...sampleBody(),
          model: alias,
          messages: [diverging, { role: 'user', content: [{ type: 'text', text: PING_PROMPT }] }],
        } as Record<string, any>;
        const ping = await roundTrip(
          host,
          proxyTurn(alias, READ_HIT, 'claude-haiku-5-5', {
            sessionID: input.sessionID,
            kind: 'generate',
            body,
          })
        );
        pings.push((await parsedBodyOf(ping.requestEvt.request)) as Record<string, any>);
        return {};
      });
      return { diverging, pings };
    };

    test('a DeepSeek session is observed but never pings', async () => {
      const host = await start({ keepalive: { minContextTokens: 0 } });
      const turn = proxyTurn('deepseek/deepseek-v4.1-flash', READ_HIT);
      const raw = JSON.stringify(turn.body);
      const { requestEvt } = await roundTrip(host, turn);
      await flush();

      expect(await requestEvt.request.text()).toBe(raw);
      expect(lastSnapshot(host)).toMatchObject({
        skipReason: 'implicit',
        nextPingAt: null,
        lastCache: { read: 60_000, total: 60_010 },
      });
      jest.advanceTimersByTime(FIVE_MIN);
      await flush();
      jest.advanceTimersByTime(FIFTY_MIN);
      await flush();
      expect(host.generate).not.toHaveBeenCalled();
    });

    test('an alias is untouched on turn 1, then rewritten and kept warm once its response names Claude', async () => {
      const host = await start({ defaultMode: '1h', keepalive: { minContextTokens: 0 } });
      const alias = 'auto/fast';
      const { diverging, pings } = capturePings(host, alias);

      const turn = proxyTurn(alias, WRITE_1H, 'claude-haiku-5-5');
      const raw = JSON.stringify(turn.body);
      const first = await roundTrip(host, turn);
      await flush();
      expect(await first.requestEvt.request.text()).toBe(raw);
      expect(lastSnapshot(host)).toMatchObject({ skipReason: 'implicit', nextPingAt: null });
      expect(host.store.get('learned-models')).toEqual({ 'some-proxy/auto/fast': 'anthropic' });

      const second = await roundTrip(host, proxyTurn(alias, WRITE_1H, 'claude-haiku-5-5'));
      await flush();
      const primary = (await parsedBodyOf(second.requestEvt.request)) as Record<string, any>;
      const controls = collectCacheControls(primary);
      expect(controls.length).toBeGreaterThan(0);
      expect(controls.every((control) => control.ttl === '1h')).toBe(true);
      expect(second.requestEvt.request.headers.get('anthropic-beta')).toBe(EXTENDED_CACHE_BETA);
      expect(lastSnapshot(host)).toMatchObject({
        ttl: '1h',
        ttlSource: 'detected',
        skipReason: null,
        nextPingAt: T0 + FIFTY_MIN,
      });

      jest.advanceTimersByTime(FIFTY_MIN);
      await flush();

      expect(host.generate).toHaveBeenCalledTimes(1);
      expect(pings[0]?.messages[0]).toEqual(primary.messages[0]);
      expect(pings[0]?.messages[0]).not.toEqual(diverging);
      expect(JSON.stringify(pings[0]?.messages[1])).toContain(PING_PROMPT);
      expect(lastSnapshot(host)).toMatchObject({ lastPing: 'hit', pingsUsed: 1 });
    });

    test('the first ping after a learned alias is aligned even when time passed since the implicit turn', async () => {
      const host = await start({ defaultMode: '1h', keepalive: { minContextTokens: 0 } });
      const alias = 'auto/aged';
      const { diverging, pings } = capturePings(host, alias);

      await roundTrip(host, proxyTurn(alias, WRITE_1H, 'claude-haiku-5-5'));
      await flush();
      expect(lastSnapshot(host)).toMatchObject({ skipReason: 'implicit' });

      // The request below changes lastRequestAt, so the engine's synchronous commit is a real emission.
      jest.advanceTimersByTime(60_000);
      const second = await roundTrip(host, proxyTurn(alias, WRITE_1H, 'claude-haiku-5-5'));
      await flush();
      const primary = (await parsedBodyOf(second.requestEvt.request)) as Record<string, any>;

      jest.advanceTimersByTime(FIFTY_MIN);
      await flush();

      expect(host.generate).toHaveBeenCalledTimes(1);
      expect(pings[0]?.messages[0]).toEqual(primary.messages[0]);
      expect(pings[0]?.messages[0]).not.toEqual(diverging);
    });

    test('a learned alias whose response names a non-Claude model stops pinging and is left alone next turn', async () => {
      const host = await start({ defaultMode: '1h', keepalive: { minContextTokens: 0 } });
      const alias = 'auto/best';
      await roundTrip(host, proxyTurn(alias, WRITE_1H, 'claude-haiku-5-5'));
      await flush();
      expect(host.store.get('learned-models')).toEqual({ 'some-proxy/auto/best': 'anthropic' });

      const stale = await roundTrip(
        host,
        proxyTurn(alias, READ_HIT, 'deepseek/deepseek-v4.1-flash')
      );
      await flush();
      expect(
        collectCacheControls(await parsedBodyOf(stale.requestEvt.request)).length
      ).toBeGreaterThan(0);
      expect(stale.requestEvt.request.headers.get('anthropic-beta')).toBe(EXTENDED_CACHE_BETA);
      expect(host.store.get('learned-models')).toEqual({ 'some-proxy/auto/best': 'implicit' });
      expect(lastSnapshot(host)).toMatchObject({ skipReason: 'implicit', nextPingAt: null });

      jest.advanceTimersByTime(FIFTY_MIN);
      await flush();
      jest.advanceTimersByTime(FIFTY_MIN);
      await flush();
      expect(host.generate).not.toHaveBeenCalled();

      const next = proxyTurn(alias, READ_HIT, 'deepseek/deepseek-v4.1-flash');
      const raw = JSON.stringify(next.body);
      const { requestEvt } = await roundTrip(host, next);
      expect(await requestEvt.request.text()).toBe(raw);
    });

    test('a learned alias answered with an error drops the entry, and the next turn is left alone', async () => {
      const host = await start({ defaultMode: '1h', keepalive: { minContextTokens: 0 } });
      const alias = 'auto/best';
      await roundTrip(host, proxyTurn(alias, WRITE_1H, 'claude-haiku-5-5'));
      await flush();

      const rejected = await roundTrip(
        host,
        proxyTurn(alias, READ_HIT, alias, {
          status: 400,
          contentType: 'application/json',
          responseText: JSON.stringify({
            type: 'error',
            error: { type: 'invalid_request_error', message: 'ttl' },
          }),
        })
      );
      await flush();
      expect(rejected.requestEvt.request.headers.get('anthropic-beta')).toBe(EXTENDED_CACHE_BETA);
      expect(host.store.get('learned-models')).toEqual({});

      const next = proxyTurn(alias, READ_HIT, alias);
      const raw = JSON.stringify(next.body);
      const { requestEvt } = await roundTrip(host, next);
      await flush();
      expect(await requestEvt.request.text()).toBe(raw);
      expect(lastSnapshot(host)).toMatchObject({ skipReason: 'implicit', nextPingAt: null });
    });
  });

  test('a session with a parent is skipped as a child', async () => {
    const host = await start();
    host.sessionGet.mockImplementation(async (input: any) => ({
      id: input.sessionID,
      parentID: 'ses_parent',
    }));
    await roundTrip(host);
    await flush();
    expect(lastSnapshot(host)).toMatchObject({ skipReason: 'child', nextPingAt: null });
  });

  test('a failed parent lookup does not schedule a ping', async () => {
    const host = await start();
    host.sessionGet.mockImplementation(async () => {
      throw new Error('lookup failed');
    });
    await roundTrip(host);
    await flush();
    expect(lastSnapshot(host)).toMatchObject({ skipReason: 'child', nextPingAt: null });
    jest.advanceTimersByTime(FIFTY_MIN);
    await flush();
    expect(host.generate).not.toHaveBeenCalled();
  });

  test('/cache-manager keepalive off disables the session and cancels the timer', async () => {
    const host = await start();
    await roundTrip(host);
    await flush();
    expect(lastSnapshot(host).nextPingAt).toBe(T0 + FIFTY_MIN);

    await host.command().execute({ ...invocation('keepalive off'), sessionID: 'ses_a' });
    await flush();

    expect(lastSnapshot(host)).toMatchObject({ skipReason: 'disabled', nextPingAt: null });
    jest.advanceTimersByTime(FIFTY_MIN);
    await flush();
    expect(host.generate).not.toHaveBeenCalled();
  });

  test('the typed command also publishes settings.updated for the session', async () => {
    const host = await start();
    await host.command().execute({ ...invocation('1h'), sessionID: 'ses_a' });
    await host.command().execute({ ...invocation('reset'), sessionID: 'ses_a' });
    const updates = host.emits.filter((e) => e.name === 'settings.updated');
    expect(updates).toEqual([
      { name: 'settings.updated', data: { sessionID: 'ses_a' } },
      { name: 'settings.updated', data: { sessionID: 'ses_a' } },
    ]);
  });

  test('RPC setSession re-evaluates the schedule', async () => {
    const host = await start();
    await roundTrip(host);
    await flush();

    await host.rpc().setSession({ sessionID: 'ses_a', patch: { keepalive: false } });
    await flush();

    expect(lastSnapshot(host)).toMatchObject({ skipReason: 'disabled', nextPingAt: null });
  });

  test('RPC setGlobal re-evaluates every known session', async () => {
    const host = await start();
    await roundTrip(host, { sessionID: 'ses_a' });
    await roundTrip(host, { sessionID: 'ses_b' });
    await flush();

    await host.rpc().setGlobal({ patch: { keepalive: false } });
    await flush();

    expect(lastSnapshot(host, 'ses_a')).toMatchObject({ skipReason: 'disabled' });
    expect(lastSnapshot(host, 'ses_b')).toMatchObject({ skipReason: 'disabled' });
  });

  test('RPC resetSession re-evaluates the schedule', async () => {
    const host = await start();
    await host.rpc().setSession({ sessionID: 'ses_a', patch: { keepalive: false } });
    await roundTrip(host);
    await flush();
    expect(lastSnapshot(host)).toMatchObject({ skipReason: 'disabled' });

    await host.rpc().resetSession({ sessionID: 'ses_a' });
    await flush();
    expect(lastSnapshot(host)).toMatchObject({ skipReason: null, nextPingAt: T0 + FIFTY_MIN });
  });

  test('the keepalive snapshot schema requires minContextTokens as an integer', () => {
    const schema = CacheTtlRpc.methods.getKeepalive.output as any;
    expect(schema.properties.minContextTokens).toEqual({ type: 'integer', minimum: 0 });
    expect(schema.required).toContain('minContextTokens');
    expect((CacheTtlRpc.events['keepalive.updated'].schema as any).required).toContain(
      'minContextTokens'
    );
  });

  test('the keepalive snapshot schema accepts every TTL source', () => {
    const schema = CacheTtlRpc.methods.getKeepalive.output;
    expect(schema.properties.ttlSource.enum).toEqual(['detected', 'requested', 'estimated', null]);
  });

  test('the keepalive snapshot schema requires showSavings and nullable savings readouts', () => {
    const schema = CacheTtlRpc.methods.getKeepalive.output as any;
    expect(schema.required).toEqual(
      expect.arrayContaining(['showSavings', 'savings', 'modelSavings'])
    );
    expect(schema.properties.modelSavings).toEqual(schema.properties.savings);
    expect(schema.properties.showSavings).toEqual({ type: 'boolean' });
    const [readout, empty] = schema.properties.savings.oneOf;
    expect(empty).toEqual({ type: 'null' });
    expect(readout.additionalProperties).toBe(false);
    const fields = {
      avoidedTokens: true,
      netUsd: true,
      pings: true,
      priced: true,
      rescues: true,
      returnRatio: true,
      stretchUsd: true,
    } satisfies Record<keyof SavingsReadout, true>;
    const keys = Object.keys(fields);
    expect(readout.required).toHaveLength(keys.length);
    expect(readout.required).toEqual(expect.arrayContaining(keys));
    expect(Object.keys(readout.properties)).toHaveLength(keys.length);
    expect(Object.keys(readout.properties)).toEqual(expect.arrayContaining(keys));
  });

  test('RPC getKeepalive returns the current snapshot', async () => {
    const host = await start();
    await roundTrip(host);
    await flush();

    expect(await host.rpc().getKeepalive({ sessionID: 'ses_a' })).toEqual(lastSnapshot(host));
    expect(await host.rpc().getKeepalive({ sessionID: 'ses_unknown' })).toMatchObject({
      sessionID: 'ses_unknown',
      ttl: null,
      nextPingAt: null,
      minContextTokens: 50_000,
      modelSavings: null,
    });
  });

  test('cleanup disposes the engine', async () => {
    const host = await start();
    await roundTrip(host);
    await flush();
    expect(typeof host.cleanup).toBe('function');

    await host.cleanup!();
    jest.advanceTimersByTime(FIFTY_MIN * 2);
    await flush();

    expect(host.generate).not.toHaveBeenCalled();
  });

  test('a failed response does not extend the expiry', async () => {
    const host = await start();
    await roundTrip(host);
    await flush();

    jest.advanceTimersByTime(FIVE_MIN);
    await roundTrip(host, { status: 529, usage: {} });
    await flush();

    expect(lastSnapshot(host).lastRequestAt).toBe(T0);
  });

  test('an uncached response with no usage still resets the pending schedule', async () => {
    const host = await start();
    await roundTrip(host);
    await flush();

    jest.advanceTimersByTime(FIVE_MIN);
    await roundTrip(host, { responseText: '{}' });
    await flush();

    expect(lastSnapshot(host)).toMatchObject({
      lastRequestAt: T0 + FIVE_MIN,
      nextPingAt: T0 + FIVE_MIN + FIFTY_MIN,
    });
  });

  test('the requested TTL is read before the sentinel is stripped', async () => {
    const host = await start();
    const request = new Request('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [SENTINEL_HEADER]: '1h' },
      body: JSON.stringify(sampleBody()),
    });
    const evt = {
      sessionID: 'ses_a',
      kind: 'primary',
      model: { providerID: 'anthropic' },
      request,
    };
    await host.hook()(evt);
    await host.responseHook()({
      ...evt,
      request: evt.request,
      response: Response.json(
        { usage: { input_tokens: 10, cache_read_input_tokens: 60_000 } },
        {
          headers: { 'content-type': 'application/json' },
        }
      ),
    });
    await flush();
    expect(evt.request.headers.has(SENTINEL_HEADER)).toBe(false);
    expect(lastSnapshot(host)).toMatchObject({ ttl: '1h', ttlSource: 'requested' });
  });

  describe('WebSocket turns', () => {
    const MODEL = { id: 'gpt-5.6', providerID: 'openai' };
    const BREAKPOINT = { mode: 'explicit', ttl: '12h' };
    const RESPONSES_URL = 'https://api.openai.com/v1/responses';
    const WRITE = {
      input_tokens: 60_000,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 59_000 },
      output_tokens: 5,
    };
    const READ = {
      input_tokens: 60_020,
      input_tokens_details: { cached_tokens: 59_000, cache_write_tokens: 0 },
      output_tokens: 2,
    };
    const developer = () => ({
      type: 'message',
      role: 'developer',
      content: [{ type: 'input_text', text: 'You are a helpful assistant.' }],
    });
    const user = (text: string) => ({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text }],
    });
    const assistant = () => ({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'hi' }],
    });

    /** One socket model call: handshake, the `response.create` frame, an output item, then `response.completed`. */
    async function socketTurn(host: MockCtx, headers: Record<string, string> = {}) {
      const base = { sessionID: 'ses_a', agent: 'build', kind: 'primary', model: MODEL };
      await host.wsHandshakeHook()({ ...base, url: 'wss://api.openai.com/v1/responses', headers });
      const send = {
        ...base,
        frame: JSON.stringify({
          type: 'response.create',
          model: 'gpt-5.6',
          input: [developer(), user('Hello there')],
        }),
      };
      await host.wsSendHook()(send);
      const frames = [
        { type: 'response.output_item.done', item: assistant() },
        {
          type: 'response.completed',
          response: {
            id: 'resp_1',
            model: 'gpt-5.6',
            status: 'completed',
            output: [assistant()],
            usage: WRITE,
          },
        },
      ];
      for (const frame of frames) {
        await host.wsReceiveHook()({ ...base, frame: JSON.stringify(frame) });
      }
      await flush();
      return JSON.parse(send.frame) as { input: any[] };
    }

    test('a socket turn arms keepalive and its HTTP ping is aligned with the sent items', async () => {
      const host = await start({ defaultMode: 'hybrid' });
      const pings: any[] = [];
      host.generate.mockImplementation(async () => {
        const { requestEvt } = await roundTrip(host, {
          providerID: MODEL.providerID,
          modelID: MODEL.id,
          kind: 'generate',
          url: RESPONSES_URL,
          contentType: 'text/event-stream',
          body: {
            model: 'gpt-5.6',
            stream: true,
            input: [developer(), user('Hello there'), assistant(), user(PING_PROMPT)],
          },
          responseText: responsesSse(READ, { model: 'gpt-5.6' }),
        });
        pings.push(await parsedBodyOf(requestEvt.request));
        return {};
      });

      const sent = await socketTurn(host);
      expect(sent.input[0].content[0].prompt_cache_breakpoint).toEqual(BREAKPOINT);
      const snapshot = await host.rpc().getKeepalive({ sessionID: 'ses_a' });
      expect(snapshot).toMatchObject({
        ttl: '30m',
        contextTokens: 60_000,
        skipReason: null,
        expiresAt: T0 + 1_800_000,
        nextPingAt: T0 + 1_500_000,
      });

      jest.advanceTimersByTime(1_500_000);
      await flush();

      expect(host.generate).toHaveBeenCalledTimes(1);
      expect(pings[0].input).toEqual([
        sent.input[0],
        user('Hello there'),
        assistant(),
        user(PING_PROMPT),
      ]);
      expect(lastSnapshot(host)).toMatchObject({ lastPing: 'hit', pingsUsed: 1 });
    });

    test("the handshake's x-cache-ttl sets the turn's mode", async () => {
      const host = await start({ defaultMode: 'hybrid' });
      const sent = await socketTurn(host, { 'x-cache-ttl': '1h' });
      expect(sent.input[0].content[0].prompt_cache_breakpoint).toBeUndefined();
      expect(sent.input[1].content[0].prompt_cache_breakpoint).toEqual(BREAKPOINT);
      expect(lastSnapshot(host)).toMatchObject({ ttl: '12h', nextPingAt: T0 + TEN_HOURS });
    });
  });

  describe('ping alignment', () => {
    const messagesOf = async (request: Request) =>
      ((await parsedBodyOf(request)) as any).messages as unknown[];

    /** Fires the next ping with a diverging body; true when the ping was aligned to stored messages. */
    async function nextPingAligned(host: MockCtx, advance = FIFTY_MIN) {
      const diverging = sampleBody();
      diverging.messages = [
        { role: 'user', content: [{ type: 'text', text: 'rewritten 0' }] },
        { role: 'user', content: [{ type: 'text', text: PING_PROMPT }] },
      ];
      let sent: unknown[] | undefined;
      host.generate.mockImplementation(async () => {
        const { requestEvt } = await roundTrip(host, {
          kind: 'generate',
          body: diverging,
          usage: READ_HIT,
        });
        sent = await messagesOf(requestEvt.request);
        return {};
      });
      jest.advanceTimersByTime(advance);
      await flush();
      expect(sent).toBeDefined();
      return JSON.stringify(sent![0]) !== JSON.stringify((diverging.messages as unknown[])[0]);
    }

    test('stored messages are dropped once the session is exhausted', async () => {
      const host = await start();
      await host.command().execute({ ...invocation('pings 1'), sessionID: 'ses_a' });
      await roundTrip(host);
      await flush();
      expect(await nextPingAligned(host)).toBe(true);
      expect(lastSnapshot(host)).toMatchObject({ skipReason: 'exhausted' });

      await host.command().execute({ ...invocation('pings 5'), sessionID: 'ses_a' });
      await flush();
      expect(await nextPingAligned(host)).toBe(false);
    });

    test('messages of a child session are not stored', async () => {
      const host = await start();
      host.sessionGet.mockImplementation(async () => {
        throw new Error('lookup failed');
      });
      await roundTrip(host);
      await flush();
      expect(lastSnapshot(host)).toMatchObject({ skipReason: 'child' });
      await roundTrip(host);
      await flush();

      // The failed lookup is retried and now reports a top-level session.
      host.sessionGet.mockImplementation(async (input: any) => ({ id: input.sessionID }));
      await host.rpc().setSession({ sessionID: 'ses_a', patch: { maxPings: 4 } });
      await flush();
      expect(lastSnapshot(host)).toMatchObject({ skipReason: null });
      expect(await nextPingAligned(host)).toBe(false);
    });

    test('cleanup clears the stored messages', async () => {
      const host = await start();
      await roundTrip(host);
      await flush();
      const clear = spyOn(Map.prototype, 'clear');
      try {
        await host.cleanup!();
        expect(clear).toHaveBeenCalled();
      } finally {
        clear.mockRestore();
      }
    });
  });

  test('a primary response stopping for tool_use marks the session busy', async () => {
    const host = await start();
    await roundTrip(host, {
      responseText: JSON.stringify({ stop_reason: 'tool_use', usage: WRITE_1H }),
    });
    await flush();
    expect(lastSnapshot(host)).toMatchObject({ skipReason: 'busy', nextPingAt: null });
    jest.advanceTimersByTime(FIFTY_MIN);
    await flush();
    expect(host.generate).not.toHaveBeenCalled();

    await roundTrip(host, {
      responseText: JSON.stringify({ stop_reason: 'end_turn', usage: WRITE_1H }),
    });
    await flush();
    expect(lastSnapshot(host)).toMatchObject({ skipReason: null });
  });

  test.each(['title', 'generate'] as const)(
    'a %s response does not overwrite the context size or TTL',
    async (kind) => {
      const host = await start();
      await roundTrip(host);
      await flush();
      await roundTrip(host, {
        kind,
        usage: {
          input_tokens: 10,
          cache_creation_input_tokens: 500,
          cache_creation: { ephemeral_5m_input_tokens: 500 },
        },
      });
      await flush();
      expect(lastSnapshot(host)).toMatchObject({ ttl: '1h', contextTokens: 60_010 });
    }
  );

  describe('pings answered locally', () => {
    const ONE_HOUR = 3_600_000;
    const pingBody = () => ({
      ...sampleBody(),
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'earlier' }] },
        { role: 'user', content: [{ type: 'text', text: PING_PROMPT }] },
      ],
    });

    /**
     * A generate stand-in for a host from 2.4.4 on: the HTTP request is built `delay` ms after the ping fired, and a
     * response a request hook set is passed to the response hook instead of a provider's.
     */
    function answeringGenerate(host: MockCtx, delay: number, stripHeaders = false) {
      const answered: Response[] = [];
      host.generate.mockImplementation(async (input: any) => {
        jest.setSystemTime(Date.now() + delay);
        const model = { providerID: 'anthropic', id: 'claude-sonnet-5-5' };
        const request = new Request('https://api.anthropic.com/v1/messages', {
          body: JSON.stringify(pingBody()),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        });
        const requestEvt: Record<string, unknown> = {
          kind: 'generate',
          model,
          request,
          response: undefined,
          sessionID: input.sessionID,
        };
        await host.hook()(requestEvt);
        const response =
          (requestEvt.response as Response | undefined) ?? Response.json({ usage: READ_HIT });
        if (requestEvt.response !== undefined) answered.push(response);
        const seen = stripHeaders
          ? new Response(response.body, { status: response.status })
          : response;
        await host.responseHook()({ ...requestEvt, response: seen });
        return {};
      });
      return answered;
    }

    test('a ping whose request is built within the expiry margin is answered and ends keepalive', async () => {
      const host = await start();
      await roundTrip(host);
      await flush();
      const answered = answeringGenerate(host, ONE_HOUR - FIFTY_MIN - 14_000);

      jest.advanceTimersByTime(FIFTY_MIN);
      await flush();

      expect(host.generate).toHaveBeenCalledTimes(1);
      expect(answered).toHaveLength(1);
      expect(lastSnapshot(host)).toMatchObject({
        lastPing: null,
        nextPingAt: null,
        pingsUsed: 0,
        skipReason: 'too-late',
      });
      jest.advanceTimersByTime(TEN_HOURS);
      await flush();
      expect(host.generate).toHaveBeenCalledTimes(1);
    });

    test('a late ping whose answer another plugin rebuilt without headers still ends keepalive', async () => {
      const host = await start();
      await roundTrip(host);
      await flush();
      const answered = answeringGenerate(host, ONE_HOUR - FIFTY_MIN - 14_000, true);

      jest.advanceTimersByTime(FIFTY_MIN);
      await flush();

      expect(answered).toHaveLength(1);
      expect(lastSnapshot(host)).toMatchObject({
        lastPing: null,
        nextPingAt: null,
        pingsUsed: 0,
        skipReason: 'too-late',
      });
    });

    test('a ping an earlier plugin answers is not judged, and counts as failed once its call settles', async () => {
      const host = await start();
      await roundTrip(host);
      await flush();
      host.generate.mockImplementation(async (input: any) => {
        const request = new Request('https://api.anthropic.com/v1/messages', {
          body: JSON.stringify(pingBody()),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        });
        // The earlier plugin's hook ran first and answered with a canned hit.
        const requestEvt: Record<string, unknown> = {
          kind: 'generate',
          model: { providerID: 'anthropic', id: 'claude-sonnet-5-5' },
          request,
          response: Response.json({ usage: READ_HIT }),
          sessionID: input.sessionID,
        };
        await host.hook()(requestEvt);
        await host.responseHook()({ ...requestEvt });
        return {};
      });

      jest.advanceTimersByTime(FIFTY_MIN);
      await flush();

      expect(host.generate).toHaveBeenCalledTimes(1);
      expect(lastSnapshot(host)).toMatchObject({
        lastPing: 'failed',
        lastRequestAt: T0,
        pingsUsed: 1,
      });
    });

    test('a ping built on time is sent and hits', async () => {
      const host = await start();
      await roundTrip(host);
      await flush();
      const answered = answeringGenerate(host, 1000);

      jest.advanceTimersByTime(FIFTY_MIN);
      await flush();

      expect(answered).toHaveLength(0);
      expect(lastSnapshot(host)).toMatchObject({ lastPing: 'hit', pingsUsed: 1 });
    });
  });

  describe('pings the plugin no longer manages', () => {
    const CHAT_URL = 'https://omni.example/v1/chat/completions';
    const RESPONSES_URL = 'https://api.openai.com/v1/responses';
    const MESSAGES_URL = 'https://omni.example/v1/messages';
    const CONTEXT = 60_000;
    const HALF_MINUTE = 30_000;

    interface Model {
      providerID: string;
      modelID: string;
      url: string;
      /** The model its responses name; its own ID unless given. */
      reports?: string;
    }
    const CLAUDE: Model = {
      modelID: 'claude-opus-5-5',
      providerID: 'omniroute',
      url: CHAT_URL,
    };
    const GPT: Model = { modelID: 'gpt-5.6', providerID: 'openai', url: RESPONSES_URL };
    const SAVANT: Model = { modelID: 'subq-savant-1.5', providerID: 'omniroute', url: CHAT_URL };
    const DEEPSEEK: Model = { modelID: 'deepseek-v4', providerID: 'omniroute', url: CHAT_URL };

    /** A session turn, or a ping, on `model`, answered with `read` tokens from cache and the rest written. */
    function call(model: Model, last: string, read: number): Turn {
      const messages = [
        { role: 'user', content: 'hello' },
        { role: 'user', content: last },
      ];
      const details = { cache_write_tokens: CONTEXT - read, cached_tokens: read };
      const responses = model.url === RESPONSES_URL;
      const names = model.reports ?? model.modelID;
      if (model.url === MESSAGES_URL) {
        const usage = {
          cache_creation_input_tokens: CONTEXT - read,
          cache_read_input_tokens: read,
          input_tokens: 10,
        };
        return {
          ...model,
          body: { max_tokens: 100, messages, model: model.modelID },
          contentType: 'application/json',
          responseText: JSON.stringify({ model: names, usage }),
        };
      }
      return {
        ...model,
        body: {
          model: model.modelID,
          stream: true,
          ...(responses ? { input: messages } : { messages }),
        },
        contentType: 'text/event-stream',
        responseText: responses
          ? responsesSse(
              { input_tokens: CONTEXT, input_tokens_details: details, output_tokens: 5 },
              { model: names }
            )
          : openaiSse(
              { completion_tokens: 5, prompt_tokens: CONTEXT, prompt_tokens_details: details },
              { model: names }
            ),
      };
    }

    /**
     * Has the host send the session's pings to whatever model it is on, as OpenCode does. `reached` holds the requests
     * that got to the provider. A host before 2.4.4 has no `response` field on its event. `beforeBuilt` runs between a
     * ping firing and its HTTP request being built.
     */
    function pingsGoTo(
      host: MockCtx,
      model: Model,
      {
        beforeBuilt,
        legacyHost = false,
        read = CONTEXT,
      }: { beforeBuilt?: () => Promise<void>; legacyHost?: boolean; read?: number } = {}
    ) {
      const reached: Request[] = [];
      host.generate.mockImplementation(async (input: any) => {
        await beforeBuilt?.();
        const turn = call(model, PING_PROMPT, read);
        const evt: Record<string, unknown> = {
          kind: 'generate',
          model: { id: model.modelID, providerID: model.providerID },
          request: new Request(model.url, { body: JSON.stringify(turn.body), method: 'POST' }),
          sessionID: input.sessionID,
          ...(legacyHost ? {} : { response: undefined }),
        };
        await host.hook()(evt);
        let response = evt.response as Response | undefined;
        if (response === undefined) {
          reached.push(evt.request as Request);
          response = new Response(turn.responseText, {
            headers: { 'content-type': turn.contentType ?? '' },
          });
        }
        await host.responseHook()({ ...evt, response });
        return {};
      });
      return reached;
    }

    /** Steps through `ms` so that every retry armed on the way fires. */
    async function advance(ms: number) {
      for (let passed = 0; passed < ms; passed += HALF_MINUTE) {
        jest.advanceTimersByTime(HALF_MINUTE);
        await flush();
      }
    }

    /** Runs a turn on `model`, then restarts the plugin with `openaiCompatible` off. */
    async function restartWithOptionOff(model: Model) {
      const first = await start({ defaultMode: '1h' });
      await roundTrip(first, call(model, 'again', 0));
      await flush();
      await shutDown(first);
      expect(first.store.has('keepalive/ses_a')).toBe(true);
      const second = await start(
        { defaultMode: '1h', openaiCompatible: false },
        { store: first.store }
      );
      await flush();
      return second;
    }

    describe.each([
      ['Claude on Chat Completions', CLAUDE],
      ['GPT-5.6 on Responses', GPT],
      [
        'an Anthropic provider ID on Chat Completions',
        { ...CLAUDE, providerID: 'omniroute-anthropic' },
      ],
    ])('%s, restarted with openaiCompatible off', (_label, model) => {
      test.each([
        ['a host that offers response sends no ping', false, 0],
        ['an older host sends exactly one', true, 1],
      ])('%s', async (_host, legacyHost, sent) => {
        const host = await restartWithOptionOff(model);
        const reached = pingsGoTo(host, model, { legacyHost });

        // The first ping is due after 10 hours on GPT's 12h cache; every retry `maxPings` allows would follow within 50 minutes.
        jest.advanceTimersByTime(lastSnapshot(host).nextPingAt - Date.now());
        await flush();
        await advance(FIFTY_MIN);

        expect(host.generate).toHaveBeenCalledTimes(1);
        expect(reached).toHaveLength(sent);
        expect(lastSnapshot(host)).toMatchObject({
          lastPing: null,
          nextPingAt: null,
          pingsUsed: sent,
          skipReason: 'implicit',
        });
        expect(host.store.has('keepalive/ses_a')).toBe(false);
      });
    });

    test.each([
      [
        'an Anthropic provider ID whose model was set to implicit',
        { ...CLAUDE, providerID: 'omniroute-anthropic' },
        {},
        { 'claude-opus': 'implicit' },
      ],
      [
        'a Chat Completions model whose anthropic entry was removed',
        { ...CLAUDE, modelID: 'house-model' },
        { 'house-model': 'anthropic' },
        {},
      ],
    ])('a stored session on %s is not pinged', async (_label, model, before, after) => {
      const first = await start({ cacheProfiles: before, defaultMode: '1h' });
      await roundTrip(first, call(model, 'again', 0));
      await flush();
      await shutDown(first);
      expect(first.store.has('keepalive/ses_a')).toBe(true);
      const second = await start(
        { cacheProfiles: after, defaultMode: '1h' },
        { store: first.store }
      );
      const reached = pingsGoTo(second, model);
      await flush();

      await advance(2 * FIFTY_MIN);

      expect(second.generate).toHaveBeenCalledTimes(1);
      expect(reached).toEqual([]);
      expect(lastSnapshot(second)).toMatchObject({ skipReason: 'implicit' });
    });

    test('a stored session on a /messages model whose anthropic entry was removed gets one judged ping', async () => {
      const model: Model = { modelID: 'house-model', providerID: 'omniroute', url: MESSAGES_URL };
      const first = await start({
        cacheProfiles: { 'house-model': 'anthropic' },
        defaultMode: '1h',
      });
      await roundTrip(first, call(model, 'again', 0));
      await flush();
      await shutDown(first);
      const second = await start({ defaultMode: '1h' }, { store: first.store });
      const reached = pingsGoTo(second, model, { read: 0 });
      await flush();

      await advance(2 * FIFTY_MIN);

      expect(reached).toHaveLength(1);
      expect(lastSnapshot(second)).toMatchObject({ lastPing: 'miss', skipReason: 'missed' });
    });

    describe('an armed session on an alias known only from its responses', () => {
      const ALIAS: Model = {
        modelID: 'combo',
        providerID: 'omniroute',
        reports: 'claude-opus-5-5',
        url: MESSAGES_URL,
      };
      const elsewhere: Model = { ...ALIAS, reports: 'deepseek-v4' };

      /** Learns the alias from a first turn, then arms the session with a managed one. */
      async function armed(model: Model) {
        const host = await start({ defaultMode: '1h' });
        await roundTrip(host, call(model, 'first', 0));
        await flush();
        await roundTrip(host, call(model, 'second', CONTEXT));
        await flush();
        expect(lastSnapshot(host)).toMatchObject({ skipReason: null });
        return host;
      }

      const triggers: [string, Turn][] = [
        ['another session gets a 400', { ...call(ALIAS, 'x', 0), sessionID: 'ses_b', status: 400 }],
        ['another session gets a 422', { ...call(ALIAS, 'x', 0), sessionID: 'ses_b', status: 422 }],
        [
          "another session's response names another model",
          { ...call(elsewhere, 'x', 0), sessionID: 'ses_b' },
        ],
        ['its own next turn gets a 400', { ...call(ALIAS, 'x', 0), status: 400 }],
      ];

      test.each(triggers)('is still pinged on /messages after %s', async (_label, trigger) => {
        const host = await armed(ALIAS);
        await roundTrip(host, trigger);
        await flush();
        const reached = pingsGoTo(host, ALIAS);

        await advance(FIFTY_MIN);

        expect(reached).toHaveLength(1);
        expect(lastSnapshot(host)).toMatchObject({
          lastPing: 'hit',
          pingsUsed: 1,
          skipReason: null,
        });
      });

      test.each(triggers)('stops after one miss when %s', async (_label, trigger) => {
        const host = await armed(ALIAS);
        await roundTrip(host, trigger);
        await flush();
        const reached = pingsGoTo(host, elsewhere, { read: 0 });

        await advance(2 * FIFTY_MIN);

        expect(reached).toHaveLength(1);
        expect(lastSnapshot(host)).toMatchObject({ lastPing: 'miss', skipReason: 'missed' });
      });

      test('ends keepalive when its ping is built too late', async () => {
        const host = await armed(ALIAS);
        await roundTrip(host, { ...call(elsewhere, 'x', 0), sessionID: 'ses_b' });
        await flush();
        const reached = pingsGoTo(host, ALIAS, {
          beforeBuilt: async () => {
            jest.setSystemTime(Date.now() + 10 * 60_000 - 14_000);
          },
        });

        await advance(FIFTY_MIN);

        expect(host.generate).toHaveBeenCalledTimes(1);
        expect(reached).toEqual([]);
        expect(lastSnapshot(host)).toMatchObject({
          lastPing: null,
          nextPingAt: null,
          pingsUsed: 0,
          skipReason: 'too-late',
        });
      });

      test('keeps the schedule of a turn that overtook its ping', async () => {
        const host = await armed(ALIAS);
        const reached = pingsGoTo(host, ALIAS, {
          beforeBuilt: async () => {
            await roundTrip(host, call(ALIAS, 'third', CONTEXT));
            await flush();
            await roundTrip(host, { ...call(elsewhere, 'x', 0), sessionID: 'ses_b' });
            await flush();
          },
        });

        await advance(FIFTY_MIN);
        await host.generate.mock.results[0]?.value;
        await flush();

        expect(host.generate).toHaveBeenCalledTimes(1);
        expect(reached).toEqual([]);
        expect(lastSnapshot(host)).toMatchObject({ pingsUsed: 0, skipReason: null });
        expect(lastSnapshot(host).nextPingAt).toBeGreaterThan(Date.now());
      });

      test('is not pinged on Chat Completions, where the plugin adds the breakpoints', async () => {
        const chat: Model = { ...ALIAS, url: CHAT_URL };
        const host = await armed(chat);
        await roundTrip(host, {
          ...call({ ...chat, reports: 'deepseek-v4' }, 'x', 0),
          sessionID: 'ses_b',
        });
        await flush();
        const reached = pingsGoTo(host, chat);

        await advance(2 * FIFTY_MIN);

        expect(reached).toEqual([]);
        expect(lastSnapshot(host)).toMatchObject({ skipReason: 'implicit' });
      });

      test('is not pinged after a switch to an implicit model on /messages', async () => {
        const host = await armed(ALIAS);
        const reached = pingsGoTo(host, { ...elsewhere, modelID: 'kimi-k3' });

        await advance(2 * FIFTY_MIN);

        expect(reached).toEqual([]);
        expect(lastSnapshot(host)).toMatchObject({ skipReason: 'implicit' });
      });
    });

    describe('after a switch to an implicit model without a turn', () => {
      test.each([
        ['a host that offers response sends no ping', false, 0],
        ['an older host sends one, which is charged', true, 1],
      ])('%s', async (_host, legacyHost, sent) => {
        const host = await start({ defaultMode: '1h' });
        await roundTrip(host, call(CLAUDE, 'again', 0));
        await flush();
        const reached = pingsGoTo(host, DEEPSEEK, { legacyHost, read: 0 });

        await advance(2 * FIFTY_MIN);

        expect(host.generate).toHaveBeenCalledTimes(1);
        expect(reached).toHaveLength(sent);
        expect(lastSnapshot(host)).toMatchObject({ lastPing: null, skipReason: 'implicit' });
        expect(host.store.get('ledger/ses_a') ?? { pings: 0 }).toMatchObject({ pings: sent });
      });

      test('the next turn on the managed model is pinged again', async () => {
        const host = await start({ defaultMode: '1h' });
        await roundTrip(host, call(CLAUDE, 'again', 0));
        await flush();
        pingsGoTo(host, DEEPSEEK);
        await advance(FIFTY_MIN);
        expect(lastSnapshot(host)).toMatchObject({ skipReason: 'implicit' });

        await roundTrip(host, call(CLAUDE, 'once more', CONTEXT));
        await flush();
        const reached = pingsGoTo(host, CLAUDE);
        expect(lastSnapshot(host)).toMatchObject({ skipReason: null });
        await advance(FIFTY_MIN);

        expect(reached).toHaveLength(1);
        expect(lastSnapshot(host)).toMatchObject({ lastPing: 'hit', pingsUsed: 1 });
      });
    });

    describe('after a switch to another managed model without a turn', () => {
      const SONNET: Model = { ...CLAUDE, modelID: 'claude-sonnet-5-5' };

      test.each([
        ['a host that offers response sends no ping', false, 0],
        ['an older host sends one, which is charged', true, 1],
      ])('%s', async (_host, legacyHost, sent) => {
        const host = await start({ defaultMode: '1h' });
        await roundTrip(host, call(CLAUDE, 'again', 0));
        await flush();
        const { expiresAt } = lastSnapshot(host);
        const reached = pingsGoTo(host, SONNET, { legacyHost });

        await advance(2 * FIFTY_MIN);

        expect(host.generate).toHaveBeenCalledTimes(1);
        expect(reached).toHaveLength(sent);
        expect(lastSnapshot(host)).toMatchObject({
          expiresAt,
          lastPing: null,
          pingsUsed: sent,
          skipReason: 'other-model',
        });
        expect(host.store.get('ledger/ses_a') ?? { pings: 0 }).toMatchObject({ pings: sent });
      });
    });

    /*
     * The ping goes to the session's own model, while the latest turn, and so the cache being kept warm, is the
     * compaction agent's.
     */
    test.each([
      ['Savant in a Claude session', CLAUDE, SAVANT],
      ['Claude in a Savant session', SAVANT, CLAUDE],
    ])(
      'compaction on %s sends no ping, and the next turn has its own schedule',
      async (_label, session, compactor) => {
        const host = await start({ defaultMode: '1h' });
        await roundTrip(host, call(session, 'again', 0));
        await flush();
        const own = lastSnapshot(host).ttl;
        await roundTrip(host, { ...call(compactor, 'compact', 0), kind: 'compaction' });
        await flush();
        const reached = pingsGoTo(host, session);

        await advance(2 * FIFTY_MIN);
        expect(reached).toEqual([]);
        expect(lastSnapshot(host)).toMatchObject({
          lastPing: null,
          pingsUsed: 0,
          skipReason: 'other-model',
        });

        await roundTrip(host, call(session, 'after', 0));
        await flush();
        expect(lastSnapshot(host)).toMatchObject({ skipReason: null, ttl: own });
      }
    );
  });
  describe('kept-warm models', () => {
    const CHAT_URL = 'https://omni.example/v1/chat/completions';
    const MESSAGES_URL = 'https://proxy.example/v1/messages';
    const TWENTY_FIVE_MIN = 1_500_000;
    /** No cache activity at all, as Savant reports the request that fills its cache. */
    const COLD = { prompt_tokens: 60_000, completion_tokens: 5 };
    const HIT = { ...COLD, prompt_tokens_details: { cached_tokens: 59_000 } };
    const savantTurn = (turn: Turn = {}): Turn => ({
      providerID: 'omniroute',
      modelID: 'subq-savant-1.5',
      url: CHAT_URL,
      contentType: 'text/event-stream',
      body: { model: 'subq-savant-1.5', messages: [{ role: 'user', content: 'hello' }] },
      responseText: openaiSse(COLD),
      ...turn,
    });
    const pingSavant = (host: MockCtx) => {
      host.generate.mockImplementation(async (input: { sessionID: string }) => {
        await roundTrip(
          host,
          savantTurn({
            sessionID: input.sessionID,
            kind: 'generate',
            responseText: openaiSse(HIT),
          })
        );
        return {};
      });
    };
    const KEPT_WARM = {
      ttl: '30m',
      ttlSource: 'estimated',
      skipReason: null,
      nextPingAt: T0 + TWENTY_FIVE_MIN,
    };

    async function advance(ms: number) {
      jest.advanceTimersByTime(ms);
      await flush();
    }

    test('a first Savant turn with no cache activity is pinged at 25 minutes', async () => {
      const host = await start();
      pingSavant(host);
      await roundTrip(host, savantTurn());
      await flush();

      expect(lastSnapshot(host)).toMatchObject(KEPT_WARM);
      await advance(TWENTY_FIVE_MIN - 1);
      expect(host.generate).not.toHaveBeenCalled();
      await advance(1);
      expect(host.generate).toHaveBeenCalledTimes(1);
      expect(lastSnapshot(host)).toMatchObject({ lastPing: 'hit', pingsUsed: 1 });
    });

    test('so is the first turn after switching from Claude', async () => {
      const host = await start();
      pingSavant(host);
      await roundTrip(host);
      await flush();
      await roundTrip(host, savantTurn());
      await flush();

      expect(lastSnapshot(host)).toMatchObject(KEPT_WARM);
      await advance(TWENTY_FIVE_MIN);
      expect(host.generate).toHaveBeenCalledTimes(1);
      expect(lastSnapshot(host)).toMatchObject({ lastPing: 'hit', pingsUsed: 1 });
    });

    test('a keepWarm model on /messages is pinged after a response that names it', async () => {
      const host = await start({ cacheProfiles: { kimi: { keepWarm: '30m' } } });
      const turn: Turn = {
        providerID: 'some-proxy',
        modelID: 'kimi-k3',
        url: MESSAGES_URL,
        body: { ...sampleBody(), model: 'kimi-k3' },
        responseText: JSON.stringify({ model: 'kimi-k3', usage: { input_tokens: 60_000 } }),
      };
      host.generate.mockImplementation(async (input: { sessionID: string }) => {
        await roundTrip(host, { ...turn, sessionID: input.sessionID, kind: 'generate' });
        return {};
      });
      await roundTrip(host, turn);
      await flush();

      expect(lastSnapshot(host)).toMatchObject(KEPT_WARM);
      await advance(TWENTY_FIVE_MIN);
      expect(host.generate).toHaveBeenCalledTimes(1);
    });

    test.each([
      ['openaiCompatible off', { openaiCompatible: false }],
      ['an implicit entry', { cacheProfiles: { 'subq-savant': 'implicit' } }],
    ])('with %s, Savant is never pinged', async (_label, options) => {
      const host = await start(options);
      await roundTrip(host, savantTurn({ responseText: openaiSse(HIT) }));
      await flush();
      await advance(FIFTY_MIN);
      expect(host.generate).not.toHaveBeenCalled();
    });

    test('a stored keepWarm session is dropped once openaiCompatible is off', async () => {
      const cacheProfiles = { kimi: { keepWarm: '30m' } };
      const first = await start({ cacheProfiles });
      await roundTrip(
        first,
        savantTurn({ modelID: 'kimi-k3', body: { model: 'kimi-k3', messages: [] } })
      );
      await flush();
      await shutDown(first);
      expect(first.store.has('keepalive/ses_a')).toBe(true);

      const second = await start(
        { cacheProfiles, openaiCompatible: false },
        { store: first.store }
      );
      await flush();
      await advance(FIFTY_MIN);

      expect(second.generate).not.toHaveBeenCalled();
      expect(first.store.has('keepalive/ses_a')).toBe(false);
    });

    test('a stored Savant session resumes and pings after a restart', async () => {
      const first = await start();
      await roundTrip(first, savantTurn());
      await flush();
      await shutDown(first);

      const second = await start({}, { store: first.store });
      pingSavant(second);
      await flush();
      await advance(TWENTY_FIVE_MIN);

      expect(second.generate).toHaveBeenCalledTimes(1);
      expect(lastSnapshot(second)).toMatchObject({ ttlSource: 'estimated', lastPing: 'hit' });
    });

    /** Answers every ping with `turn`, sent as the ping's own request. */
    const pingWith = (host: MockCtx, turn: Turn) => {
      host.generate.mockImplementation(async ({ sessionID }: { sessionID: string }) => {
        await roundTrip(host, { ...turn, kind: 'generate', sessionID });
        return {};
      });
    };
    const kimiChat = savantTurn({ modelID: 'kimi-k3', body: { model: 'kimi-k3', messages: [] } });
    const kimiMessages = (usage: Turn['usage']): Turn => ({
      providerID: 'some-proxy',
      modelID: 'kimi-k3',
      url: MESSAGES_URL,
      body: { ...sampleBody(), model: 'kimi-k3' },
      responseText: JSON.stringify({ model: 'kimi-k3', usage }),
    });
    /** One turn under `before`, then a restart `away` ms later under `after`, whose pings hit. */
    async function restartAfter(
      turn: Turn,
      {
        after = {},
        away = 0,
        before = after,
        ping = { ...turn, responseText: openaiSse(HIT) },
      }: {
        after?: Record<string, unknown>;
        away?: number;
        before?: Record<string, unknown>;
        ping?: Turn;
      }
    ) {
      const first = await start(before);
      await roundTrip(first, turn);
      await flush();
      await shutDown(first);
      expect(first.store.has('keepalive/ses_a')).toBe(true);
      if (away > 0) jest.advanceTimersByTime(away);

      const second = await start(after, { store: first.store });
      pingWith(second, ping);
      await flush();
      return second;
    }

    test('a stored Savant session under another model key resumes and is pinged on time', async () => {
      const host = await restartAfter(savantTurn({ modelID: 'fast' }), {});

      await advance(TWENTY_FIVE_MIN - 1);
      expect(host.generate).not.toHaveBeenCalled();
      await advance(1);
      expect(host.generate).toHaveBeenCalledTimes(1);
      expect(lastSnapshot(host)).toMatchObject({ lastPing: 'hit', ttlSource: 'estimated' });
    });

    test('a stored /messages session resumes with openaiCompatible off', async () => {
      const turn = kimiMessages({ input_tokens: 60_000 });
      const host = await restartAfter(turn, {
        after: { cacheProfiles: { kimi: { keepWarm: '30m' } }, openaiCompatible: false },
        ping: kimiMessages(READ_HIT),
      });

      await advance(TWENTY_FIVE_MIN);
      expect(host.generate).toHaveBeenCalledTimes(1);
      expect(lastSnapshot(host)).toMatchObject({ lastPing: 'hit', ttl: '30m' });
    });

    test.each([
      ['opted out', { cacheProfiles: { kimi: 'implicit' } }],
      ['left without an entry', {}],
    ])('a stored session on a detected TTL is not pinged once %s', async (_label, after) => {
      const host = await restartAfter(
        kimiMessages({
          ...WRITE_1H,
          cache_creation: { ephemeral_5m_input_tokens: 60_000, ephemeral_1h_input_tokens: 0 },
        }),
        {
          after,
          before: { cacheProfiles: { kimi: { keepWarm: '30m' } } },
          ping: kimiMessages(READ_HIT),
        }
      );

      expect(host.store.has('keepalive/ses_a')).toBe(false);
      await advance(FIFTY_MIN);
      expect(host.generate).not.toHaveBeenCalled();
    });

    test('a stored Savant session returns to 30 minutes once its entry is removed', async () => {
      const host = await restartAfter(savantTurn(), {
        after: {},
        before: { cacheProfiles: { 'subq-savant': { keepWarm: '1h' } } },
      });

      expect(host.store.get('keepalive/ses_a')).toMatchObject({
        keptWarm: { by: 'savant', wire: 'openai-chat' },
      });
      await advance(TWENTY_FIVE_MIN);
      expect(host.generate).toHaveBeenCalledTimes(1);
      expect(lastSnapshot(host)).toMatchObject({ lastPing: 'hit', ttl: '30m' });
    });

    describe('with keepWarm shortened from 1h to 5m', () => {
      const shortened = {
        after: { cacheProfiles: { kimi: { keepWarm: '5m' } } },
        before: { cacheProfiles: { kimi: { keepWarm: '1h' } } },
      };

      test('a stored session is pinged at 4 minutes', async () => {
        const host = await restartAfter(kimiChat, shortened);

        expect(lastSnapshot(host)).toMatchObject({
          expiresAt: T0 + FIVE_MIN,
          nextPingAt: T0 + 240_000,
          ttl: '5m',
          ttlSource: 'estimated',
        });
        await advance(240_000);
        expect(host.generate).toHaveBeenCalledTimes(1);
      });

      test('a stored session already past 5 minutes is dropped', async () => {
        const host = await restartAfter(kimiChat, { ...shortened, away: FIVE_MIN });

        expect(host.store.has('keepalive/ses_a')).toBe(false);
        await advance(FIFTY_MIN);
        expect(host.generate).not.toHaveBeenCalled();
      });
    });

    test('a stored keepWarm session is dropped once its entry is removed', async () => {
      const host = await restartAfter(kimiChat, {
        after: {},
        before: { cacheProfiles: { kimi: { keepWarm: '30m' } } },
      });

      expect(host.store.has('keepalive/ses_a')).toBe(false);
      await advance(FIFTY_MIN);
      expect(host.generate).not.toHaveBeenCalled();
    });

    test('a stored Claude session is dropped once its model is set to implicit', async () => {
      const turn = savantTurn({
        modelID: 'claude-sonnet-4.5',
        body: { model: 'claude-sonnet-4.5', messages: [] },
        responseText: openaiSse(HIT),
      });
      const host = await restartAfter(turn, {
        after: { cacheProfiles: { sonnet: 'implicit' }, defaultMode: '1h' },
        before: { defaultMode: '1h' },
      });

      expect(host.store.has('keepalive/ses_a')).toBe(false);
      await advance(FIFTY_MIN);
      expect(host.generate).not.toHaveBeenCalled();
    });

    test('a stored Savant session is dropped once the user opts Savant out', async () => {
      const first = await start();
      await roundTrip(first, savantTurn());
      await flush();
      await shutDown(first);
      expect(first.store.has('keepalive/ses_a')).toBe(true);

      const second = await start(
        { cacheProfiles: { 'subq-savant': 'implicit' } },
        { store: first.store }
      );
      await flush();
      await advance(FIFTY_MIN);

      expect(second.generate).not.toHaveBeenCalled();
      expect(first.store.has('keepalive/ses_a')).toBe(false);
    });
  });

  describe('plugin reloads', () => {
    const RELOAD_AFTER = 300_000;
    const GONE_PID = 2_147_483_646;

    test('an armed ping still fires after a reload', async () => {
      const first = await start();
      await roundTrip(first);
      await flush();
      const due = lastSnapshot(first).nextPingAt;
      jest.advanceTimersByTime(RELOAD_AFTER);
      await shutDown(first);
      expect(first.generate).not.toHaveBeenCalled();

      const second = await start({}, { store: first.store });
      pingingGenerate(second);
      await flush();

      expect(lastSnapshot(second)).toMatchObject({ nextPingAt: due, skipReason: null });
      jest.advanceTimersByTime(FIFTY_MIN - RELOAD_AFTER);
      await flush();
      expect(second.generate).toHaveBeenCalledTimes(1);
      expect(lastSnapshot(second)).toMatchObject({ lastPing: 'hit', pingsUsed: 1 });
    });

    test('a Claude session stored by 0.12.2 resumes unchanged', async () => {
      const stored = {
        contextTokens: 60_010,
        directory: '/repo',
        firstPrimaryContext: null,
        lastCache: { read: 0, total: 60_010 },
        lastPing: null,
        lastRequestAt: T0,
        model: { id: 'claude-sonnet-5-5', providerID: 'anthropic' },
        originalExpiry: T0 + 3_600_000,
        pid: process.pid,
        pingsUsed: 0,
        prefix1hTokens: null,
        requestedTtl: '5m',
        split: false,
        stretchCharged: false,
        stretchHits: 0,
        ttl: '1h',
        ttlSource: 'detected',
        version: 1,
      };
      const store = new Map<string, unknown>([['keepalive/ses_a', stored]]);

      const host = await start({}, { store });
      pingingGenerate(host);
      await flush();

      expect(lastSnapshot(host)).toMatchObject({ nextPingAt: T0 + FIFTY_MIN, ttl: '1h' });
      expect(store.get('keepalive/ses_a')).toBe(stored);
      jest.advanceTimersByTime(FIFTY_MIN);
      await flush();
      expect(host.generate).toHaveBeenCalledTimes(1);
      expect(lastSnapshot(host)).toMatchObject({ lastPing: 'hit', pingsUsed: 1 });
    });

    test('an instance for another directory does not ping the session', async () => {
      const first = await start();
      await roundTrip(first);
      await flush();
      await shutDown(first);

      const other = await start({}, { directory: '/elsewhere', store: first.store });
      pingingGenerate(other);
      await flush();
      jest.advanceTimersByTime(FIFTY_MIN);
      await flush();

      expect(other.generate).not.toHaveBeenCalled();
      expect(first.store.has('keepalive/ses_a')).toBe(true);
    });

    test('another running OpenCode process in the same directory does not ping the session', async () => {
      const first = await start();
      await roundTrip(first);
      await flush();
      await shutDown(first);
      first.store.set('keepalive/ses_a', {
        ...(first.store.get('keepalive/ses_a') as object),
        pid: process.ppid,
      });

      const other = await start({}, { store: first.store });
      pingingGenerate(other);
      await flush();
      jest.advanceTimersByTime(FIFTY_MIN);
      await flush();

      expect(other.generate).not.toHaveBeenCalled();
    });

    test('a restart takes over from the process that has gone', async () => {
      const first = await start();
      await roundTrip(first);
      await flush();
      await shutDown(first);
      first.store.set('keepalive/ses_a', {
        ...(first.store.get('keepalive/ses_a') as object),
        pid: GONE_PID,
      });

      const second = await start({}, { store: first.store });
      pingingGenerate(second);
      await flush();
      jest.advanceTimersByTime(FIFTY_MIN);
      await flush();

      expect(second.generate).toHaveBeenCalledTimes(1);
      expect(first.store.get('keepalive/ses_a')).toMatchObject({ pid: process.pid });
    });

    test('a session whose cache expired while the plugin was away is not pinged', async () => {
      const first = await start();
      await roundTrip(first);
      await flush();
      await shutDown(first);
      jest.advanceTimersByTime(FIFTY_MIN * 2);

      const second = await start({}, { store: first.store });
      pingingGenerate(second);
      await flush();
      jest.advanceTimersByTime(FIFTY_MIN);
      await flush();

      expect(second.generate).not.toHaveBeenCalled();
      expect(first.store.has('keepalive/ses_a')).toBe(false);
    });

    test('the record of a session deleted while the plugin was away is swept', async () => {
      const first = await start();
      await roundTrip(first);
      await flush();
      await shutDown(first);

      const second = createMockCtx({}, { store: first.store });
      second.sessionGet.mockImplementation(async () => {
        throw Object.assign(new Error('gone'), { name: 'SessionNotFound' });
      });
      second.cleanup = await (plugin as any).setup(second.ctx);
      await flush();

      expect(first.store.has('keepalive/ses_a')).toBe(false);
      expect(second.generate).not.toHaveBeenCalled();
    });
  });

  describe('savings ledger', () => {
    const SONNET_COST = { input: 3, output: 15, cache: { read: 0.3, write: 3.75 } };
    const catalogModel = (cost: unknown[]) => ({
      id: 'claude-sonnet-5-5',
      modelID: 'claude-sonnet-5-5',
      providerID: 'anthropic',
      name: 'Claude Sonnet 5.5',
      enabled: true,
      cost,
    });
    const PRICED = [catalogModel([SONNET_COST])];
    const UNPRICED = [catalogModel([])];
    const FIFTEEN_MIN = 900_000;

    /** Primary at T0, a hit ping at +50m, then a return at +65m, past the unpinged expiry. */
    async function rescuedStretch(host: MockCtx) {
      pingingGenerate(host);
      await roundTrip(host);
      await flush();
      jest.advanceTimersByTime(FIFTY_MIN);
      await flush();
      jest.advanceTimersByTime(FIFTEEN_MIN);
      await roundTrip(host, { usage: READ_HIT });
      await flush();
    }

    test('a rescued stretch on a priced model reaches the emitted snapshot', async () => {
      const host = await start({}, { models: PRICED });
      await rescuedStretch(host);

      expect(lastSnapshot(host).savings).toMatchObject({ pings: 1, priced: true, rescues: 1 });
      expect(host.store.get('ledger/ses_a')).toMatchObject({ pings: 1, rescues: 1 });
    });

    test('totals reload after a restart and a return right after it adds no rescue', async () => {
      const first = await start({}, { models: PRICED });
      await rescuedStretch(first);
      await shutDown(first);

      const second = await start({}, { models: PRICED, store: first.store });
      await roundTrip(second, { usage: READ_HIT });
      await second.rpc().getKeepalive({ sessionID: 'ses_a' });
      await flush();

      const snapshot = await second.rpc().getKeepalive({ sessionID: 'ses_a' });
      expect(snapshot.savings).toMatchObject({ pings: 1, priced: true, rescues: 1 });
      expect(lastSnapshot(second).savings).toMatchObject({ rescues: 1 });
    });

    test('a rescue is counted when the stretch crossed a restart', async () => {
      const first = await start({}, { models: PRICED });
      pingingGenerate(first);
      await roundTrip(first);
      await flush();
      jest.advanceTimersByTime(FIFTY_MIN);
      await flush();
      expect(lastSnapshot(first)).toMatchObject({ lastPing: 'hit', pingsUsed: 1 });
      await shutDown(first);

      const second = await start({}, { models: PRICED, store: first.store });
      jest.advanceTimersByTime(FIFTEEN_MIN);
      await roundTrip(second, { usage: READ_HIT });
      await flush();

      const snapshot = await second.rpc().getKeepalive({ sessionID: 'ses_a' });
      expect(snapshot.savings).toMatchObject({ pings: 1, rescues: 1 });
      expect(second.store.get('ledger/ses_a')).toMatchObject({ pings: 1, rescues: 1 });
    });

    const MODELS_DEV_BODY = {
      anthropic: {
        models: {
          'claude-sonnet-5-5': {
            cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
          },
        },
      },
    };

    test('models.dev is never fetched when modelsDevPrices is off', async () => {
      const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(MODELS_DEV_BODY));
      try {
        const host = await start({}, { models: UNPRICED });
        await rescuedStretch(host);

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(lastSnapshot(host).savings).toMatchObject({ priced: false, rescues: 1 });
      } finally {
        fetchSpy.mockRestore();
      }
    });

    test('with modelsDevPrices on, an unpriced catalog model is priced from one models.dev fetch', async () => {
      const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(MODELS_DEV_BODY));
      try {
        const host = await start({ modelsDevPrices: true }, { models: UNPRICED });
        await rescuedStretch(host);

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy.mock.calls[0]?.[0]).toBe('https://models.dev/api.json');
        expect(lastSnapshot(host).savings).toMatchObject({ priced: true, rescues: 1 });
      } finally {
        fetchSpy.mockRestore();
      }
    });

    test('the catalog is fetched at setup', async () => {
      const host = await start({}, { models: PRICED });
      expect(host.listModels).toHaveBeenCalledTimes(1);
    });

    test('a catalog that never loads does not hold up the hooks', async () => {
      const host = createMockCtx({}, { models: PRICED });
      host.listModels.mockImplementation(async () => new Promise(() => {}));
      host.cleanup = await (plugin as any).setup(host.ctx);
      open.push(host);

      await rescuedStretch(host);
      await roundTrip(host, { usage: READ_HIT });
      await flush();

      expect(host.generate).toHaveBeenCalledTimes(1);
      expect(lastSnapshot(host)).toMatchObject({
        lastPing: null,
        lastRequestAt: T0 + FIFTY_MIN + FIFTEEN_MIN,
      });
    });
  });

  describe('startup sweep', () => {
    test('removes stored ledger totals for sessions that no longer exist', async () => {
      const host = createMockCtx();
      host.store.set('ledger/ses_gone', { version: 1, pings: 1 });
      host.store.set('ledger/ses_live', { version: 1, pings: 1 });
      host.sessionGet.mockImplementation(async (input: any) => {
        if (input.sessionID === 'ses_gone') {
          throw Object.assign(new Error('Session not found'), { _tag: 'SessionNotFoundError' });
        }
        return { id: input.sessionID };
      });
      host.cleanup = await (plugin as any).setup(host.ctx);
      open.push(host);
      await flush();

      expect(host.store.has('ledger/ses_gone')).toBe(false);
      expect(host.store.has('ledger/ses_live')).toBe(true);
    });

    test('removes stored settings for sessions that no longer exist', async () => {
      const host = createMockCtx();
      host.store.set('session/ses_gone', { mode: '1h' });
      host.store.set('session/ses_live', { mode: '1h' });
      host.store.set('global', { mode: '5m' });
      host.sessionGet.mockImplementation(async (input: any) => {
        if (input.sessionID === 'ses_gone') {
          throw Object.assign(new Error('Session not found'), { _tag: 'SessionNotFoundError' });
        }
        return { id: input.sessionID };
      });
      host.cleanup = await (plugin as any).setup(host.ctx);
      open.push(host);
      await flush();

      expect(host.store.has('session/ses_gone')).toBe(false);
      expect(host.store.has('session/ses_live')).toBe(true);
      expect(host.store.has('global')).toBe(true);
    });

    test('a failing scan does not fail setup', async () => {
      const host = createMockCtx();
      host.ctx.storage.scan = async () => {
        throw new Error('scan unsupported');
      };
      host.cleanup = await (plugin as any).setup(host.ctx);
      open.push(host);
      await flush();
      expect(typeof host.cleanup).toBe('function');
    });
  });
});

describe('debug option', () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cache-manager-server-debug-'));
    path = join(dir, 'trace.jsonl');
  });

  afterEach(() => {
    configureDebugLog(undefined);
    rmSync(dir, { force: true, recursive: true });
  });

  function events(): Record<string, unknown>[] {
    return readFileSync(path, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  test('debug on writes plugin.setup', async () => {
    await setup({ debug: { path } }, { directory: '/project' });

    const line = events().find(({ ev }) => ev === 'plugin.setup');
    expect(line).toMatchObject({ directory: '/project' });
    expect(typeof line?.instance).toBe('string');
  });

  test('no debug option leaves logging off', async () => {
    await setup({});
    expect(dbgEnabled()).toBe(false);
  });

  test('a later setup without debug turns logging off', async () => {
    await setup({ debug: { path } });
    await setup({});

    const before = events().length;
    dbg('after');
    expect(events()).toHaveLength(before);
  });

  test('disposing an instance writes plugin.dispose and leaves logging on', async () => {
    const host = await setup({ debug: { path } });
    await host.cleanup!();

    expect(events().map(({ ev }) => ev)).toContain('plugin.dispose');
    expect(dbgEnabled()).toBe(true);
  });

  test('each instance logs its own ID', async () => {
    const first = await setup({ debug: { path } });
    const second = await setup({ debug: { path } });
    await first.cleanup!();
    await second.cleanup!();

    const instances = events()
      .filter(({ ev }) => ev === 'plugin.setup')
      .map(({ instance }) => instance);
    expect(new Set(instances).size).toBe(2);
    const disposed = events()
      .filter(({ ev }) => ev === 'plugin.dispose')
      .map(({ instance }) => instance);
    expect(disposed).toEqual(instances);
  });

  test('debug on writes plugin.restorable once the stored sessions are read', async () => {
    await setup({ debug: { path } }, { directory: '/project' });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(events().find(({ ev }) => ev === 'plugin.restorable')).toMatchObject({
      directory: '/project',
      sessions: [],
    });
  });
});

// ---------------------------------------------------------------------------
// RPC contract (server ctx.rpc.register / getSettings / setGlobal / setSession / resetSession)
// ---------------------------------------------------------------------------

describe('cache-manager RPC', () => {
  test('setup resolves and getSettings returns the built-in defaults', async () => {
    const host = createMockCtx();
    await (plugin as any).setup(host.ctx);
    expect(host.rpc()).toBeDefined();
    expect(await host.rpc().getSettings({})).toEqual({
      global: {
        mode: '5m',
        keepalive: true,
        maxPings: 5,
        minContextTokens: 50_000,
        savings: true,
        websocket: true,
      },
      session: null,
    });
  });

  test('getSettings reflects the legacy mode key and defaultMode option', async () => {
    const legacy = createMockCtx();
    legacy.store.set('mode', '1h');
    await (plugin as any).setup(legacy.ctx);
    expect((await legacy.rpc().getSettings({})).global.mode).toBe('1h');

    const optioned = createMockCtx({ defaultMode: 'hybrid' });
    await (plugin as any).setup(optioned.ctx);
    expect((await optioned.rpc().getSettings({})).global.mode).toBe('hybrid');
  });

  test('setSession persists, emits settings.updated with the session ID and returns {}', async () => {
    const host = createMockCtx();
    await (plugin as any).setup(host.ctx);

    const result = await host.rpc().setSession({ sessionID: 'ses_x', patch: { mode: 'hybrid' } });

    expect(result).toEqual({});
    expect(host.store.get('session/ses_x')).toEqual({ mode: 'hybrid' });
    expect(host.emits).toEqual([{ name: 'settings.updated', data: { sessionID: 'ses_x' } }]);
    expect((await host.rpc().getSettings({ sessionID: 'ses_x' })).session).toEqual({
      mode: 'hybrid',
    });
  });

  test('setGlobal persists, emits settings.updated with null and returns {}', async () => {
    const host = createMockCtx();
    await (plugin as any).setup(host.ctx);

    const result = await host.rpc().setGlobal({ patch: { mode: '1h', maxPings: 2 } });

    expect(result).toEqual({});
    expect(host.store.get('global')).toEqual({ mode: '1h', maxPings: 2 });
    expect(host.emits).toEqual([{ name: 'settings.updated', data: { sessionID: null } }]);
    expect((await host.rpc().getSettings({})).global.mode).toBe('1h');
  });

  describe('websocket', () => {
    test('a change through RPC or the command reloads the providers after the write', async () => {
      const host = createMockCtx();
      const stored: unknown[] = [];
      const reload = mock(async () => {
        stored.push(host.store.get('global'));
      });
      host.ctx.provider = { reload, transform: async () => ({ dispose: async () => {} }) };
      await (plugin as any).setup(host.ctx);

      await host.rpc().setGlobal({ patch: { websocket: false } });
      await host.command().execute({ ...invocation('websocket on'), sessionID: 'ses_a' });

      expect(stored).toEqual([{ websocket: false }, { websocket: true }]);
      expect(host.store.has('session/ses_a')).toBe(false);
    });

    test('other global changes leave the providers alone', async () => {
      const host = createMockCtx();
      const reload = mock(async () => {});
      host.ctx.provider = { reload, transform: async () => ({ dispose: async () => {} }) };
      await (plugin as any).setup(host.ctx);

      await host.rpc().setGlobal({ patch: { mode: '1h' } });

      expect(reload).not.toHaveBeenCalled();
    });

    async function withProviderTransform(
      options: Record<string, unknown> = {},
      global?: Record<string, unknown>
    ) {
      const host = createMockCtx(options);
      if (global) host.store.set('global', global);
      const transforms: ((editor: any) => void)[] = [];
      const reload = mock(async () => {});
      host.ctx.provider = {
        reload,
        transform: async (cb: (editor: any) => void) => {
          transforms.push(cb);
          return { dispose: async () => {} };
        },
      };
      await (plugin as any).setup(host.ctx);
      const openai = {
        id: 'openai',
        settings: { transport: 'websocket', timeout: 5 } as Record<string, unknown>,
      };
      const apply = () => {
        for (const cb of transforms) {
          cb({
            list: () => [{ models: new Map([['gpt-5.6', {}]]), provider: openai }],
            update: (id: string, fn: (p: any) => void) => {
              if (id === 'openai') fn(openai);
            },
          });
        }
      };
      return { apply, host, openai, reload, transforms };
    }

    test('websocket off forces http on a websocket provider with a managed GPT model', async () => {
      const { apply, openai, transforms } = await withProviderTransform({}, { websocket: false });
      expect(transforms).toHaveLength(1);

      apply();

      expect(openai.settings).toEqual({ timeout: 5, transport: 'http' });
    });

    test.each([
      ['the default setting', {}, undefined],
      ['openaiCompatible: false', { openaiCompatible: false }, { websocket: false }],
    ])('%s leaves the transport alone', async (_label, options, global) => {
      const { apply, openai } = await withProviderTransform(options, global);

      apply();

      expect(openai.settings.transport).toBe('websocket');
    });

    test('turning websocket off through RPC reloads the providers once and forces http', async () => {
      const { apply, host, openai, reload } = await withProviderTransform();

      await host.rpc().setGlobal({ patch: { websocket: false } });
      apply();

      expect(reload).toHaveBeenCalledTimes(1);
      expect(openai.settings.transport).toBe('http');
    });

    test('a provider transform that throws leaves the providers as built', async () => {
      const { openai, transforms } = await withProviderTransform({}, { websocket: false });
      const editor = {
        list: () => {
          throw new Error('list failed');
        },
        update: mock(() => {}),
      };

      expect(() => {
        transforms[0](editor);
      }).not.toThrow();
      expect(editor.update).not.toHaveBeenCalled();
      expect(openai.settings.transport).toBe('websocket');
    });

    test('a provider reload that throws still completes the change', async () => {
      const { host, reload } = await withProviderTransform();
      reload.mockImplementation(async () => {
        throw new Error('reload failed');
      });
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      let warnings = 0;
      try {
        expect(await host.rpc().setGlobal({ patch: { websocket: false } })).toEqual({});
        await host.command().execute({ ...invocation('websocket on'), sessionID: 'ses_a' });
        warnings = warn.mock.calls.length;
      } finally {
        warn.mockRestore();
      }

      expect(reload).toHaveBeenCalledTimes(2);
      expect(warnings).toBe(2);
      expect(host.store.get('global')).toEqual({ websocket: true });
      expect(host.emits.filter(({ name }) => name === 'settings.updated')).toHaveLength(2);
      expect(host.synthetic).toHaveLength(1);
    });

    test('a value another instance already stored still reloads providers built with the old one', async () => {
      const { apply, host, openai, reload } = await withProviderTransform();
      apply();
      const other = new SettingsStore(host.ctx.storage, {});
      await other.load();
      await other.setGlobal({ websocket: false });

      await host.rpc().setGlobal({ patch: { websocket: false } });
      expect(reload).toHaveBeenCalledTimes(1);
      apply();
      expect(openai.settings.transport).toBe('http');

      await host.rpc().setGlobal({ patch: { websocket: true } });
      apply();
      await other.setGlobal({ websocket: false });
      await host.command().execute({ ...invocation('websocket off'), sessionID: 'ses_a' });
      expect(reload).toHaveBeenCalledTimes(3);
    });

    test('the value the providers were built with reloads nothing', async () => {
      const { apply, host, reload } = await withProviderTransform({}, { websocket: false });
      apply();

      await host.rpc().setGlobal({ patch: { websocket: false } });
      await host.command().execute({ ...invocation('websocket off'), sessionID: 'ses_a' });

      expect(reload).not.toHaveBeenCalled();
    });

    test('a change before the transform first runs reloads', async () => {
      const { host, reload } = await withProviderTransform({}, { websocket: false });

      await host.rpc().setGlobal({ patch: { websocket: false } });

      expect(reload).toHaveBeenCalledTimes(1);
    });

    test('a host that rejects the provider transform still sets up every other part', async () => {
      const host = createMockCtx();
      host.ctx.provider = {
        reload: async () => {},
        transform: async () => {
          throw new Error('unknown transform');
        },
      };
      await (plugin as any).setup(host.ctx);

      expect(host.hook()).toBeFunction();
      expect(host.wsSendHook()).toBeFunction();
      expect(host.command()).toBeDefined();
    });

    test('a storage read that fails after the write still completes the change', async () => {
      const { host, reload } = await withProviderTransform();
      const { get } = host.ctx.storage;
      host.ctx.storage.set = async (key: string, value: unknown) => {
        host.store.set(key, value);
        host.ctx.storage.get = async () => {
          throw new Error('storage down');
        };
      };
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      let result: unknown;
      let warnings = 0;
      try {
        result = await host.rpc().setGlobal({ patch: { websocket: false } });
        warnings = warn.mock.calls.length;
      } finally {
        warn.mockRestore();
        host.ctx.storage.get = get;
      }

      expect(result).toEqual({});
      expect(warnings).toBe(1);
      expect(reload).not.toHaveBeenCalled();
      expect(host.store.get('global')).toEqual({ websocket: false });
      expect(host.emits.filter(({ name }) => name === 'settings.updated')).toHaveLength(1);
    });

    test('a host without ctx.provider still stores the change', async () => {
      const host = createMockCtx();
      await (plugin as any).setup(host.ctx);

      expect(await host.rpc().setGlobal({ patch: { websocket: false } })).toEqual({});
      expect((await host.rpc().getSettings({})).global.websocket).toBe(false);
    });
  });

  test('a global change applies to the http.request hook', async () => {
    const host = createMockCtx();
    await (plugin as any).setup(host.ctx);
    await host.rpc().setGlobal({ patch: { mode: '1h' } });

    const evt = {
      sessionID: 'ses_x',
      kind: 'primary',
      model: { providerID: 'anthropic' },
      request: makeRequest(JSON.stringify(sampleBody())),
    };
    await host.hook()(evt);
    expect(evt.request.headers.get('anthropic-beta')).toBe(EXTENDED_CACHE_BETA);
  });
});
