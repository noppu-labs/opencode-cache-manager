import { describe, expect, spyOn, test } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';

import { parseCacheProfiles } from '../../src/config/model-patterns.ts';
import { BUILTIN_DEFAULTS, type PluginOptions } from '../../src/config/settings.ts';
import { EXTENDED_CACHE_BETA, SENTINEL_HEADER } from '../../src/constants/anthropic.ts';
import { PING_PROMPT, SKIPPED_PING_HEADER } from '../../src/constants/keepalive.ts';
import {
  createRequestHook,
  type HttpRequestEvent,
  type RequestHookDeps,
} from '../../src/middleware/request.ts';
import { createWsSendHook } from '../../src/middleware/ws-send.ts';
import type { CacheProfileId, ModelRef, CacheUsage } from '../../src/models/cache.ts';
import type { PingSkip, PrimaryMessages, SkipReason } from '../../src/models/keepalive.ts';
import { KeepaliveEngine, type RequestInfo } from '../../src/services/keepalive-engine.ts';
import { PingTracker } from '../../src/services/ping-tracker.ts';
import { openaiProfile } from '../../src/services/profiles/openai.ts';
import { SettingsStore } from '../../src/services/settings-store.ts';
import { SocketTurns } from '../../src/services/socket-turns.ts';
import { configureDebugLog } from '../../src/utils/debug-log.ts';
import { useDebugTrace } from '../helpers/debug-log.ts';
import {
  collectCacheControls,
  ephemeral,
  makeRequest,
  parsedBodyOf,
  sampleBody,
} from '../helpers/fixtures.ts';
import { memoryKv } from '../helpers/memory-kv.ts';

function harness(
  config: { options?: Partial<PluginOptions>; profiles?: Map<string, CacheProfileId> } = {}
) {
  const options: PluginOptions = {
    openaiCompatible: true,
    modelsDevPrices: false,
    respectOpenCodeTtl: false,
    cacheProfiles: [],
    ...config.options,
  };
  const learned = config.profiles ?? new Map<string, CacheProfileId>();
  const profiles = { get: (ref: ModelRef) => learned.get(`${ref.providerID}/${ref.id}`) };
  const { kv } = memoryKv();
  const store = new SettingsStore(kv, {});
  const pings = new PingTracker();
  const primaryMessages = new Map<string, PrimaryMessages>();
  const sent: { sessionID: string; info: RequestInfo }[] = [];
  const skipped: PingSkip[] = [];
  /** The engine calls a ping's request leads to, in order. */
  const reports: ('sent' | PingSkip)[] = [];
  const fake = {
    failPingSkipped: false,
    failKeepingWarm: false,
    /** Whether the session's latest turn went to another model than the ping. */
    otherModel: false,
    failOtherModel: false,
    /** The model the engine keeps the session's cache warm for. */
    keptModel: null as ModelRef | null,
    /** What ending the schedule makes the server do, such as dropping the stored messages. */
    onPingSkipped: undefined as (() => void) | undefined,
    skipReason: null as SkipReason | null,
    failRequestSent: false,
    failSnapshot: false,
    verdict: null as PingSkip | null,
    failVerdict: false,
    verdictCalls: 0,
  };
  const engine = {
    snapshot: () => {
      if (fake.failSnapshot) throw new Error('snapshot failed');
      return { skipReason: fake.skipReason };
    },
    pingVerdict: () => {
      fake.verdictCalls++;
      if (fake.failVerdict) throw new Error('verdict failed');
      return fake.verdict;
    },
    isKeepingWarm: (_sessionID: string, model: ModelRef) => {
      if (fake.failKeepingWarm) throw new Error('engine down');
      return fake.keptModel?.id === model.id && fake.keptModel.providerID === model.providerID;
    },
    isOtherModel: () => {
      if (fake.failOtherModel) throw new Error('engine down');
      return fake.otherModel;
    },
    pingSkipped: (_sessionID: string, reason: PingSkip) => {
      skipped.push(reason);
      reports.push(reason);
      fake.onPingSkipped?.();
      if (fake.failPingSkipped) throw new Error('engine down');
    },
    requestSent: (sessionID: string, info: RequestInfo) => {
      sent.push({ sessionID, info });
      reports.push('sent');
      if (fake.failRequestSent) throw new Error('engine down');
    },
  } satisfies RequestHookDeps['engine'];
  const answeredElsewhere = new WeakSet<Request>();
  const cachingOff = new WeakSet<Request>();
  const hook = createRequestHook({
    answeredElsewhere,
    cachingOff,
    engine,
    options,
    pings,
    primaryMessages,
    profiles,
    store,
  });

  async function dispatch(
    request: Request,
    overrides: Partial<Pick<HttpRequestEvent, 'sessionID' | 'kind' | 'response'>> & {
      providerID?: string;
      modelID?: string;
      /** A host before 2.4.4, whose event has no `response` key. */
      legacyHost?: boolean;
    } = {}
  ) {
    const {
      providerID = 'anthropic',
      modelID = 'claude-sonnet-5-5',
      legacyHost = false,
      ...rest
    } = overrides;
    const evt: HttpRequestEvent = {
      sessionID: 'ses_a',
      kind: 'primary',
      model: { providerID, id: modelID },
      request,
      response: undefined,
      ...rest,
    };
    if (legacyHost) delete evt.response;
    await hook(evt);
    return evt;
  }

  /** Runs `run` while a ping is pending for `sessionID`, so `generate` requests count as pings. */
  async function duringPing<T>(sessionID: string, run: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const sending = pings.send(sessionID, () => gate);
    try {
      return await run();
    } finally {
      release();
      await sending;
    }
  }

  return {
    store,
    pings,
    primaryMessages,
    answeredElsewhere,
    cachingOff,
    sent,
    skipped,
    reports,
    fake,
    dispatch,
    duringPing,
    engine,
    options,
    profiles,
  };
}

const body = (value: Record<string, unknown> = sampleBody()) => makeRequest(JSON.stringify(value));
const messagesOf = async (request: Request) =>
  ((await parsedBodyOf(request)) as any).messages as unknown[];
const userText = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] });

describe('createRequestHook TTL rewrite', () => {
  test('rewrites requests for omniroute-anthropic', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '1h' });
    const evt = await h.dispatch(body(), { providerID: 'omniroute-anthropic' });
    expect(evt.request.headers.get('anthropic-beta')).toBe(EXTENDED_CACHE_BETA);
  });

  test('rewrites requests for anthropic', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '1h' });
    const evt = await h.dispatch(body());
    for (const cc of collectCacheControls(await parsedBodyOf(evt.request))) {
      expect(cc.ttl).toBe('1h');
    }
  });

  test('leaves the request alone in the default 5m mode', async () => {
    const h = harness();
    const request = body();
    const evt = await h.dispatch(request);
    expect(evt.request.headers.get('anthropic-beta')).toBeNull();
    for (const cc of collectCacheControls(await parsedBodyOf(evt.request))) {
      expect('ttl' in cc).toBe(false);
    }
  });

  test('ignores unrelated providers and models without a sentinel header', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '1h' });
    const request = body({ ...sampleBody(), model: 'deepseek/deepseek-v4.1-flash' });
    const evt = await h.dispatch(request, {
      providerID: 'omniroute',
      modelID: 'deepseek/deepseek-v4.1-flash',
    });
    expect(evt.request).toBe(request);
  });

  test('honors the sentinel header even on an unrelated provider', async () => {
    const h = harness();
    const request = makeRequest(JSON.stringify(sampleBody()), { [SENTINEL_HEADER]: '1h' });
    const evt = await h.dispatch(request, { providerID: 'omniroute' });
    expect(evt.request).not.toBe(request);
    expect(evt.request.headers.has(SENTINEL_HEADER)).toBe(false);
    expect(evt.request.headers.get('anthropic-beta')).toBe(EXTENDED_CACHE_BETA);
  });

  test('two sessions with different modes get different rewrites', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '1h' });
    await h.store.setSession('ses_b', { mode: 'hybrid' });

    const a = await h.dispatch(body(), { sessionID: 'ses_a' });
    const b = await h.dispatch(body(), { sessionID: 'ses_b' });

    const aBody = (await parsedBodyOf(a.request)) as { messages: Record<string, unknown>[] };
    const bBody = (await parsedBodyOf(b.request)) as { messages: Record<string, unknown>[] };
    expect((aBody.messages[2].cache_control as Record<string, unknown>).ttl).toBe('1h');
    expect('ttl' in (bBody.messages[2].cache_control as Record<string, unknown>)).toBe(false);
    expect(collectCacheControls(bBody).some((cc) => cc.ttl === '1h')).toBe(true);
  });

  test('a session without an override uses the global mode', async () => {
    const h = harness();
    await h.store.setGlobal({ mode: '1h' });
    await h.store.setSession('ses_a', { mode: '5m' });

    const a = await h.dispatch(body(), { sessionID: 'ses_a' });
    const other = await h.dispatch(body(), { sessionID: 'ses_other' });

    expect(a.request.headers.get('anthropic-beta')).toBeNull();
    expect(other.request.headers.get('anthropic-beta')).toBe(EXTENDED_CACHE_BETA);
  });

  test('x-cache-ttl wins over the session mode', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '1h' });
    const request = makeRequest(JSON.stringify(sampleBody()), { [SENTINEL_HEADER]: '5m' });
    const evt = await h.dispatch(request);
    expect(evt.request.headers.has(SENTINEL_HEADER)).toBe(false);
    expect(evt.request.headers.get('anthropic-beta')).toBeNull();
    for (const cc of collectCacheControls(await parsedBodyOf(evt.request))) {
      expect('ttl' in cc).toBe(false);
    }
  });

  test('picks up a session mode changed after an earlier request', async () => {
    const h = harness();
    const first = await h.dispatch(body());
    expect(first.request.headers.get('anthropic-beta')).toBeNull();

    await h.store.setSession('ses_a', { mode: '1h' });
    const second = await h.dispatch(body());
    expect(second.request.headers.get('anthropic-beta')).toBe(EXTENDED_CACHE_BETA);
  });

  test('a rejecting storage lookup still rewrites with the global mode', async () => {
    const { kv } = memoryKv();
    const store = new SettingsStore(kv, {});
    await store.setGlobal({ mode: '1h' });
    kv.get = async () => {
      throw new Error('storage down');
    };
    const hook = createRequestHook({
      answeredElsewhere: new WeakSet(),
      cachingOff: new WeakSet(),
      store,
      engine: {
        isKeepingWarm: () => false,
        isOtherModel: () => false,
        pingSkipped: () => {},
        pingVerdict: () => null,
        snapshot: () => ({ skipReason: null }),
        requestSent: () => {},
      } satisfies RequestHookDeps['engine'],
      pings: new PingTracker(),
      options: {
        openaiCompatible: true,
        modelsDevPrices: false,
        respectOpenCodeTtl: false,
        cacheProfiles: [],
      },
      profiles: { get: () => undefined },
      primaryMessages: new Map(),
    });
    const evt: HttpRequestEvent = {
      sessionID: 'ses_never_seen',
      kind: 'primary',
      model: { providerID: 'anthropic', id: 'claude-sonnet-5-5' },
      request: body(),
    };
    await hook(evt);

    expect(
      collectCacheControls(await parsedBodyOf(evt.request)).every((cc) => cc.ttl === '1h')
    ).toBe(true);
    expect(evt.request.headers.get('anthropic-beta')).toBe(EXTENDED_CACHE_BETA);
  });
});

