import { describe, expect, test } from 'bun:test';

import * as fc from 'fast-check';

import { parseCacheProfiles } from '../../src/config/model-patterns.ts';
import { BUILTIN_DEFAULTS } from '../../src/config/settings.ts';
import { SENTINEL_HEADER } from '../../src/constants/anthropic.ts';
import { PING_PROMPT, SKIPPED_PING_HEADER } from '../../src/constants/keepalive.ts';
import {
  createRequestHook,
  type HttpRequestEvent,
  type RequestHookDeps,
} from '../../src/middleware/request.ts';
import { createResponseHook } from '../../src/middleware/response.ts';
import type { PingSkip } from '../../src/models/keepalive.ts';
import { KeepaliveEngine } from '../../src/services/keepalive-engine.ts';
import { PingTracker } from '../../src/services/ping-tracker.ts';
import { ProfileStore } from '../../src/services/profile-store.ts';
import { SettingsStore } from '../../src/services/settings-store.ts';
import { isRecord } from '../../src/utils/is-record.ts';
import { kind, messagesBody, mode, responsesBody, sentinel } from '../helpers/arbitraries.ts';
import { fullUsage, openaiSse, responsesSse, sse } from '../helpers/fixtures.ts';
import { memoryKv } from '../helpers/memory-kv.ts';
import { withoutKey } from '../helpers/properties.ts';

const URL = 'https://omni.example/v1/chat/completions';

/** A body as the host builds it for a kept-warm model: none of the fields the rewrites add. */
const withoutCacheFields = (body: unknown): Record<string, unknown> => {
  let out = body;
  for (const key of ['cache_control', 'prompt_cache_breakpoint', 'prompt_cache_options']) {
    out = withoutKey(out, key);
  }
  if (!isRecord(out)) throw new TypeError('not a body');
  return out;
};

/** The ping the host builds after a turn: the turn's history, the reply and the ping prompt. */
const pingAfter = (turn: Record<string, unknown>): Record<string, unknown> => {
  const body = withoutCacheFields(turn);
  for (const key of ['messages', 'input']) {
    const history = body[key];
    if (Array.isArray(history)) {
      body[key] = [
        ...(history as unknown[]),
        { content: 'ok', role: 'assistant' },
        { content: PING_PROMPT, role: 'user' },
      ];
    }
  }
  return body;
};

describe('createRequestHook properties on a kept-warm model', () => {
  test('the body text is unchanged and only x-cache-ttl is removed', async () => {
    const engine = {
      pingSkipped: () => {},
      pingVerdict: () => null,
      requestSent: () => {},
      snapshot: () => ({ skipReason: null }),
    } satisfies RequestHookDeps['engine'];

    await fc.assert(
      fc.property(
        messagesBody,
        mode,
        sentinel,
        kind,
        async (body, sessionMode, header, requestKind) => {
          const store = new SettingsStore(memoryKv().kv, {});
          await store.setSession('ses_a', { mode: sessionMode });
          const hook = createRequestHook({
            answeredElsewhere: new WeakSet(),
            engine,
            options: {
              cacheProfiles: [],
              modelsDevPrices: false,
              openaiCompatible: true,
              respectOpenCodeTtl: false,
            },
            pings: new PingTracker(),
            primaryMessages: new Map(),
            profiles: { get: () => undefined },
            store,
          });
          const raw = JSON.stringify(body, null, 1);
          const request = new Request(URL, {
            method: 'POST',
            headers: header === undefined ? {} : { [SENTINEL_HEADER]: header },
            body: raw,
          });
          const headers = [...request.headers].filter(([name]) => name !== SENTINEL_HEADER);
          const evt: HttpRequestEvent = {
            sessionID: 'ses_a',
            kind: requestKind,
            model: { providerID: 'omniroute', id: 'subq-savant-1.5' },
            request,
          };

          await hook(evt);

          expect(await evt.request.text()).toBe(raw);
          expect([...evt.request.headers]).toEqual(headers);
        }
      )
    );
  });

  test.each([
    ['openai-chat', URL, messagesBody],
    ['openai-responses', 'https://omni.example/v1/responses', responsesBody],
  ])(
    'a ping carries no cache field on %s, whatever turn came before',
    async (_wire, url, anyTurn) => {
      const engine = {
        pingSkipped: () => {},
        pingVerdict: () => null,
        requestSent: () => {},
        snapshot: () => ({ skipReason: null }),
      } satisfies RequestHookDeps['engine'];
      const post = (body: unknown): Request =>
        new Request(url, { method: 'POST', body: JSON.stringify(body) });

      await fc.assert(
        fc.property(
          fc.oneof(
            fc.record({
              body: anyTurn,
              model: fc.constantFrom('claude-opus-5-5', 'gpt-5.6', 'deepseek-v4'),
            }),
            fc.record({
              body: anyTurn.map((body) => withoutCacheFields(body)),
              model: fc.constant('kimi-k3'),
            })
          ),
          mode,
          async (turn, sessionMode) => {
            const store = new SettingsStore(memoryKv().kv, {});
            await store.setSession('ses_a', { mode: sessionMode });
            const pings = new PingTracker();
            const hook = createRequestHook({
              answeredElsewhere: new WeakSet(),
              engine,
              options: {
                cacheProfiles: parseCacheProfiles({ kimi: { keepWarm: '30m' } }),
                modelsDevPrices: false,
                openaiCompatible: true,
                respectOpenCodeTtl: false,
              },
              pings,
              primaryMessages: new Map(),
              profiles: { get: () => undefined },
              store,
            });
            await hook({
              sessionID: 'ses_a',
              kind: 'primary',
              model: { providerID: 'omniroute', id: turn.model },
              request: post(turn.body),
            });
            const ping: HttpRequestEvent = {
              sessionID: 'ses_a',
              kind: 'generate',
              model: { providerID: 'omniroute', id: 'kimi-k3' },
              request: post(pingAfter(turn.body)),
            };

            await pings.send('ses_a', async () => hook(ping));

            const sent: unknown = await ping.request.json();
            expect(sent).toEqual(withoutCacheFields(sent));
            expect(ping.request.headers.has('anthropic-beta')).toBe(false);
          }
        )
      );
    }
  );
});