describe('createRequestHook engine reporting', () => {
  test('a non-Anthropic provider and URL are neither rewritten nor reported', async () => {
    const h = harness();
    const request = new Request('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      body: JSON.stringify(sampleBody()),
    });
    const evt = await h.dispatch(request, { providerID: 'openai' });
    expect(evt.request).toBe(request);
    expect(h.sent).toHaveLength(0);
    expect(h.primaryMessages.size).toBe(0);
  });

  test('an Anthropic-shaped URL on an unknown provider is rewritten when the model is Claude', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '1h' });
    const request = new Request('https://proxy.example/anthropic/v1/messages', {
      method: 'POST',
      body: JSON.stringify(sampleBody()),
    });
    const evt = await h.dispatch(request, { providerID: 'some-proxy' });
    expect(evt.request).not.toBe(request);
    for (const cc of collectCacheControls(await parsedBodyOf(evt.request))) {
      expect(cc.ttl).toBe('1h');
    }
    expect(h.sent).toEqual([
      {
        sessionID: 'ses_a',
        info: {
          requestedTtl: '1h',
          isPing: false,
          kind: 'primary',
          split: false,
          model: { providerID: 'some-proxy', id: 'claude-sonnet-5-5' },
        },
      },
    ]);
  });

  test('an Anthropic-shaped URL on an unknown provider is reported but not rewritten when the model is not Claude', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '1h' });
    const request = new Request('https://proxy.example/anthropic/v1/messages', {
      method: 'POST',
      body: JSON.stringify({ ...sampleBody(), model: 'deepseek/deepseek-v4.1-flash' }),
    });
    const evt = await h.dispatch(request, {
      providerID: 'some-proxy',
      modelID: 'deepseek/deepseek-v4.1-flash',
    });
    expect(evt.request).toBe(request);
    expect(h.sent).toEqual([
      {
        sessionID: 'ses_a',
        info: {
          requestedTtl: null,
          isPing: false,
          kind: 'primary',
          split: false,
          model: { providerID: 'some-proxy', id: 'deepseek/deepseek-v4.1-flash' },
        },
      },
    ]);
  });

  test('a sentinel request on an unobserved URL is rewritten but not reported', async () => {
    const h = harness();
    const request = new Request('https://example.com/v1/chat', {
      method: 'POST',
      headers: { [SENTINEL_HEADER]: '1h' },
      body: JSON.stringify(sampleBody()),
    });
    const evt = await h.dispatch(request, { providerID: 'omniroute' });
    expect(evt.request.headers.has(SENTINEL_HEADER)).toBe(false);
    expect(evt.request.headers.get('anthropic-beta')).toBe(EXTENDED_CACHE_BETA);
    expect(h.sent).toHaveLength(0);
    expect(h.primaryMessages.size).toBe(0);
  });

  test.each([
    ['5m', undefined, '5m'],
    ['1h', undefined, '1h'],
    ['hybrid', undefined, '5m'],
    ['5m', '1h', '1h'],
    ['1h', '5m', '5m'],
    ['1h', 'hybrid', '5m'],
    ['5m', 'bogus', '5m'],
  ] as const)(
    'session mode %s with sentinel %s requests a %s TTL',
    async (mode, sentinel, expected) => {
      const h = harness();
      await h.store.setSession('ses_a', { mode });
      const headers: Record<string, string> = sentinel ? { [SENTINEL_HEADER]: sentinel } : {};
      await h.dispatch(makeRequest(JSON.stringify(sampleBody()), headers));
      expect(h.sent[0].info.requestedTtl).toBe(expected);
    }
  );

  test('the requested TTL is read before the sentinel is stripped', async () => {
    const h = harness();
    const request = makeRequest(JSON.stringify(sampleBody()), { [SENTINEL_HEADER]: '1h' });
    const evt = await h.dispatch(request);
    expect(evt.request.headers.has(SENTINEL_HEADER)).toBe(false);
    expect(h.sent).toEqual([
      {
        sessionID: 'ses_a',
        info: {
          requestedTtl: '1h',
          isPing: false,
          kind: 'primary',
          split: false,
          model: { providerID: 'anthropic', id: 'claude-sonnet-5-5' },
        },
      },
    ]);
  });

  test('reports the session and marks a generate request as a ping only while one is pending', async () => {
    const h = harness();
    await h.dispatch(body(), { sessionID: 'ses_b', kind: 'generate' });
    await h.duringPing('ses_b', () => h.dispatch(body(), { sessionID: 'ses_b', kind: 'generate' }));

    expect(h.sent.map((s) => [s.sessionID, s.info.isPing])).toEqual([
      ['ses_b', false],
      ['ses_b', true],
    ]);
  });

  test('only a generate request counts as a ping', async () => {
    const h = harness();
    await h.duringPing('ses_a', async () => {
      await h.dispatch(body(), { kind: 'primary' });
      await h.dispatch(body(), { kind: 'title' });
      await h.dispatch(body(), { kind: 'compaction' });
    });
    expect(h.sent.map((s) => s.info.isPing)).toEqual([false, false, false]);
  });

  test('ping flag is per session', async () => {
    const h = harness();
    await h.duringPing('ses_a', async () => {
      await h.dispatch(body(), { sessionID: 'ses_b', kind: 'generate' });
      await h.dispatch(body(), { sessionID: 'ses_a', kind: 'generate' });
    });
    expect(h.sent.map((s) => [s.sessionID, s.info.isPing])).toEqual([
      ['ses_b', false],
      ['ses_a', true],
    ]);
  });

  test('a ping on an unobserved request is not reported as one', async () => {
    const h = harness();
    const request = new Request('https://example.com/v1/chat', {
      method: 'POST',
      headers: { [SENTINEL_HEADER]: '1h' },
      body: JSON.stringify(sampleBody()),
    });
    await h.duringPing('ses_a', () =>
      h.dispatch(request, { providerID: 'omniroute', kind: 'generate' })
    );
    expect(h.sent).toHaveLength(0);
  });

  test('a hybrid session on a managed profile reports a split cache and the model', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: 'hybrid' });
    await h.dispatch(body());
    expect(h.sent[0].info).toMatchObject({
      split: true,
      model: { providerID: 'anthropic', id: 'claude-sonnet-5-5' },
    });
  });

  test.each([
    ['5m', null, false],
    ['1h', null, false],
    ['5m', 'hybrid', true],
    ['hybrid', '1h', false],
  ] as const)(
    'session mode %s with sentinel %p reports split %p',
    async (mode, sentinel, split) => {
      const h = harness();
      await h.store.setSession('ses_a', { mode });
      const headers: Record<string, string> = sentinel ? { [SENTINEL_HEADER]: sentinel } : {};
      await h.dispatch(makeRequest(JSON.stringify(sampleBody()), headers));
      expect(h.sent[0].info.split).toBe(split);
    }
  );

  test('an engine failure never fails the request', async () => {
    const h = harness();
    h.fake.failRequestSent = true;
    await h.store.setSession('ses_a', { mode: '1h' });
    const evt = await h.dispatch(body());
    expect(evt.request.headers.get('anthropic-beta')).toBe(EXTENDED_CACHE_BETA);
    expect(h.sent).toHaveLength(1);
  });

  test('a failing snapshot never fails the request', async () => {
    const h = harness();
    h.fake.failSnapshot = true;
    await h.store.setSession('ses_a', { mode: '1h' });
    const evt = await h.dispatch(body());
    expect(evt.request.headers.get('anthropic-beta')).toBe(EXTENDED_CACHE_BETA);
  });
});

describe('createRequestHook with a request another plugin answered', () => {
  /** A plugin registered earlier answered the request itself; the host sends nothing. */
  const answered = () =>
    Response.json({ error: { message: 'answered by plugin' } }, { status: 403 });
  test('the request is neither rewritten nor reported', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '1h' });
    const request = body();
    const out = await h.dispatch(request, { response: answered() });

    expect(out.request).toBe(request);
    expect(out.request.headers.get('anthropic-beta')).toBeNull();
    expect(h.sent).toHaveLength(0);
    expect(h.primaryMessages.size).toBe(0);
  });

  test('the request is remembered, so the response hook leaves its answer alone', async () => {
    const h = harness();
    const request = body();
    await h.dispatch(request, { response: answered() });
    expect(h.answeredElsewhere.has(request)).toBe(true);
  });

  test('a request sent as usual is not remembered', async () => {
    const h = harness();
    const request = body();
    await h.dispatch(request);
    expect(h.answeredElsewhere.has(request)).toBe(false);
  });

  test('a stored primary is kept, so a later ping can still align with it', async () => {
    const h = harness();
    await h.dispatch(body());
    expect(h.primaryMessages.has('ses_a')).toBe(true);

    await h.dispatch(body(), { kind: 'compaction', response: answered() });
    expect(h.primaryMessages.has('ses_a')).toBe(true);
    expect(h.sent).toHaveLength(1);
  });

  test('the request is still rewritten and reported when no response is set', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '1h' });
    const evt = await h.dispatch(body());
    expect(evt.request.headers.get('anthropic-beta')).toBe(EXTENDED_CACHE_BETA);
    expect(h.sent).toHaveLength(1);
  });
});

describe('createRequestHook ping alignment', () => {
  test("stores the primary request's messages", async () => {
    const h = harness();
    const evt = await h.dispatch(body());
    expect(h.primaryMessages.get('ses_a')?.messages).toEqual(await messagesOf(evt.request));
  });

  test("keeps the latest primary's messages", async () => {
    const h = harness();
    await h.dispatch(body());
    const later = sampleBody();
    later.messages = [userText('later')];
    await h.dispatch(body(later));
    expect(h.primaryMessages.get('ses_a')?.messages).toEqual([userText('later')]);
  });

  test('does not store messages from other kinds', async () => {
    const h = harness();
    await h.dispatch(body(), { kind: 'title' });
    await h.dispatch(body(), { kind: 'generate' });
    expect(h.primaryMessages.size).toBe(0);
  });

  test('does not store the messages of a child session', async () => {
    const h = harness();
    h.fake.skipReason = 'child';
    await h.dispatch(body());
    expect(h.primaryMessages.has('ses_a')).toBe(false);
  });

  test('stores messages when the session is skipped for another reason', async () => {
    const h = harness();
    h.fake.skipReason = 'busy';
    await h.dispatch(body());
    expect(h.primaryMessages.has('ses_a')).toBe(true);
  });

  test('a primary request body is never altered by alignment', async () => {
    const h = harness();
    await h.dispatch(body());
    const original = sampleBody();
    const evt = await h.dispatch(body(original));
    expect(await messagesOf(evt.request)).toEqual(original.messages as unknown[]);
  });

  test("the ping's history is replaced by the stored primary messages", async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '1h' });
    const primary = await h.dispatch(body());
    const primaryMessages = await messagesOf(primary.request);

    const diverging = sampleBody();
    diverging.messages = [
      userText('rewritten 0'),
      { role: 'assistant', content: [{ type: 'text', text: 'rewritten 1' }] },
      userText('rewritten 2'),
      userText(PING_PROMPT),
    ];
    const ping = await h.duringPing('ses_a', () =>
      h.dispatch(body(diverging), { kind: 'generate' })
    );
    const sent = await messagesOf(ping.request);

    expect(sent).toHaveLength(4);
    expect(sent.slice(0, 3)).toEqual(primaryMessages);
    expect(sent[3]).toEqual((diverging.messages as unknown[])[3]);
  });

  test("the ping body has exactly the primary's cache_control occurrences in messages", async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '1h' });
    const primary = await h.dispatch(body());
    const primaryMessages = await messagesOf(primary.request);
    expect(collectCacheControls(primaryMessages).length).toBeGreaterThan(0);

    const marked = (text: string) => ({
      role: 'user',
      cache_control: ephemeral(),
      content: [{ type: 'text', text, cache_control: ephemeral() }],
    });
    const diverging = sampleBody();
    diverging.messages = [
      marked('d0'),
      marked('d1'),
      marked('d2'),
      marked('d3'),
      marked(PING_PROMPT),
    ];
    const ping = await h.duringPing('ses_a', () =>
      h.dispatch(body(diverging), { kind: 'generate' })
    );
    const sent = await messagesOf(ping.request);

    expect(sent).toHaveLength(5);
    expect(collectCacheControls(sent)).toHaveLength(collectCacheControls(primaryMessages).length);
    expect(JSON.stringify(sent.slice(0, 3))).toBe(JSON.stringify(primaryMessages));
    expect(collectCacheControls(sent.slice(3))).toHaveLength(0);
  });

  test('a ping with no stored primary is sent as-is, keeping its own cache_control', async () => {
    const h = harness();
    const own = sampleBody();
    const ping = await h.duringPing('ses_a', () => h.dispatch(body(own), { kind: 'generate' }));
    const sent = await messagesOf(ping.request);

    expect(sent).toEqual(own.messages as unknown[]);
    expect(collectCacheControls(sent)).toHaveLength(2);
  });

  test('a generate request outside a ping is not aligned', async () => {
    const h = harness();
    await h.dispatch(body());
    const own = sampleBody();
    own.messages = [userText('own 0'), userText('own 1')];
    const evt = await h.dispatch(body(own), { kind: 'generate' });
    expect(await messagesOf(evt.request)).toEqual(own.messages as unknown[]);
  });

  test("a ping of another session is not aligned to this session's messages", async () => {
    const h = harness();
    await h.dispatch(body(), { sessionID: 'ses_a' });
    const own = sampleBody();
    own.messages = [userText('own 0'), userText('own 1')];
    const ping = await h.duringPing('ses_b', () =>
      h.dispatch(body(own), { sessionID: 'ses_b', kind: 'generate' })
    );
    expect(await messagesOf(ping.request)).toEqual(own.messages as unknown[]);
  });

  test('stored messages are kept across pings', async () => {
    const h = harness();
    await h.dispatch(body());
    const stored = structuredClone(h.primaryMessages.get('ses_a')?.messages);

    const diverging = () => {
      const value = sampleBody();
      value.messages = [userText('rewritten 0'), userText(PING_PROMPT)];
      return value;
    };
    for (let i = 0; i < 2; i++) {
      const ping = await h.duringPing('ses_a', () =>
        h.dispatch(body(diverging()), { kind: 'generate' })
      );
      expect((await messagesOf(ping.request))[0]).toEqual(stored![0]);
    }
    expect(h.primaryMessages.get('ses_a')?.messages).toEqual(stored);
  });

  test('a compaction request drops the stored primary messages', async () => {
    const h = harness();
    await h.dispatch(body());
    await h.dispatch(body(), { kind: 'compaction' });
    expect(h.primaryMessages.has('ses_a')).toBe(false);

    const own = sampleBody();
    own.messages = [userText('own 0'), userText(PING_PROMPT)];
    const ping = await h.duringPing('ses_a', () => h.dispatch(body(own), { kind: 'generate' }));
    expect(await messagesOf(ping.request)).toEqual(own.messages as unknown[]);
  });

  test("a compaction request drops only its own session's messages", async () => {
    const h = harness();
    await h.dispatch(body(), { sessionID: 'ses_a' });
    await h.dispatch(body(), { sessionID: 'ses_b' });
    await h.dispatch(body(), { sessionID: 'ses_a', kind: 'compaction' });
    expect(h.primaryMessages.has('ses_b')).toBe(true);
  });

  test('a compaction request is reported to the engine', async () => {
    const h = harness();
    await h.dispatch(body(), { kind: 'compaction' });
    expect(h.sent).toHaveLength(1);
  });

  describe('after the session mode changes', () => {
    const breakpointTtls = (value: any): string[] =>
      collectCacheControls([value.tools, value.system, value.messages]).map(
        (cc) => (cc.ttl ?? '5m') as string
      );

    /** Stores a primary in `from`, switches the session to `to` and returns the ping request. */
    async function pingAfterModeChange(from: '5m' | '1h' | 'hybrid', to: '5m' | '1h' | 'hybrid') {
      const h = harness();
      await h.store.setSession('ses_a', { mode: from });
      await h.dispatch(body());
      await h.store.setSession('ses_a', { mode: to });
      const diverging = sampleBody();
      (diverging.messages as unknown[]).push(userText(PING_PROMPT));
      const ping = await h.duringPing('ses_a', () =>
        h.dispatch(body(diverging), { kind: 'generate' })
      );
      return ping.request;
    }

    test('a ping after switching 1h -> 5m carries no 1h breakpoint and no extended beta', async () => {
      const sent = await pingAfterModeChange('1h', '5m');
      const ttls = breakpointTtls(await parsedBodyOf(sent));
      expect(ttls.length).toBeGreaterThan(0);
      expect(ttls.every((ttl) => ttl === '5m')).toBe(true);
      expect(sent.headers.get('anthropic-beta') ?? '').not.toContain(EXTENDED_CACHE_BETA);
    });

    test('a ping after switching 5m -> 1h is all 1h and carries the extended beta', async () => {
      const sent = await pingAfterModeChange('5m', '1h');
      const parsed = await parsedBodyOf(sent);
      const ttls = breakpointTtls(parsed);
      expect(ttls.length).toBeGreaterThan(0);
      expect(ttls.every((ttl) => ttl === '1h')).toBe(true);
      expect(sent.headers.get('anthropic-beta')).toBe(EXTENDED_CACHE_BETA);
      expect(collectCacheControls((parsed.messages as unknown[]).slice(3))).toHaveLength(0);
    });

    test('a hybrid ping after a 1h primary keeps 1h breakpoints ahead of 5m ones', async () => {
      const sent = await pingAfterModeChange('1h', 'hybrid');
      const ttls = breakpointTtls(await parsedBodyOf(sent));
      const firstShort = ttls.indexOf('5m');
      expect(firstShort).toBeGreaterThan(0);
      expect(ttls.slice(firstShort).every((ttl) => ttl === '5m')).toBe(true);
      expect(sent.headers.get('anthropic-beta')).toBe(EXTENDED_CACHE_BETA);
    });
  });

  test('the aligned ping request keeps the original abort signal', async () => {
    const h = harness();
    await h.dispatch(body());
    const controller = new AbortController();
    const request = new Request('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      body: JSON.stringify(sampleBody()),
      signal: controller.signal,
    });
    const ping = await h.duringPing('ses_a', () => h.dispatch(request, { kind: 'generate' }));

    expect(ping.request).not.toBe(request);
    expect(ping.request.signal.aborted).toBe(false);
    controller.abort();
    expect(ping.request.signal.aborted).toBe(true);
  });

  test('an unparseable ping request still passes through', async () => {
    const h = harness();
    await h.dispatch(body());
    const ping = await h.duringPing('ses_a', () =>
      h.dispatch(makeRequest('not json'), { kind: 'generate' })
    );
    expect(await ping.request.text()).toBe('not json');
  });

  test('an unparseable ping request is still reported as a ping', async () => {
    const h = harness();
    await h.duringPing('ses_a', () => h.dispatch(makeRequest('not json'), { kind: 'generate' }));
    expect(h.sent).toEqual([
      {
        sessionID: 'ses_a',
        info: {
          requestedTtl: '5m',
          isPing: true,
          pingPrompt: false,
          kind: 'generate',
          split: false,
          model: { providerID: 'anthropic', id: 'claude-sonnet-5-5' },
        },
      },
    ]);
  });

  test('an unparseable primary request is not stored', async () => {
    const h = harness();
    await h.dispatch(makeRequest('not json'));
    expect(h.primaryMessages.has('ses_a')).toBe(false);
    expect(h.sent).toHaveLength(1);
  });
});

describe('createRequestHook pings answered locally', () => {
  /** A host from 2.4.4 on passes `response: undefined`, which is how the hook knows it may answer. */
  const answers = { response: undefined };
  const pingBody = () => {
    const value = sampleBody();
    value.messages = [userText('earlier'), userText(PING_PROMPT)];
    return value;
  };

  test('a late ping is answered with a marked 200 stream and never sent or reported', async () => {
    const h = harness();
    h.fake.verdict = 'too-late';
    const original = body(pingBody());
    const evt = await h.duringPing('ses_a', () =>
      h.dispatch(original, { kind: 'generate', ...answers })
    );
    expect(evt.response?.status).toBe(200);
    expect(evt.response?.headers.get(SKIPPED_PING_HEADER)).toBe('too-late');
    expect(await evt.response?.text()).toContain('message_start');
    expect(evt.request).toBe(original);
    expect(h.sent).toEqual([]);
  });

  test('leaves a ping another plugin already answered untouched', async () => {
    const h = harness();
    h.fake.verdict = 'too-late';
    const foreign = Response.json({ answered: 'elsewhere' });
    const evt = await h.duringPing('ses_a', () =>
      h.dispatch(body(pingBody()), { kind: 'generate', response: foreign })
    );
    expect(evt.response).toBe(foreign);
    expect(h.fake.verdictCalls).toBe(0);
    expect(h.sent).toEqual([]);
  });

  test('records the skip it answered for the response hook', async () => {
    const h = harness();
    h.fake.verdict = 'too-late';
    let recorded: PingSkip | undefined;
    const request = body(pingBody());
    await h.duringPing('ses_a', async () => {
      await h.dispatch(request, { kind: 'generate', ...answers });
      recorded = h.pings.takeAnswered(request);
    });
    expect(recorded).toBe('too-late');
  });

  test('a ping on a chat completions URL of an Anthropic provider gets a Chat Completions stream', async () => {
    const h = harness({ options: { openaiCompatible: false } });
    h.fake.verdict = 'too-late';
    const request = new Request('https://api.anthropic.com/v1/chat/completions', {
      body: JSON.stringify({
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'user', content: PING_PROMPT },
        ],
        model: 'claude-sonnet-5-5',
        stream: true,
      }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });
    const evt = await h.duringPing('ses_a', () =>
      h.dispatch(request, { kind: 'generate', ...answers })
    );
    expect(evt.response?.headers.get(SKIPPED_PING_HEADER)).toBe('too-late');
    const text = await evt.response?.text();
    expect(text).toContain('"object":"chat.completion.chunk"');
    expect(text).not.toContain('message_start');
  });

  test('a ping sent to the provider is reported as carrying the ping prompt', async () => {
    const h = harness();
    await h.duringPing('ses_a', () =>
      h.dispatch(body(pingBody()), { kind: 'generate', ...answers })
    );
    expect(h.sent.at(-1)?.info).toMatchObject({ isPing: true, pingPrompt: true });
  });

  test("another caller's generate during a ping is reported without the ping prompt", async () => {
    const h = harness();
    const other = sampleBody();
    other.messages = [userText('Summarize this session')];
    await h.duringPing('ses_a', () => h.dispatch(body(other), { kind: 'generate', ...answers }));
    expect(h.sent.at(-1)?.info).toMatchObject({ isPing: true, pingPrompt: false });
  });

  test('an overtaken ping on openai-chat gets a Chat Completions stream', async () => {
    const h = harness();
    h.fake.verdict = 'overtaken';
    const request = new Request('https://omni.example/v1/chat/completions', {
      body: JSON.stringify({
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'user', content: PING_PROMPT },
        ],
        model: 'claude-opus-5-5',
        stream: true,
      }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });
    const evt = await h.duringPing('ses_a', () =>
      h.dispatch(request, {
        kind: 'generate',
        modelID: 'auto/claude-opus-5-5',
        providerID: 'omniroute',
        ...answers,
      })
    );
    expect(evt.response?.headers.get(SKIPPED_PING_HEADER)).toBe('overtaken');
    expect(await evt.response?.text()).toContain('"object":"chat.completion.chunk"');
  });

  test('a host without the response field gets the ping sent as before', async () => {
    const h = harness();
    h.fake.verdict = 'too-late';
    const evt = await h.duringPing('ses_a', () =>
      h.dispatch(body(pingBody()), { kind: 'generate', legacyHost: true })
    );
    expect('response' in evt).toBe(false);
    expect(h.fake.verdictCalls).toBe(0);
    expect(h.sent.at(-1)?.info.isPing).toBe(true);
  });

  test('a ping the engine clears is sent', async () => {
    const h = harness();
    const evt = await h.duringPing('ses_a', () =>
      h.dispatch(body(pingBody()), { kind: 'generate', ...answers })
    );
    expect(h.fake.verdictCalls).toBe(1);
    expect(evt.response).toBeUndefined();
    expect(h.sent.at(-1)?.info.isPing).toBe(true);
  });

  test("another caller's generate during a ping is never answered", async () => {
    const h = harness();
    h.fake.verdict = 'too-late';
    const other = sampleBody();
    other.messages = [userText('Summarize this session')];
    const evt = await h.duringPing('ses_a', () =>
      h.dispatch(body(other), { kind: 'generate', ...answers })
    );
    expect(evt.response).toBeUndefined();
    expect(h.sent).toHaveLength(1);
  });

  test('a primary request never asks for a verdict', async () => {
    const h = harness();
    h.fake.verdict = 'too-late';
    const evt = await h.dispatch(body(pingBody()), answers);
    expect(h.fake.verdictCalls).toBe(0);
    expect(evt.response).toBeUndefined();
  });

  test('a failing verdict sends the ping', async () => {
    const h = harness();
    h.fake.failVerdict = true;
    const evt = await h.duringPing('ses_a', () =>
      h.dispatch(body(pingBody()), { kind: 'generate', ...answers })
    );
    expect(evt.response).toBeUndefined();
    expect(h.sent.at(-1)?.info.isPing).toBe(true);
  });
});

const PING_CHAT_URL = 'https://omni.example/v1/chat/completions';
const PING_RESPONSES_URL = 'https://omni.example/v1/responses';
const PING_GEMINI_URL =
  'https://google.example/v1beta/models/gemini-3:streamGenerateContent?alt=sse';
const turns = (last: string) => [
  { role: 'user', content: 'hello' },
  { role: 'user', content: last },
];

/** A ping's request to `url`, or another caller's `generate` when `last` is not the ping prompt. */
function generate(
  url: string,
  model: string,
  { headers = {}, last = PING_PROMPT }: { headers?: Record<string, string>; last?: string } = {}
) {
  let history: Record<string, unknown> = { messages: turns(last) };
  if (url === PING_RESPONSES_URL) history = { input: turns(last) };
  if (url === PING_GEMINI_URL) history = { contents: [{ parts: [{ text: last }], role: 'user' }] };
  return new Request(url, {
    body: JSON.stringify({ model, stream: true, ...history }),
    headers: { 'content-type': 'application/json', ...headers },
    method: 'POST',
  });
}

interface Case {
  options?: Partial<PluginOptions>;
  url: string;
  providerID: string;
  modelID: string;
  headers?: Record<string, string>;
  /** What the wire's stream of a finished reply contains. */
  stream: string;
}
const CHAT_STREAM = '"object":"chat.completion.chunk"';

const sendPing = (h: ReturnType<typeof harness>, c: Case, request: Request, legacyHost = false) =>
  h.duringPing('ses_a', () =>
    h.dispatch(request, {
      kind: 'generate',
      legacyHost,
      modelID: c.modelID,
      providerID: c.providerID,
    })
  );