describe('createRequestHook properties on unmanaged pings', () => {
  const CACHED = 60_000;
  const streams: Record<string, (model: string) => string> = {
    'https://omni.example/v1/messages': () => sse(fullUsage),
    'https://omni.example/v1/chat/completions': (model) =>
      openaiSse(
        { prompt_tokens: CACHED, prompt_tokens_details: { cached_tokens: CACHED } },
        { model }
      ),
    'https://omni.example/v1/responses': (model) =>
      responsesSse(
        { input_tokens: CACHED, input_tokens_details: { cached_tokens: CACHED } },
        { model }
      ),
    // An Anthropic endpoint under a path of its own.
    'https://omni.example/v1/claude': () => sse(fullUsage),
  };
  const settled = async (): Promise<void> => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  };

  test('a ping is unmanaged exactly when a turn on the same route arms no ping', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom(...Object.keys(streams)),
        fc.constantFrom('anthropic', 'omniroute'),
        fc.constantFrom('claude-opus-5-5', 'gpt-5.6', 'subq-savant-1.5', 'kimi-k3', 'deepseek-v4'),
        fc.boolean(),
        fc.boolean(),
        async (url, providerID, id, hasSentinel, openaiCompatible) => {
          const { kv } = memoryKv();
          const skips: PingSkip[] = [];
          const engine = new KeepaliveEngine({
            clearTimer: () => {},
            isChild: async () => false,
            now: () => 0,
            onChange: () => {},
            ping: async () => {},
            setTimer: () => 0,
            settings: async () => ({ ...BUILTIN_DEFAULTS, keepalive: true }),
          });
          const pings = new PingTracker();
          const shared = {
            answeredElsewhere: new WeakSet<Request>(),
            options: {
              cacheProfiles: parseCacheProfiles({ kimi: { keepWarm: '30m' } }),
              modelsDevPrices: false,
              openaiCompatible,
              respectOpenCodeTtl: false,
            },
            pings,
            profiles: new ProfileStore(kv),
          };
          const onRequest = createRequestHook({
            ...shared,
            engine: {
              pingSkipped: (sessionID, reason) => {
                skips.push(reason);
                engine.pingSkipped(sessionID, reason);
              },
              pingVerdict: () => null,
              requestSent: (sessionID, info) => {
                engine.requestSent(sessionID, info);
              },
              snapshot: (sessionID) => engine.snapshot(sessionID),
            },
            primaryMessages: new Map(),
            store: new SettingsStore(kv, {}),
          });
          const onResponse = createResponseHook({ ...shared, engine });
          const model = { id, providerID };
          const event = (last: string): Omit<HttpRequestEvent, 'kind'> => ({
            model,
            request: new Request(url, {
              body: JSON.stringify({
                [url.endsWith('/responses') ? 'input' : 'messages']: [
                  { content: last, role: 'user' },
                ],
                model: id,
              }),
              headers: hasSentinel ? { [SENTINEL_HEADER]: '1h' } : {},
              method: 'POST',
            }),
            response: undefined,
            sessionID: 'ses_a',
          });

          const turn: HttpRequestEvent = { ...event('hello'), kind: 'primary' };
          await onRequest(turn);
          const response = new Response(streams[url]?.(id), {
            headers: { 'content-type': 'text/event-stream' },
          });
          await onResponse({ ...turn, response });
          await settled();
          const keptWarm = engine.snapshot('ses_a').nextPingAt !== null;

          const ping: HttpRequestEvent = { ...event(PING_PROMPT), kind: 'generate' };
          await pings.send('ses_a', async () => onRequest(ping));

          expect(skips).toEqual(keptWarm ? [] : ['unmanaged']);
          const answered = ping.response?.headers.get(SKIPPED_PING_HEADER) ?? null;
          const known = !url.endsWith('/claude');
          expect(answered).toBe(keptWarm || !known ? null : 'unmanaged');
        }
      )
    );
  });
});