describe('createRequestHook unmanaged pings', () => {
  const off = { openaiCompatible: false };
  const unmanaged: [string, Case][] = [
    [
      'Claude on Chat Completions with the option off',
      {
        options: off,
        url: PING_CHAT_URL,
        providerID: 'omniroute',
        modelID: 'claude-opus-5-5',
        stream: CHAT_STREAM,
      },
    ],
    [
      'GPT on Responses with the option off',
      {
        options: off,
        url: PING_RESPONSES_URL,
        providerID: 'openai',
        modelID: 'gpt-5.6',
        stream: 'response.completed',
      },
    ],
    [
      'Claude with x-cache-ttl and the option off',
      {
        options: off,
        url: PING_CHAT_URL,
        providerID: 'omniroute',
        modelID: 'claude-opus-5-5',
        headers: { [SENTINEL_HEADER]: '1h' },
        stream: CHAT_STREAM,
      },
    ],
    [
      'an Anthropic provider ID on Chat Completions with the option off',
      {
        options: off,
        url: PING_CHAT_URL,
        providerID: 'omniroute-anthropic',
        modelID: 'claude-opus-5-5',
        stream: CHAT_STREAM,
      },
    ],
    [
      'an implicit model on Chat Completions',
      { url: PING_CHAT_URL, providerID: 'omniroute', modelID: 'deepseek-v4', stream: CHAT_STREAM },
    ],
    [
      'an implicit model on the Messages wire',
      {
        url: 'https://proxy.example/v1/messages',
        providerID: 'some-proxy',
        modelID: 'kimi-k3',
        stream: 'message_start',
      },
    ],
  ];

  test.each(unmanaged)('%s: answered locally, and the schedule ends', async (_label, c) => {
    const h = harness({ options: c.options });
    const request = generate(c.url, c.modelID, { headers: c.headers });
    const evt = await sendPing(h, c, request);
    expect(evt.response?.headers.get(SKIPPED_PING_HEADER)).toBe('unmanaged');
    expect(await evt.response?.text()).toContain(c.stream);
    expect(evt.request).toBe(request);
    expect(h.reports).toEqual(['unmanaged']);
    expect(h.pings.takeAnswered(request)).toBe('unmanaged');
  });

  test.each(unmanaged)(
    '%s: on a host without response it goes out as before, and the schedule ends',
    async (_label, c) => {
      const h = harness({ options: c.options });
      const request = generate(c.url, c.modelID, { headers: c.headers });
      const raw = await request.clone().text();
      const evt = await sendPing(h, c, request, true);
      expect('response' in evt).toBe(false);
      expect(await evt.request.text()).toBe(raw);
      expect(evt.request.headers.has(SENTINEL_HEADER)).toBe(false);
      // Marked as sent first, so the engine does not refund it.
      expect(h.reports).toEqual(['sent', 'unmanaged']);
      expect(h.sent[0]?.info).toMatchObject({ isPing: true, pingPrompt: true });
    }
  );

  test.each(unmanaged)(
    "%s: another caller's generate goes out and keeps the schedule",
    async (_label, c) => {
      const h = harness({ options: c.options });
      const request = generate(c.url, c.modelID, {
        headers: c.headers,
        last: 'Summarize this session',
      });
      const raw = await request.clone().text();
      const evt = await sendPing(h, c, request);
      expect(evt.response).toBeUndefined();
      expect(await evt.request.text()).toBe(raw);
      expect(h.skipped).toEqual([]);
    }
  );

  test('a ping on a path with no known wire goes out on any host, and the schedule ends', async () => {
    for (const legacyHost of [false, true]) {
      const h = harness();
      const request = generate(PING_GEMINI_URL, 'gemini-3');
      const c = { url: PING_GEMINI_URL, providerID: 'google', modelID: 'gemini-3', stream: '' };
      const evt = await sendPing(h, c, request, legacyHost);
      expect(evt.response).toBeUndefined();
      expect(evt.request).toBe(request);
      expect(h.reports).toEqual(['sent', 'unmanaged']);
    }
  });

  test('one that has to be sent is still aligned, though ending the schedule drops the messages', async () => {
    const h = harness({ options: off });
    h.fake.onPingSkipped = () => h.primaryMessages.clear();
    const c: Case = {
      modelID: 'claude-opus-5-5',
      providerID: 'omniroute-anthropic',
      stream: CHAT_STREAM,
      url: PING_CHAT_URL,
    };
    const turn = [{ role: 'user', content: [{ type: 'text', text: 'as the turn sent it' }] }];
    h.primaryMessages.set('ses_a', { keptWarm: false, messages: turn });
    const evt = await sendPing(h, c, generate(c.url, c.modelID), true);
    expect(await messagesOf(evt.request)).toEqual([
      ...turn,
      { role: 'user', content: PING_PROMPT },
    ]);
    expect(h.primaryMessages.size).toBe(0);
  });

  describe("a model the session's latest turn went to, no longer classified as Claude", () => {
    const MESSAGES_URL = 'https://proxy.example/v1/messages';
    const kept = { id: 'combo', providerID: 'omniroute' };
    const c = { url: MESSAGES_URL, providerID: kept.providerID, modelID: kept.id, stream: '' };

    test('its ping on /messages goes out as built, on any host', async () => {
      for (const legacyHost of [false, true]) {
        const h = harness();
        h.fake.keptModel = kept;
        const request = generate(MESSAGES_URL, kept.id);
        const evt = await sendPing(h, c, request, legacyHost);
        expect(evt.response).toBeUndefined();
        expect(evt.request).toBe(request);
        expect(h.reports).toEqual(['sent']);
      }
    });

    test.each(['too-late', 'overtaken'] as const)(
      'its %s ping is answered locally, for that reason only',
      async (verdict) => {
        const h = harness();
        h.fake.keptModel = kept;
        h.fake.verdict = verdict;
        const evt = await sendPing(h, c, generate(MESSAGES_URL, kept.id));
        expect(evt.response?.headers.get(SKIPPED_PING_HEADER)).toBe(verdict);
        // The response hook reports the skip, as for any late or overtaken ping.
        expect(h.reports).toEqual([]);
      }
    );

    test('its late ping goes out on a host that offers no response, or when the verdict fails', async () => {
      const legacy = harness();
      legacy.fake.keptModel = kept;
      legacy.fake.verdict = 'too-late';
      await sendPing(legacy, c, generate(MESSAGES_URL, kept.id), true);
      expect(legacy.reports).toEqual(['sent']);

      const failing = harness();
      failing.fake.keptModel = kept;
      failing.fake.failVerdict = true;
      const evt = await sendPing(failing, c, generate(MESSAGES_URL, kept.id));
      expect(evt.response).toBeUndefined();
      expect(failing.reports).toEqual(['sent']);
    });

    test("another caller's generate made while a late ping is pending goes out", async () => {
      const h = harness();
      h.fake.keptModel = kept;
      h.fake.verdict = 'too-late';
      const request = generate(MESSAGES_URL, kept.id, { last: 'summarise this' });
      const evt = await sendPing(h, c, request);
      expect(evt.response).toBeUndefined();
      expect(evt.request).toBe(request);
    });

    test.each([
      ['a pattern sets it to implicit', MESSAGES_URL, { combo: 'implicit' }],
      [
        'a pattern sets it to openai, which /messages has no rewrite for',
        MESSAGES_URL,
        { combo: 'openai' },
      ],
      ['it is on Chat Completions', PING_CHAT_URL, {}],
      ['it is on Responses', PING_RESPONSES_URL, {}],
    ])('its ping is unmanaged when %s', async (_label, url, patterns) => {
      const h = harness({ options: { cacheProfiles: parseCacheProfiles(patterns) } });
      h.fake.keptModel = kept;
      await sendPing(h, c, generate(url, kept.id));
      expect(h.reports).toEqual(['unmanaged']);
    });

    test('a failing lookup sends the ping', async () => {
      const h = harness();
      h.fake.failKeepingWarm = true;
      const request = generate(MESSAGES_URL, kept.id);
      const evt = await sendPing(h, c, request);
      expect(evt.response).toBeUndefined();
      expect(evt.request).toBe(request);
    });
  });

  test('an Anthropic provider ID on an unknown path is still pinged', async () => {
    const h = harness();
    const c = { url: '', providerID: 'anthropic', modelID: 'claude-sonnet-5-5', stream: '' };
    const evt = await sendPing(h, c, generate('https://proxy.example/v1/claude', c.modelID));
    expect(evt.response).toBeUndefined();
    expect(h.reports).toEqual(['sent']);
  });

  test.each([
    ['Claude on Messages', body, 'anthropic', 'claude-sonnet-5-5'],
    ['Claude on chat', () => generate(PING_CHAT_URL, 'claude-x'), 'omniroute', 'claude-x'],
    ['GPT on chat', () => generate(PING_CHAT_URL, 'gpt-5.6'), 'omniroute', 'gpt-5.6'],
    ['GPT on Responses', () => generate(PING_RESPONSES_URL, 'gpt-5.6'), 'openai', 'gpt-5.6'],
    ['Savant', () => generate(PING_CHAT_URL, 'subq-savant-1.5'), 'omniroute', 'subq-savant-1.5'],
  ])('a managed or kept-warm ping is sent: %s', async (_label, request, providerID, modelID) => {
    const h = harness();
    const c = { url: '', providerID, modelID, stream: '' };
    const evt = await sendPing(h, c, request());
    expect(evt.response).toBeUndefined();
    expect(h.reports).toEqual(['sent']);
  });

  test('a session turn on an unmanaged route changes nothing, even with the ping prompt as its text', async () => {
    const h = harness({ options: off });
    const request = generate(PING_CHAT_URL, 'claude-opus-5-5');
    const evt = await h.duringPing('ses_a', () =>
      h.dispatch(request, { providerID: 'omniroute', modelID: 'claude-opus-5-5' })
    );
    expect(evt.request).toBe(request);
    expect(evt.response).toBeUndefined();
    expect(h.reports).toEqual([]);
  });

  test('a failing engine or a failing answer never fails the request', async () => {
    const c = {
      url: PING_CHAT_URL,
      providerID: 'omniroute',
      modelID: 'claude-opus-5-5',
      stream: '',
    };
    const answered = harness({ options: off });
    answered.fake.failPingSkipped = true;
    const first = await sendPing(answered, c, generate(PING_CHAT_URL, c.modelID));
    expect(first.response?.headers.get(SKIPPED_PING_HEADER)).toBe('unmanaged');

    const sent = harness({ options: off });
    sent.fake.failVerdict = true;
    sent.fake.failRequestSent = true;
    const request = generate(PING_CHAT_URL, c.modelID);
    const second = await sendPing(sent, c, request);
    expect(second.response).toBeUndefined();
    expect(second.request).toBe(request);
    // Failing to mark the ping as sent does not keep the schedule alive.
    expect(sent.reports).toEqual(['sent', 'unmanaged']);
  });
});

describe('createRequestHook pings on another model', () => {
  const claude: Case = {
    url: 'https://proxy.example/v1/messages',
    providerID: 'omniroute',
    modelID: 'claude-opus-5-5',
    stream: 'message_start',
  };
  const pinged: [string, Case][] = [
    ['Claude on Messages', claude],
    [
      'Claude on Chat Completions',
      {
        url: PING_CHAT_URL,
        providerID: 'omniroute',
        modelID: 'claude-opus-5-5',
        stream: CHAT_STREAM,
      },
    ],
    [
      'GPT-5.6 on Responses',
      {
        url: PING_RESPONSES_URL,
        providerID: 'openai',
        modelID: 'gpt-5.6',
        stream: 'response.completed',
      },
    ],
  ];

  function onAnotherModel() {
    const h = harness();
    h.fake.otherModel = true;
    return h;
  }

  test.each(pinged)('%s: answered locally, and the schedule stops', async (_label, c) => {
    const h = onAnotherModel();
    const request = generate(c.url, c.modelID);
    const evt = await sendPing(h, c, request);
    expect(evt.response?.headers.get(SKIPPED_PING_HEADER)).toBe('other-model');
    expect(await evt.response?.text()).toContain(c.stream);
    expect(evt.request).toBe(request);
    expect(h.reports).toEqual(['other-model']);
    expect(h.pings.takeAnswered(request)).toBe('other-model');
  });

  test('on a host without response it is sent once, and the schedule stops', async () => {
    const h = onAnotherModel();
    const evt = await sendPing(h, claude, generate(claude.url, claude.modelID), true);
    expect('response' in evt).toBe(false);
    // Reported as sent first, so the engine does not refund it.
    expect(h.reports).toEqual(['sent', 'other-model']);
    expect(h.sent[0]?.info).toMatchObject({ isPing: true, pingPrompt: true });
  });

  test.each(['too-late', 'overtaken'] as const)(
    'a late or overtaken one is answered for that reason: %s',
    async (verdict) => {
      const h = onAnotherModel();
      h.fake.verdict = verdict;
      const evt = await sendPing(h, claude, generate(claude.url, claude.modelID));
      expect(evt.response?.headers.get(SKIPPED_PING_HEADER)).toBe(verdict);
      expect(h.reports).toEqual([verdict]);
    }
  );

  test("another caller's generate goes out and keeps the schedule", async () => {
    const h = onAnotherModel();
    const request = generate(claude.url, claude.modelID, { last: 'Summarize this session' });
    const evt = await sendPing(h, claude, request);
    expect(evt.response).toBeUndefined();
    expect(h.skipped).toEqual([]);
  });

  test('an unmanaged one stays unmanaged', async () => {
    const h = onAnotherModel();
    const c = { ...claude, modelID: 'kimi-k3' };
    const evt = await sendPing(h, c, generate(c.url, c.modelID));
    expect(evt.response?.headers.get(SKIPPED_PING_HEADER)).toBe('unmanaged');
    expect(h.reports).toEqual(['unmanaged']);
  });

  test('a session turn is never compared', async () => {
    const h = onAnotherModel();
    const evt = await h.duringPing('ses_a', () =>
      h.dispatch(generate(claude.url, claude.modelID), {
        modelID: claude.modelID,
        providerID: claude.providerID,
      })
    );
    expect(evt.response).toBeUndefined();
    expect(h.reports).toEqual(['sent']);
    expect(h.skipped).toEqual([]);
  });

  test('a failing lookup sends the ping', async () => {
    const h = onAnotherModel();
    h.fake.failOtherModel = true;
    const evt = await sendPing(h, claude, generate(claude.url, claude.modelID));
    expect(evt.response).toBeUndefined();
    expect(h.reports).toEqual(['sent']);
  });
});

describe('createRequestHook on openai-chat', () => {
  const CHAT_URL = 'https://omni.example/v1/chat/completions';
  const chatBody = (model: string, extra: Record<string, unknown> = {}) => ({
    model,
    tools: [{ type: 'function', function: { name: 'tool_a' } }],
    messages: [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
      { role: 'user', content: 'again' },
    ],
    ...extra,
  });
  const chatRequest = (value: Record<string, unknown>, headers: Record<string, string> = {}) =>
    new Request(CHAT_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(value),
    });
  const claude = { providerID: 'omniroute', modelID: 'auto/claude-opus-5-5' };
  const deepseek = { providerID: 'omniroute', modelID: 'deepseek/deepseek-v4.1-flash' };

  test('a Claude model without breakpoints is injected, with 1h on the tools in hybrid', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: 'hybrid' });
    const evt = await h.dispatch(chatRequest(chatBody('claude-opus-5-5')), claude);
    const out = (await parsedBodyOf(evt.request)) as { tools: any[] };
    const controls = collectCacheControls(out);
    expect(controls).toHaveLength(3);
    expect(out.tools[0].cache_control.ttl).toBe('1h');
    expect(evt.request.headers.get('anthropic-beta')).toBe(EXTENDED_CACHE_BETA);
    expect(h.sent).toEqual([
      {
        sessionID: 'ses_a',
        info: {
          requestedTtl: '5m',
          isPing: false,
          kind: 'primary',
          split: true,
          model: { providerID: 'omniroute', id: 'auto/claude-opus-5-5' },
        },
      },
    ]);
  });

  test('the kind of each request is reported to the engine', async () => {
    const h = harness();
    await h.dispatch(chatRequest(chatBody('deepseek/deepseek-v4.1-flash')), deepseek);
    await h.dispatch(chatRequest(chatBody('claude-opus-5-5')), { ...claude, kind: 'title' });
    expect(h.sent.map((s) => s.info.kind)).toEqual(['primary', 'title']);
  });

  test('a non-Claude model keeps its body byte for byte and reports a null TTL', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '1h' });
    const raw = JSON.stringify(chatBody('deepseek/deepseek-v4.1-flash'));
    const request = new Request(CHAT_URL, { method: 'POST', body: raw });
    const evt = await h.dispatch(request, deepseek);
    expect(evt.request).toBe(request);
    expect(await evt.request.text()).toBe(raw);
    expect(h.sent).toEqual([
      {
        sessionID: 'ses_a',
        info: {
          requestedTtl: null,
          isPing: false,
          kind: 'primary',
          split: false,
          model: { providerID: 'omniroute', id: 'deepseek/deepseek-v4.1-flash' },
        },
      },
    ]);
    expect(h.primaryMessages.size).toBe(0);
  });

  test('an implicit request carrying the sentinel is stripped but not injected', async () => {
    const h = harness();
    const evt = await h.dispatch(
      chatRequest(chatBody('deepseek/v4'), { [SENTINEL_HEADER]: '1h' }),
      deepseek
    );
    expect(evt.request.headers.has(SENTINEL_HEADER)).toBe(false);
    expect(collectCacheControls(await parsedBodyOf(evt.request))).toHaveLength(0);
    expect(h.sent[0]?.info.requestedTtl).toBeNull();
  });

  test('the built-in check also reads body.model for an alias', async () => {
    const h = harness();
    const evt = await h.dispatch(chatRequest(chatBody('anthropic/claude-opus-5')), {
      providerID: 'omniroute',
      modelID: 'auto/opus-5',
    });
    expect(collectCacheControls(await parsedBodyOf(evt.request)).length).toBeGreaterThan(0);
  });

  test('a learned profile makes an alias explicit, and a user pattern can force it back', async () => {
    const alias = { providerID: 'omniroute', modelID: 'auto/opus-5' };
    const learned = new Map<string, CacheProfileId>([['omniroute/auto/opus-5', 'anthropic']]);

    const h = harness({ profiles: learned });
    const evt = await h.dispatch(chatRequest(chatBody('auto/opus-5')), alias);
    expect(collectCacheControls(await parsedBodyOf(evt.request)).length).toBeGreaterThan(0);

    const forced = harness({
      profiles: learned,
      options: { cacheProfiles: parseCacheProfiles({ opus: 'implicit' }) },
    });
    const untouched = await forced.dispatch(chatRequest(chatBody('auto/opus-5')), alias);
    expect(collectCacheControls(await parsedBodyOf(untouched.request))).toHaveLength(0);
  });

  test('a user pattern makes an unknown model explicit', async () => {
    const h = harness({
      options: { cacheProfiles: parseCacheProfiles({ 'omniroute/mystery': 'anthropic' }) },
    });
    const evt = await h.dispatch(chatRequest(chatBody('mystery-1')), {
      providerID: 'omniroute',
      modelID: 'mystery-1',
    });
    expect(collectCacheControls(await parsedBodyOf(evt.request)).length).toBeGreaterThan(0);
  });

  test('a ping is aligned with the primary request and gets no injected tail', async () => {
    const h = harness();
    const primary = await h.dispatch(chatRequest(chatBody('claude-opus-5-5')), claude);
    const primaryMessages = ((await parsedBodyOf(primary.request)) as any).messages as any[];
    expect(h.primaryMessages.get('ses_a')?.messages).toEqual(primaryMessages);

    const ping = chatRequest({
      ...chatBody('claude-opus-5-5'),
      messages: [
        ...chatBody('claude-opus-5-5').messages.slice(0, 3),
        { role: 'user', content: PING_PROMPT },
      ],
    });
    const evt = await h.duringPing('ses_a', () =>
      h.dispatch(ping, { ...claude, kind: 'generate' })
    );
    const messages = ((await parsedBodyOf(evt.request)) as any).messages as any[];
    expect(messages.slice(0, 3)).toEqual(primaryMessages.slice(0, 3));
    expect(messages[3]).toEqual({ role: 'user', content: PING_PROMPT });
    expect(h.sent.at(-1)?.info.isPing).toBe(true);
  });

  test('one-off title and generate requests are not injected', async () => {
    const h = harness();
    for (const kind of ['title', 'generate'] as const) {
      const evt = await h.dispatch(chatRequest(chatBody('claude-opus-5-5')), { ...claude, kind });
      expect(collectCacheControls(await parsedBodyOf(evt.request))).toHaveLength(0);
    }
  });

  test('a compaction request is injected', async () => {
    const h = harness();
    const evt = await h.dispatch(chatRequest(chatBody('claude-opus-5-5')), {
      ...claude,
      kind: 'compaction',
    });
    expect(collectCacheControls(await parsedBodyOf(evt.request)).length).toBeGreaterThan(0);
  });

  test('a Claude /responses request is observed only: no rewrite, no TTL, no ping alignment', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '1h' });
    const raw = JSON.stringify({
      model: 'claude-opus-5-5',
      instructions: 'You are helpful.',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    });
    const request = new Request('https://omni.example/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: raw,
    });
    const evt = await h.dispatch(request, claude);
    expect(await evt.request.text()).toBe(raw);
    expect(evt.request.headers.has('anthropic-beta')).toBe(false);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.info.requestedTtl).toBeNull();
    expect(h.primaryMessages.has('ses_a')).toBe(false);
  });

  test('with the option off the body is never parsed for classification', async () => {
    const h = harness({ options: { openaiCompatible: false } });
    const request = chatRequest(chatBody('anthropic/claude-opus-5'));
    const spy = spyOn(request, 'clone');
    await h.dispatch(request, { providerID: 'omniroute', modelID: 'auto/opus-5' });
    expect(spy).not.toHaveBeenCalled();
  });

  test('with the option off the request is skipped, or only sentinel-stripped', async () => {
    const h = harness({ options: { openaiCompatible: false } });
    const request = chatRequest(chatBody('claude-opus-5-5'));
    const evt = await h.dispatch(request, claude);
    expect(evt.request).toBe(request);
    expect(h.sent).toHaveLength(0);

    const sentinel = await h.dispatch(
      chatRequest(chatBody('claude-opus-5-5'), { [SENTINEL_HEADER]: '1h' }),
      claude
    );
    expect(sentinel.request.headers.has(SENTINEL_HEADER)).toBe(false);
    expect(collectCacheControls(await parsedBodyOf(sentinel.request))).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });
});

describe('createRequestHook on the Messages wire by model', () => {
  const MESSAGES_URL = 'https://omni.example/v1/messages';
  const messages = (model: string, headers: Record<string, string> = {}) =>
    new Request(MESSAGES_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ ...sampleBody(), model }),
    });
  const deepseek = { providerID: 'some-proxy', modelID: 'deepseek/deepseek-v4.1-flash' };

  test('a non-Claude model under another provider is observed only, at any mode', async () => {
    const results: Record<string, unknown> = {};
    for (const mode of ['5m', '1h', 'hybrid'] as const) {
      const h = harness();
      await h.store.setSession('ses_a', { mode });
      const request = messages(deepseek.modelID);
      const evt = await h.dispatch(request, deepseek);
      results[mode] = {
        passedThrough: evt.request === request,
        sent: h.sent,
        primaryMessages: h.primaryMessages.size,
      };
    }
    const deepseekRef = { providerID: deepseek.providerID, id: deepseek.modelID };
    const unmanaged = {
      passedThrough: true,
      sent: [
        {
          sessionID: 'ses_a',
          info: {
            requestedTtl: null,
            isPing: false,
            kind: 'primary',
            split: false,
            model: deepseekRef,
          },
        },
      ],
      primaryMessages: 0,
    };
    expect(results).toEqual({ '5m': unmanaged, '1h': unmanaged, 'hybrid': unmanaged });
  });

  test('a non-Claude ping candidate is never aligned with the last primary request', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '1h' });
    await h.dispatch(messages(deepseek.modelID), deepseek);
    const ping = messages(deepseek.modelID);
    const evt = await h.duringPing('ses_a', () =>
      h.dispatch(ping, { ...deepseek, kind: 'generate' })
    );
    expect(evt.request).toBe(ping);
    expect(h.sent.map((s) => s.info.requestedTtl)).toEqual([null, null]);
    expect(h.primaryMessages.size).toBe(0);
  });

  test('a non-Claude model with the sentinel only loses the sentinel', async () => {
    const h = harness();
    const evt = await h.dispatch(messages(deepseek.modelID, { [SENTINEL_HEADER]: '1h' }), deepseek);
    expect(evt.request.headers.has(SENTINEL_HEADER)).toBe(false);
    expect(evt.request.headers.get('anthropic-beta') ?? '').not.toContain(EXTENDED_CACHE_BETA);
    expect(await parsedBodyOf(evt.request)).toEqual({ ...sampleBody(), model: deepseek.modelID });
    expect(h.sent[0]?.info.requestedTtl).toBeNull();
  });

  test("Claude under another provider gets the session's TTL and the beta header, with the option on or off", async () => {
    const results: Record<string, unknown> = {};
    for (const openaiCompatible of [false, true]) {
      const h = harness({ options: { openaiCompatible } });
      await h.store.setSession('ses_a', { mode: '1h' });
      const evt = await h.dispatch(messages('claude-haiku-5-5'), {
        providerID: 'some-proxy',
        modelID: 'claude-haiku-5-5',
      });
      const controls = collectCacheControls(await parsedBodyOf(evt.request));
      results[`openaiCompatible=${openaiCompatible}`] = {
        hasControls: controls.length > 0,
        ttls: [...new Set(controls.map((cc) => cc.ttl))],
        beta: evt.request.headers.get('anthropic-beta')?.includes(EXTENDED_CACHE_BETA),
        requestedTtl: h.sent[0]?.info.requestedTtl,
        primaryMessages: h.primaryMessages.size,
      };
    }
    const rewritten = {
      hasControls: true,
      ttls: ['1h'],
      beta: true,
      requestedTtl: '1h',
      primaryMessages: 1,
    };
    expect(results).toEqual({
      'openaiCompatible=false': rewritten,
      'openaiCompatible=true': rewritten,
    });
  });

  test('an alias is classified from body.model, a pattern, or a learned profile', async () => {
    const alias = { providerID: 'some-proxy', modelID: 'auto/fast' };
    const viaBody = harness({ options: { openaiCompatible: false } });
    await viaBody.store.setSession('ses_a', { mode: '1h' });
    await viaBody.dispatch(messages('anthropic/claude-x'), alias);
    const viaPattern = harness({
      options: { cacheProfiles: parseCacheProfiles({ 'auto/fast': 'anthropic' }) },
    });
    await viaPattern.store.setSession('ses_a', { mode: '1h' });
    await viaPattern.dispatch(messages('auto/fast'), alias);
    const learned = harness({
      profiles: new Map([['some-proxy/auto/fast', 'anthropic' as const]]),
    });
    await learned.store.setSession('ses_a', { mode: '1h' });
    await learned.dispatch(messages('auto/fast'), alias);
    const unknown = harness();
    await unknown.store.setSession('ses_a', { mode: '1h' });
    await unknown.dispatch(messages('auto/fast'), alias);
    expect(
      [viaBody, viaPattern, learned, unknown].map((h) => h.sent[0]?.info.requestedTtl)
    ).toEqual(['1h', '1h', '1h', null]);
  });

  test('a learned openai profile on the Messages wire is observed only', async () => {
    const gpt = { providerID: 'some-proxy', modelID: 'gpt-6-luna' };
    const h = harness({ profiles: new Map([['some-proxy/gpt-6-luna', 'openai' as const]]) });
    await h.store.setSession('ses_a', { mode: '1h' });
    const request = messages(gpt.modelID);
    const evt = await h.dispatch(request, gpt);
    expect(evt.request).toBe(request);
    expect(h.sent[0]?.info.requestedTtl).toBeNull();
  });

  test('the anthropic provider keeps its rewrite for any model name', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '1h' });
    const evt = await h.dispatch(messages('m'), { providerID: 'anthropic', modelID: 'm' });
    const controls = collectCacheControls(await parsedBodyOf(evt.request));
    expect(controls.length).toBeGreaterThan(0);
    for (const cc of controls) expect(cc.ttl).toBe('1h');
    expect(evt.request.headers.get('anthropic-beta')).toContain(EXTENDED_CACHE_BETA);
    expect(h.sent[0]?.info.requestedTtl).toBe('1h');
    expect(h.primaryMessages.size).toBe(1);
  });
});

describe('createRequestHook with the real keepalive engine', () => {
  const url = 'https://omni.example/v1/chat/completions';
  const chat = (model: string) =>
    new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: 'You are helpful.' },
          { role: 'user', content: 'hello' },
        ],
      }),
    });
  const usage: CacheUsage = {
    inputTokens: 100,
    cacheReadTokens: 70_000,
    cacheWriteTokens: 0,
    outputTokens: 0,
    write5mTokens: undefined,
    write30mTokens: undefined,
    write12hTokens: undefined,
    write1hTokens: undefined,
  };

  function real() {
    const { kv } = memoryKv();
    const store = new SettingsStore(kv, {});
    const engine = new KeepaliveEngine({
      now: () => 0,
      setTimer: () => 0,
      clearTimer: () => {},
      ping: async () => {},
      settings: async () => ({ ...BUILTIN_DEFAULTS, keepalive: true }),
      isChild: async () => false,
      onChange: () => {},
    });
    const options: PluginOptions = {
      openaiCompatible: true,
      modelsDevPrices: false,
      respectOpenCodeTtl: false,
      cacheProfiles: [],
    };
    const hook = createRequestHook({
      answeredElsewhere: new WeakSet(),
      cachingOff: new WeakSet(),
      store,
      engine,
      pings: new PingTracker(),
      options,
      profiles: { get: () => undefined },
      primaryMessages: new Map(),
    });
    const send = (kind: HttpRequestEvent['kind'], id: string) =>
      hook({ sessionID: 'ses_a', kind, model: { providerID: 'omniroute', id }, request: chat(id) });
    const sendMessages = (providerID: string, id: string) =>
      hook({
        sessionID: 'ses_a',
        kind: 'primary',
        model: { providerID, id },
        request: new Request('https://omni.example/v1/messages', {
          method: 'POST',
          body: JSON.stringify({ ...sampleBody(), model: id }),
        }),
      });
    const respond = async () => {
      await engine.responseObserved('ses_a', { usage, ok: true, isPing: false, kind: 'primary' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      return engine.snapshot('ses_a');
    };
    return { send, sendMessages, respond };
  }

  test('a non-Claude model on the Messages wire under another provider never schedules a ping', async () => {
    const h = real();
    await h.sendMessages('some-proxy', 'deepseek/deepseek-v4.1-flash');
    expect(await h.respond()).toMatchObject({ skipReason: 'implicit', nextPingAt: null });
  });

  test('Claude on the Messages wire under another provider schedules a ping', async () => {
    const h = real();
    await h.sendMessages('some-proxy', 'claude-haiku-5-5');
    const snapshot = await h.respond();
    expect(snapshot.skipReason).toBeNull();
    expect(snapshot.nextPingAt).not.toBeNull();
  });

  test.each(['title', 'generate'] as const)(
    'a Claude %s request after a GPT primary request never schedules a ping',
    async (kind) => {
      const h = real();
      await h.send('primary', 'openai/gpt-5.5');
      await h.send(kind, 'anthropic/claude-haiku-5.5');
      expect(await h.respond()).toMatchObject({ skipReason: 'implicit', nextPingAt: null });
    }
  );

  test.each(['title', 'generate'] as const)(
    'a GPT %s request after a Claude primary request still schedules a ping',
    async (kind) => {
      const h = real();
      await h.send('primary', 'anthropic/claude-sonnet-5.5');
      await h.send(kind, 'openai/gpt-5-mini');
      const snapshot = await h.respond();
      expect(snapshot.skipReason).toBeNull();
      expect(snapshot.nextPingAt).not.toBeNull();
    }
  );
});

describe('createRequestHook with the openai profile', () => {
  const CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
  const RESPONSES_URL = 'https://openrouter.ai/api/v1/responses';
  const LONG = { mode: 'explicit', ttl: '12h' };
  const gpt = { providerID: 'openrouter', modelID: 'openai/gpt-6-luna' };
  const chatMessages = () => [
    { role: 'system', content: 'You are helpful.' },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' },
    { role: 'user', content: 'again' },
  ];
  const chatBody = () => ({ model: 'openai/gpt-6-luna', messages: chatMessages() });
  const post = (
    url: string,
    value: Record<string, unknown>,
    headers: Record<string, string> = {}
  ) =>
    new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(value),
    });
  const marked = (text: string) => [{ type: 'text', text, prompt_cache_breakpoint: LONG }];

  test('5m sends the body as is and keeps the automatic 30m warm', async () => {
    const h = harness();
    const request = post(CHAT_URL, chatBody());
    const evt = await h.dispatch(request, gpt);
    expect(evt.request).toBe(request);
    expect(h.sent).toEqual([
      {
        sessionID: 'ses_a',
        info: {
          requestedTtl: '30m',
          isPing: false,
          kind: 'primary',
          split: false,
          model: { providerID: 'openrouter', id: 'openai/gpt-6-luna' },
        },
      },
    ]);
    expect(h.primaryMessages.get('ses_a')?.messages).toEqual(chatMessages());
  });

  test('1h puts a 12h breakpoint on the last user text and no cache options or beta header', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '1h' });
    const evt = await h.dispatch(post(CHAT_URL, chatBody()), gpt);
    const messages = chatMessages();
    messages[3].content = marked('again') as never;
    expect(await parsedBodyOf(evt.request)).toEqual({ model: 'openai/gpt-6-luna', messages });
    expect(evt.request.headers.get('anthropic-beta')).toBeNull();
    expect(h.sent[0]?.info.requestedTtl).toBe('12h');
    expect(h.primaryMessages.get('ses_a')?.messages).toEqual(messages);
  });

  test('hybrid puts the 12h breakpoint on the system prefix', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: 'hybrid' });
    const evt = await h.dispatch(post(CHAT_URL, chatBody()), gpt);
    const messages = chatMessages();
    messages[0].content = marked('You are helpful.') as never;
    expect(await parsedBodyOf(evt.request)).toEqual({ model: 'openai/gpt-6-luna', messages });
    expect(evt.request.headers.get('anthropic-beta')).toBeNull();
    expect(h.sent[0]?.info.requestedTtl).toBe('30m');
    expect(h.sent[0]?.info).toMatchObject({
      split: true,
      model: { providerID: 'openrouter', id: 'openai/gpt-6-luna' },
    });
  });

  test('a title request caches nothing: explicit mode, no breakpoint', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '1h' });
    const evt = await h.dispatch(post(CHAT_URL, chatBody()), { ...gpt, kind: 'title' });
    expect(await parsedBodyOf(evt.request)).toEqual({
      ...chatBody(),
      prompt_cache_options: { mode: 'explicit' },
    });
  });

  test('a generate sent with caching off is marked and not reported to the engine', async () => {
    const h = harness();
    const evt = await h.dispatch(post(CHAT_URL, chatBody()), { ...gpt, kind: 'generate' });
    expect(h.sent).toEqual([]);
    expect(h.cachingOff.has(evt.request)).toBe(true);
  });

  test.each([
    ['an input list', [{ content: [{ text: 'hi', type: 'input_text' }], role: 'user' }]],
    ['a plain input string', 'hi'],
  ])('so is one on the Responses wire with %s', async (_label, input) => {
    const h = harness();
    const request = post(RESPONSES_URL, { input, model: 'openai/gpt-6-luna' });
    const evt = await h.dispatch(request, { ...gpt, kind: 'generate' });
    expect(h.sent).toEqual([]);
    expect(h.cachingOff.has(evt.request)).toBe(true);
  });

  test('a generate that had caching off already is not reported either', async () => {
    const h = harness();
    const request = post(CHAT_URL, { ...chatBody(), prompt_cache_options: { mode: 'explicit' } });
    const evt = await h.dispatch(request, { ...gpt, kind: 'generate' });
    expect(evt.request).toBe(request);
    expect(h.sent).toEqual([]);
    expect(h.cachingOff.has(request)).toBe(true);
  });

  describe('with caching already off in the body, still reported and not marked', () => {
    const uncached = (model = 'openai/gpt-6-luna') =>
      post(CHAT_URL, { ...chatBody(), model, prompt_cache_options: { mode: 'explicit' } });

    test.each(['primary', 'compaction'] as const)('a %s', async (kind) => {
      const h = harness();
      const evt = await h.dispatch(uncached(), { ...gpt, kind });
      expect(h.sent.map(({ info }) => info.kind)).toEqual([kind]);
      expect(h.cachingOff.has(evt.request)).toBe(false);
    });

    test('a ping', async () => {
      const h = harness();
      const evt = await h.duringPing('ses_a', () =>
        h.dispatch(uncached(), { ...gpt, kind: 'generate' })
      );
      expect(h.sent.map(({ info }) => info.isPing)).toEqual([true]);
      expect(h.cachingOff.has(evt.request)).toBe(false);
    });

    test('a generate on a model of another profile', async () => {
      const h = harness();
      const modelID = 'anthropic/claude-sonnet-5.5';
      const evt = await h.dispatch(uncached(modelID), { ...gpt, kind: 'generate', modelID });
      expect(h.sent.map(({ info }) => info.kind)).toEqual(['generate']);
      expect(h.cachingOff.has(evt.request)).toBe(false);
    });
  });

  test('a ping is aligned with the primary and otherwise untouched', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '1h' });
    const primary = await h.dispatch(post(CHAT_URL, chatBody()), gpt);
    const stored = ((await parsedBodyOf(primary.request)) as { messages: unknown[] }).messages;

    const pingMessages = [
      ...chatMessages(),
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: PING_PROMPT },
    ];
    const ping = await h.duringPing('ses_a', () =>
      h.dispatch(post(CHAT_URL, { model: 'openai/gpt-6-luna', messages: pingMessages }), {
        ...gpt,
        kind: 'generate',
      })
    );
    expect(await parsedBodyOf(ping.request)).toEqual({
      model: 'openai/gpt-6-luna',
      messages: [...stored, pingMessages[4], pingMessages[5]],
    });
    expect(h.sent[1]?.info).toEqual({
      requestedTtl: '12h',
      isPing: true,
      pingPrompt: true,
      kind: 'generate',
      split: false,
      model: { providerID: 'openrouter', id: 'openai/gpt-6-luna' },
    });
  });

  test('on the Responses wire 1h marks the last input_text', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '1h' });
    const input = () => [
      { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { role: 'assistant', content: [{ type: 'output_text', text: 'hi' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'again' }] },
    ];
    const evt = await h.dispatch(
      post(RESPONSES_URL, {
        model: 'openai/gpt-6-luna',
        instructions: 'Be brief.',
        input: input(),
      }),
      gpt
    );
    const expected = input();
    expected[2].content = [
      { type: 'input_text', text: 'again', prompt_cache_breakpoint: LONG },
    ] as never;
    expect(await parsedBodyOf(evt.request)).toEqual({
      model: 'openai/gpt-6-luna',
      instructions: 'Be brief.',
      input: expected,
    });
    expect(h.sent[0]?.info.requestedTtl).toBe('12h');
    expect(h.primaryMessages.get('ses_a')?.messages).toEqual(expected);
  });

  test('on the Responses wire hybrid marks the leading developer system prompt', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: 'hybrid' });
    const input = () => [
      { type: 'message', role: 'developer', content: 'Be brief.' },
      { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
    ];
    const evt = await h.dispatch(
      post(RESPONSES_URL, { model: 'openai/gpt-6.2-sol', input: input() }),
      gpt
    );
    const expected = input();
    expected[0].content = [
      { type: 'input_text', text: 'Be brief.', prompt_cache_breakpoint: LONG },
    ] as never;
    expect(await parsedBodyOf(evt.request)).toEqual({
      model: 'openai/gpt-6.2-sol',
      input: expected,
    });
    expect(h.sent[0]?.info.requestedTtl).toBe('30m');
    expect(h.primaryMessages.get('ses_a')?.messages).toEqual(expected);
  });

  test("a -1h variant's sentinel gives the 12h breakpoint and is stripped", async () => {
    const h = harness();
    const evt = await h.dispatch(post(CHAT_URL, chatBody(), { [SENTINEL_HEADER]: '1h' }), gpt);
    expect(evt.request.headers.has(SENTINEL_HEADER)).toBe(false);
    const messages = chatMessages();
    messages[3].content = marked('again') as never;
    expect(await parsedBodyOf(evt.request)).toEqual({ model: 'openai/gpt-6-luna', messages });
    expect(h.sent[0]?.info.requestedTtl).toBe('12h');
  });

  test('with the option off a GPT request is left alone', async () => {
    const h = harness({ options: { openaiCompatible: false } });
    await h.store.setSession('ses_a', { mode: '1h' });
    const request = post(CHAT_URL, chatBody());
    const evt = await h.dispatch(request, gpt);
    expect(evt.request).toBe(request);
    expect(h.sent).toEqual([]);
  });

  test('with the option off a sentinel GPT request is stripped and never gets OpenAI cache fields', async () => {
    const h = harness({ options: { openaiCompatible: false } });
    const evt = await h.dispatch(post(CHAT_URL, chatBody(), { [SENTINEL_HEADER]: '1h' }), gpt);
    expect(evt.request.headers.has(SENTINEL_HEADER)).toBe(false);
    expect(await parsedBodyOf(evt.request)).toEqual(chatBody());
  });
});

describe('createRequestHook rewrite failures', () => {
  test('a throwing profile rewrite sends the request unchanged', async () => {
    const spy = spyOn(openaiProfile, 'rewrite').mockImplementation(() => {
      throw new Error('boom');
    });
    try {
      const h = harness();
      await h.store.setSession('ses_a', { mode: '1h' });
      const request = new Request('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'openai/gpt-6-luna',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      const evt = await h.dispatch(request, {
        providerID: 'openrouter',
        modelID: 'openai/gpt-6-luna',
      });
      expect(evt.request).toBe(request);
      expect(h.sent[0]?.info.requestedTtl).toBe('12h');
    } finally {
      spy.mockRestore();
    }
  });

  test('a generate whose rewrite threw went out with caching on, so it is reported', async () => {
    const rewrite = spyOn(openaiProfile, 'rewrite').mockImplementation(() => {
      throw new Error('boom');
    });
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const h = harness();
      const request = new Request('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'openai/gpt-6-luna',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      await h.dispatch(request, {
        kind: 'generate',
        modelID: 'openai/gpt-6-luna',
        providerID: 'openrouter',
      });
      expect(h.sent.map(({ info }) => info.kind)).toEqual(['generate']);
      expect(h.cachingOff.has(request)).toBe(false);
    } finally {
      rewrite.mockRestore();
      warn.mockRestore();
    }
  });

  test('a throwing rewrite is reported, since nothing else would show it', async () => {
    const failure = new Error('boom');
    const rewrite = spyOn(openaiProfile, 'rewrite').mockImplementation(() => {
      throw failure;
    });
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const h = harness();
      await h.store.setSession('ses_a', { mode: '1h' });
      await h.dispatch(
        new Request('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          body: JSON.stringify({
            model: 'openai/gpt-6-luna',
            messages: [{ role: 'user', content: 'hi' }],
          }),
        }),
        { providerID: 'openrouter', modelID: 'openai/gpt-6-luna' }
      );

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.join(' ')).toContain('opencode-cache-manager');
      expect(warn.mock.calls[0]).toContain(failure);
    } finally {
      rewrite.mockRestore();
      warn.mockRestore();
    }
  });
});

describe('debug log', () => {
  const googleUrl = 'https://generativelanguage.googleapis.com/v1/models/gemini:generate';
  const trace = useDebugTrace();

  test('a request no profile applies to logs request.unhandled', async () => {
    const h = harness();
    const request = new Request(googleUrl, { method: 'POST', body: '{}' });

    const evt = await h.dispatch(request, {
      kind: 'generate',
      modelID: 'gemini-3',
      providerID: 'google',
    });

    expect(evt.request).toBe(request);
    expect(trace.events()).toHaveLength(1);
    expect(trace.events()[0]).toMatchObject({
      anthropicProvider: false,
      classified: null,
      ev: 'request.unhandled',
      hasSentinel: false,
      kind: 'generate',
      model: 'gemini-3',
      provider: 'google',
      sessionID: 'ses_a',
      url: googleUrl,
      wire: null,
    });
  });

  test('request.unhandled names the wire and profile of a known wire with the option off', async () => {
    const h = harness({ options: { openaiCompatible: false } });

    await h.dispatch(
      new Request('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        body: '{}',
      }),
      { modelID: 'openai/gpt-6-luna', providerID: 'openrouter' }
    );

    expect(trace.events()[0]).toMatchObject({
      classified: 'openai',
      ev: 'request.unhandled',
      wire: 'openai-chat',
    });
  });

  test('a handled request logs request.hook', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: '1h' });

    await h.dispatch(body());

    const hook = trace.events().find(({ ev }) => ev === 'request.hook');
    expect(hook).toMatchObject({
      beta: EXTENDED_CACHE_BETA,
      inject: false,
      isPing: false,
      kind: 'primary',
      mode: '1h',
      model: 'claude-sonnet-5-5',
      observed: true,
      profile: 'anthropic',
      provider: 'anthropic',
      rewrites: true,
      rewritten: true,
      sessionID: 'ses_a',
      url: 'https://api.anthropic.com/v1/messages',
    });
    expect(trace.events().some(({ ev }) => ev === 'request.unhandled')).toBe(false);
  });

  test('a query string never reaches the file', async () => {
    const url = 'https://api.anthropic.com/v1/messages?key=SECRET';
    const h = harness();

    await h.dispatch(new Request(url, { method: 'POST', body: JSON.stringify(sampleBody()) }));
    await h.dispatch(new Request(url), { modelID: 'gemini-3', providerID: 'google' });

    const logged = trace.events().map(({ ev }) => ev);
    expect(logged).toContain('request.hook');
    expect(logged).toContain('request.unhandled');
    const text = trace.text();
    expect(text).not.toContain('SECRET');
    expect(text).toContain('/v1/messages');
  });

  test('a request body never reaches the file', async () => {
    configureDebugLog({ bodies: true, path: trace.path });
    const canary = 'CANARY-request-body';
    const h = harness();

    await h.dispatch(
      body({
        ...sampleBody(),
        messages: [userText(canary)],
        system: [{ type: 'text', text: canary }],
      })
    );

    const text = trace.text();
    expect(text).toContain('request.hook');
    expect(text).not.toContain(canary);
  });

  test('a request is rewritten the same with logging on and off', async () => {
    const send = async () => {
      const h = harness();
      await h.store.setSession('ses_a', { mode: 'hybrid' });
      const evt = await h.dispatch(body());
      return {
        headers: [...evt.request.headers.entries()],
        text: await evt.request.clone().text(),
      };
    };

    const on = await send();
    expect(existsSync(trace.path)).toBe(true);
    rmSync(trace.path);
    configureDebugLog(undefined);
    const off = await send();

    expect(existsSync(trace.path)).toBe(false);
    expect(off).toEqual(on);
  });
});

describe('createRequestHook with respectOpenCodeTtl', () => {
  const trace = useDebugTrace();
  const on = { options: { respectOpenCodeTtl: true } };
  const modeSourceOf = () =>
    trace.events().find((event) => event.ev === 'request.hook')?.modeSource;
  const withTtl = (value: Record<string, unknown>, ttl: string) => {
    for (const cc of collectCacheControls(value)) cc.ttl = ttl;
    return value;
  };
  const ttlsOf = async (request: Request) =>
    collectCacheControls(await parsedBodyOf(request)).map((cc) => cc.ttl);
  const CHAT_URL = 'https://omni.example/v1/chat/completions';
  const chatBody = (extra: Record<string, unknown> = {}) => ({
    model: 'claude-opus-5-5',
    tools: [{ type: 'function', function: { name: 'tool_a' } }],
    messages: [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
      { role: 'user', content: 'again' },
    ],
    ...extra,
  });
  const chatRequest = (value: Record<string, unknown>) =>
    new Request(CHAT_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(value),
    });
  const claude = { providerID: 'omniroute', modelID: 'auto/claude-opus-5-5' };

  test('off by default: a 1h ttl from OpenCode is stripped in 5m mode', async () => {
    const h = harness();
    const evt = await h.dispatch(body(withTtl(sampleBody(), '1h')));
    for (const cc of collectCacheControls(await parsedBodyOf(evt.request))) {
      expect('ttl' in cc).toBe(false);
    }
    expect(evt.request.headers.get('anthropic-beta')).toBeNull();
  });

  test('on: a 1h ttl from OpenCode is kept and gets the beta header', async () => {
    const h = harness(on);
    const evt = await h.dispatch(body(withTtl(sampleBody(), '1h')));
    const ttls = await ttlsOf(evt.request);
    expect(ttls.length).toBeGreaterThan(0);
    expect(ttls.every((ttl) => ttl === '1h')).toBe(true);
    expect(evt.request.headers.get('anthropic-beta')).toBe(EXTENDED_CACHE_BETA);
    expect(h.sent[0]?.info.requestedTtl).toBe('1h');
  });

  test('modeSource is opencode when the ttl from OpenCode is used', async () => {
    await harness(on).dispatch(body(withTtl(sampleBody(), '1h')));
    expect(modeSourceOf()).toBe('opencode');
  });

  test('modeSource is plugin when the option is off', async () => {
    await harness().dispatch(body(withTtl(sampleBody(), '1h')));
    expect(modeSourceOf()).toBe('plugin');
  });

  test('modeSource is header when a valid x-cache-ttl header decides', async () => {
    const request = makeRequest(JSON.stringify(withTtl(sampleBody(), '1h')), {
      [SENTINEL_HEADER]: 'hybrid',
    });
    await harness(on).dispatch(request);
    const logged = trace.events().find((event) => event.ev === 'request.hook');
    expect(logged?.modeSource).toBe('header');
    expect(logged?.mode).toBe('hybrid');
  });

  test('on: an invalid x-cache-ttl header leaves the ttl from OpenCode in charge', async () => {
    const h = harness(on);
    const request = makeRequest(JSON.stringify(withTtl(sampleBody(), '1h')), {
      [SENTINEL_HEADER]: '12h',
    });
    const evt = await h.dispatch(request);
    const ttls = await ttlsOf(evt.request);
    expect(ttls.length).toBeGreaterThan(0);
    expect(ttls.every((ttl) => ttl === '1h')).toBe(true);
    expect(modeSourceOf()).toBe('opencode');
    expect(evt.request.headers.has(SENTINEL_HEADER)).toBe(false);
  });

  test('on: a Messages-wire model the plugin only observes is left untouched', async () => {
    const h = harness(on);
    const modelID = 'deepseek/deepseek-v4.1-flash';
    const request = body(withTtl({ ...sampleBody(), model: modelID }, '1h'));
    const evt = await h.dispatch(request, { providerID: 'omniroute', modelID });
    expect(evt.request).toBe(request);
  });

  test('on: OpenCode beats the stored global mode', async () => {
    const h = harness(on);
    await h.store.setGlobal({ mode: 'hybrid' });
    const evt = await h.dispatch(body(withTtl(sampleBody(), '1h')));
    const ttls = await ttlsOf(evt.request);
    expect(ttls.every((ttl) => ttl === '1h')).toBe(true);
    expect(h.sent[0]?.info.split).toBe(false);
  });

  test('on: a session mode beats OpenCode', async () => {
    const h = harness(on);
    await h.store.setSession('ses_a', { mode: '5m' });
    const evt = await h.dispatch(body(withTtl(sampleBody(), '1h')));
    for (const cc of collectCacheControls(await parsedBodyOf(evt.request))) {
      expect('ttl' in cc).toBe(false);
    }
  });

  test('on: the x-cache-ttl header beats OpenCode', async () => {
    const h = harness(on);
    const request = makeRequest(JSON.stringify(withTtl(sampleBody(), '1h')), {
      [SENTINEL_HEADER]: '5m',
    });
    const evt = await h.dispatch(request);
    for (const cc of collectCacheControls(await parsedBodyOf(evt.request))) {
      expect('ttl' in cc).toBe(false);
    }
    expect(evt.request.headers.has(SENTINEL_HEADER)).toBe(false);
  });

  test('on: after resetSession OpenCode applies again', async () => {
    const h = harness(on);
    await h.store.setSession('ses_a', { mode: '5m' });
    const first = await h.dispatch(body(withTtl(sampleBody(), '1h')));
    expect((await ttlsOf(first.request)).includes('1h')).toBe(false);
    await h.store.resetSession('ses_a');
    const second = await h.dispatch(body(withTtl(sampleBody(), '1h')));
    const ttls = await ttlsOf(second.request);
    expect(ttls.every((ttl) => ttl === '1h')).toBe(true);
  });

  test('on: a body with no ttl follows the plugin mode', async () => {
    const h = harness(on);
    await h.store.setGlobal({ mode: '1h' });
    const evt = await h.dispatch(body());
    const ttls = await ttlsOf(evt.request);
    expect(ttls.every((ttl) => ttl === '1h')).toBe(true);
  });

  test('on: a partly-set ttl follows the plugin mode', async () => {
    const h = harness(on);
    const value = withTtl(sampleBody(), '1h');
    delete collectCacheControls(value)[0]?.ttl;
    const evt = await h.dispatch(body(value));
    for (const cc of collectCacheControls(await parsedBodyOf(evt.request))) {
      expect('ttl' in cc).toBe(false);
    }
  });

  test('on: an unsupported ttl follows the plugin mode', async () => {
    const h = harness(on);
    const evt = await h.dispatch(body(withTtl(sampleBody(), '30m')));
    for (const cc of collectCacheControls(await parsedBodyOf(evt.request))) {
      expect('ttl' in cc).toBe(false);
    }
  });

  test('on: a ping resolves like its primary', async () => {
    const h = harness(on);
    await h.dispatch(body(withTtl(sampleBody(), '1h')));
    const pingBody = sampleBody();
    pingBody.messages = [userText('hello'), userText(PING_PROMPT)];
    withTtl(pingBody, '1h');
    const ping = await h.duringPing('ses_a', () =>
      h.dispatch(body(pingBody), { kind: 'generate' })
    );
    expect(h.sent.map((entry) => entry.info.requestedTtl)).toEqual(['1h', '1h']);
    const ttls = await ttlsOf(ping.request);
    expect(ttls.length).toBeGreaterThan(0);
    expect(ttls.every((ttl) => ttl === '1h')).toBe(true);
  });

  test('on: chat-wire Claude without breakpoints is injected at the plugin mode', async () => {
    const h = harness(on);
    await h.store.setGlobal({ mode: 'hybrid' });
    const evt = await h.dispatch(chatRequest(chatBody()), claude);
    const out = (await parsedBodyOf(evt.request)) as { tools: any[] };
    expect(collectCacheControls(out)).toHaveLength(3);
    expect(out.tools[0].cache_control.ttl).toBe('1h');
    expect(evt.request.headers.get('anthropic-beta')).toBe(EXTENDED_CACHE_BETA);
    expect(h.sent[0]?.info.split).toBe(true);
  });

  test('on: chat-wire Claude with 1h breakpoints from OpenCode keeps 1h', async () => {
    const h = harness(on);
    const marked = chatBody({
      messages: [
        {
          role: 'system',
          content: [{ type: 'text', text: 'sys', cache_control: ephemeral({ ttl: '1h' }) }],
        },
        { role: 'user', content: 'hello' },
        {
          role: 'user',
          content: [{ type: 'text', text: 'again', cache_control: ephemeral({ ttl: '1h' }) }],
        },
      ],
    });
    const evt = await h.dispatch(chatRequest(marked), claude);
    const ttls = await ttlsOf(evt.request);
    expect(ttls.length).toBeGreaterThan(0);
    expect(ttls.every((ttl) => ttl === '1h')).toBe(true);
    expect(h.sent[0]?.info.requestedTtl).toBe('1h');
  });

  test('on: the openai profile is unaffected', async () => {
    const gpt = { providerID: 'openrouter', modelID: 'openai/gpt-6-luna' };
    const gptBody = {
      model: 'openai/gpt-6-luna',
      prompt_cache_options: { ttl: '12h' },
      messages: [
        {
          role: 'system',
          content: [
            { type: 'text', text: 'You are helpful.', cache_control: ephemeral({ ttl: '1h' }) },
          ],
        },
        { role: 'user', content: 'hello' },
      ],
    };
    const url = 'https://openrouter.ai/api/v1/chat/completions';
    const make = () =>
      new Request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(gptBody),
      });
    const off = await harness().dispatch(make(), gpt);
    const enabled = await harness(on).dispatch(make(), gpt);
    expect(await parsedBodyOf(enabled.request)).toEqual(await parsedBodyOf(off.request));
  });

  test('on: an unparseable body goes out as with the option off', async () => {
    const off = await harness().dispatch(makeRequest('not json'));
    const evt = await harness(on).dispatch(makeRequest('not json'));
    expect(await evt.request.text()).toBe(await off.request.text());
    expect(evt.request.headers.get('anthropic-beta')).toBe(
      off.request.headers.get('anthropic-beta')
    );
  });
});

describe('createRequestHook on kept-warm models', () => {
  const CHAT_URL = 'https://omni.example/v1/chat/completions';
  const savant = { providerID: 'omniroute', modelID: 'subq-savant-1.5' };
  const SAVANT_REF = { providerID: 'omniroute', id: 'subq-savant-1.5' };
  const chat = (model: string, last = 'again') => ({
    model,
    tools: [{ type: 'function', function: { name: 'tool_a' } }],
    messages: [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
      { role: 'user', content: last },
    ],
  });
  const post = (raw: string, headers: Record<string, string> = {}, url = CHAT_URL) =>
    new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: raw,
    });
  const keptWarmInfo: RequestInfo = {
    requestedTtl: '30m',
    keptWarm: { by: 'savant', wire: 'openai-chat' },
    isPing: false,
    kind: 'primary',
    split: false,
    model: SAVANT_REF,
  };

  test('a Savant chat turn leaves with a byte-identical body and no added headers', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: 'hybrid' });
    const raw = JSON.stringify(chat('subq-savant-1.5'), null, 1);
    const request = post(raw);
    const headers = [...request.headers];

    const evt = await h.dispatch(request, savant);

    expect(await evt.request.text()).toBe(raw);
    expect([...evt.request.headers]).toEqual(headers);
  });

  test('a Savant turn is reported on an estimated 30m, not split in hybrid', async () => {
    const h = harness();
    await h.store.setSession('ses_a', { mode: 'hybrid' });

    await h.dispatch(post(JSON.stringify(chat('subq-savant-1.5'))), savant);

    expect(h.sent).toEqual([{ sessionID: 'ses_a', info: keptWarmInfo }]);
  });

  test.each([
    ['anthropic-messages', 'https://omni.example/v1/messages'],
    ['openai-chat', CHAT_URL],
    ['openai-responses', 'https://omni.example/v1/responses'],
  ])("a keepWarm entry's turn is reported with its wire, %s", async (wire, url) => {
    const h = harness({
      options: { cacheProfiles: parseCacheProfiles({ kimi: { keepWarm: '1h' } }) },
    });

    await h.dispatch(post(JSON.stringify({ model: 'kimi-k3' }), {}, url), {
      providerID: 'omniroute',
      modelID: 'kimi-k3',
    });

    expect(h.sent[0]?.info).toMatchObject({ keptWarm: { by: 'entry', wire }, requestedTtl: '1h' });
  });

  test('a Claude turn is not reported as kept warm', async () => {
    const h = harness();

    await h.dispatch(post(JSON.stringify(chat('claude-opus-5-5'))), {
      providerID: 'omniroute',
      modelID: 'claude-opus-5-5',
    });

    expect(h.sent[0]?.info.keptWarm).toBeUndefined();
  });

  test('x-cache-ttl is the only thing removed, and the TTL stays 30m', async () => {
    const h = harness();
    const raw = JSON.stringify(chat('subq-savant-1.5'), null, 1);
    const request = post(raw, { [SENTINEL_HEADER]: '1h' });
    const headers = [...request.headers].filter(([name]) => name !== SENTINEL_HEADER);

    const evt = await h.dispatch(request, savant);

    expect(await evt.request.text()).toBe(raw);
    expect([...evt.request.headers]).toEqual(headers);
    expect(h.sent).toEqual([{ sessionID: 'ses_a', info: keptWarmInfo }]);
  });

  test("a Savant ping is aligned with the last turn's messages", async () => {
    const h = harness();
    await h.dispatch(post(JSON.stringify(chat('subq-savant-1.5'))), savant);
    const drifted = chat('subq-savant-1.5', PING_PROMPT);
    drifted.messages[1] = { role: 'user', content: 'rewritten by another plugin' };

    const evt = await h.duringPing('ses_a', () =>
      h.dispatch(post(JSON.stringify(drifted)), { ...savant, kind: 'generate' })
    );

    expect(await messagesOf(evt.request)).toEqual(chat('subq-savant-1.5', PING_PROMPT).messages);
    expect(h.sent[1]?.info.isPing).toBe(true);
  });

  describe('a ping after a turn on the other kind of model', () => {
    const RESPONSES_URL = 'https://omni.example/v1/responses';
    const kimi = { providerID: 'omniroute', modelID: 'kimi-k3' };
    const claude = { providerID: 'omniroute', modelID: 'claude-opus-5-5' };
    const gpt = { providerID: 'omniroute', modelID: 'gpt-5.6' };
    const keepKimi = {
      options: { cacheProfiles: parseCacheProfiles({ kimi: { keepWarm: '30m' } }) },
    };
    const responses = (model: string) => ({
      model,
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
        { role: 'assistant', content: [{ type: 'output_text', text: 'hi' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'again' }] },
      ],
    });
    const PING_TAIL = [
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: PING_PROMPT },
    ];
    /** The ping that follows `chat(model)`, with a changed first user message: an aligned one never equals its own body. */
    const chatPing = (model: string) => {
      const value = chat(model);
      value.messages[1] = { role: 'user', content: 'rewritten by another plugin' };
      return JSON.stringify({ ...value, messages: [...value.messages, ...PING_TAIL] });
    };
    const responsesPing = (model: string) =>
      JSON.stringify({ model, input: [...responses(model).input, ...PING_TAIL] });
    const CACHE_FIELDS = /cache_control|prompt_cache_/u;

    /** Sends `raw` as a ping, and checks it leaves as the host built it. */
    async function expectOwnBody(
      h: ReturnType<typeof harness>,
      raw: string,
      target: { providerID: string; modelID: string },
      url = CHAT_URL
    ) {
      const evt = await h.duringPing('ses_a', () =>
        h.dispatch(post(raw, {}, url), { ...target, kind: 'generate' })
      );
      const sentBody = await evt.request.text();
      expect(sentBody).not.toMatch(CACHE_FIELDS);
      expect(sentBody).toBe(raw);
      expect(evt.request.headers.get('anthropic-beta')).toBeNull();
      expect(h.sent.at(-1)?.info).toMatchObject({ isPing: true, keptWarm: expect.anything() });
    }

    test.each([
      ['Claude', 'Savant', claude, savant],
      ['GPT-5.6', 'Savant', gpt, savant],
      ['Claude', 'a keepWarm model', claude, kimi],
      ['GPT-5.6', 'a keepWarm model', gpt, kimi],
    ])('after a turn on %s, a ping to %s goes out as built', async (_a, _b, turn, target) => {
      const h = harness(keepKimi);
      await h.store.setSession('ses_a', { mode: '1h' });
      const sentTurn = await h.dispatch(post(JSON.stringify(chat(turn.modelID))), turn);
      expect(await sentTurn.request.text()).toMatch(CACHE_FIELDS);

      await expectOwnBody(h, chatPing(target.modelID), target);
    });

    test('after a GPT-5.6 Responses turn, a ping to a keepWarm model goes out as built', async () => {
      const h = harness(keepKimi);
      await h.store.setSession('ses_a', { mode: '1h' });
      const turn = await h.dispatch(
        post(JSON.stringify(responses('gpt-5.6')), {}, RESPONSES_URL),
        gpt
      );
      expect(await turn.request.text()).toMatch(CACHE_FIELDS);

      await expectOwnBody(h, responsesPing('kimi-k3'), kimi, RESPONSES_URL);
    });

    test('an alias sent as Claude and answered by Savant pings as built, under the same model ID', async () => {
      const profiles = new Map<string, CacheProfileId>([['omniroute/auto/fast', 'anthropic']]);
      const alias = { providerID: 'omniroute', modelID: 'auto/fast' };
      const h = harness({ profiles });
      const turn = await h.dispatch(post(JSON.stringify(chat('subq-savant-1.5'))), alias);
      expect(await turn.request.text()).toMatch(CACHE_FIELDS);
      // What the response hook learns once the response names Savant.
      profiles.set('omniroute/auto/fast', 'implicit');

      await expectOwnBody(h, chatPing('subq-savant-1.5'), alias);
      await expectOwnBody(h, chatPing('subq-savant-1.5'), alias);
    });

    test('after a GPT-5.6 WebSocket turn, a kept-warm ping over HTTP goes out as built', async () => {
      const h = harness(keepKimi);
      await h.store.setSession('ses_a', { mode: '1h' });
      const send = createWsSendHook({
        engine: h.engine,
        options: h.options,
        primaryMessages: h.primaryMessages,
        profiles: h.profiles,
        store: h.store,
        turns: new SocketTurns(),
      });
      const frame = {
        frame: JSON.stringify({ ...responses('gpt-5.6'), type: 'response.create' }),
        kind: 'primary' as const,
        model: { id: 'gpt-5.6', providerID: 'openai' },
        sessionID: 'ses_a',
      };
      await send(frame);
      expect(frame.frame).toMatch(CACHE_FIELDS);
      expect(h.primaryMessages.size).toBe(1);

      await expectOwnBody(h, responsesPing('kimi-k3'), kimi, RESPONSES_URL);
    });

    test.each([
      ['Claude', claude],
      ['GPT-5.6', gpt],
    ])('a %s ping after a kept-warm turn keeps its own messages', async (_name, target) => {
      const h = harness();
      await h.dispatch(post(JSON.stringify(chat('subq-savant-1.5'))), savant);
      const raw = chatPing(target.modelID);

      const evt = await h.duringPing('ses_a', () =>
        h.dispatch(post(raw), { ...target, kind: 'generate' })
      );

      expect(await messagesOf(evt.request)).toEqual(JSON.parse(raw).messages);
    });

    test.each([
      ['Claude', claude],
      ['GPT-5.6', gpt],
    ])('a %s ping after its own turn is still aligned with it', async (_name, target) => {
      const h = harness();
      await h.store.setSession('ses_a', { mode: '1h' });
      const turn = await h.dispatch(post(JSON.stringify(chat(target.modelID))), target);
      const stored = await messagesOf(turn.request);

      const evt = await h.duringPing('ses_a', () =>
        h.dispatch(post(chatPing(target.modelID)), { ...target, kind: 'generate' })
      );

      expect(await messagesOf(evt.request)).toEqual([...stored, ...PING_TAIL]);
    });
  });

  test('a keepWarm entry on a Claude-named model injects no cache_control and no beta header', async () => {
    const h = harness({
      options: { cacheProfiles: parseCacheProfiles({ claude: { keepWarm: '30m' } }) },
    });
    await h.store.setSession('ses_a', { mode: '1h' });
    const raw = JSON.stringify(chat('claude-opus-5-5'));

    const evt = await h.dispatch(post(raw), {
      providerID: 'omniroute',
      modelID: 'claude-opus-5-5',
    });

    expect(await evt.request.text()).toBe(raw);
    expect(evt.request.headers.get('anthropic-beta')).toBeNull();
  });

  test("an implicit entry on an alias beats the body's Savant model", async () => {
    const h = harness({ options: { cacheProfiles: parseCacheProfiles({ fast: 'implicit' }) } });
    const raw = JSON.stringify(chat('subq-savant-1.5'));

    const evt = await h.dispatch(post(raw), { providerID: 'omniroute', modelID: 'fast' });

    expect(await evt.request.text()).toBe(raw);
    expect(h.sent[0]?.info.requestedTtl).toBeNull();
    expect(h.primaryMessages.size).toBe(0);
  });

  test.each(['anthropic', 'omniroute'])(
    'with openaiCompatible off, a keepWarm /responses request from %s is not kept warm',
    async (providerID) => {
      const h = harness({
        options: {
          openaiCompatible: false,
          cacheProfiles: parseCacheProfiles({ kimi: { keepWarm: '30m' } }),
        },
      });
      const raw = JSON.stringify({ model: 'kimi-k3', input: [] });
      const request = post(raw, { [SENTINEL_HEADER]: '1h' }, 'https://omni.example/v1/responses');

      const evt = await h.dispatch(request, { providerID, modelID: 'kimi-k3' });

      expect(await evt.request.text()).toBe(raw);
      expect(h.sent.filter(({ info }) => info.requestedTtl !== null)).toEqual([]);
      expect(h.primaryMessages.size).toBe(0);
    }
  );
});
