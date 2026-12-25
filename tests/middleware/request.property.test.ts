import { describe, expect, test } from 'bun:test';

import * as fc from 'fast-check';

import { parseCacheProfiles } from '../../src/config/model-patterns.ts';
import { SENTINEL_HEADER } from '../../src/constants/anthropic.ts';
import { PING_PROMPT } from '../../src/constants/keepalive.ts';
import {
  createRequestHook,
  type HttpRequestEvent,
  type RequestHookDeps,
} from '../../src/middleware/request.ts';
import { PingTracker } from '../../src/services/ping-tracker.ts';
import { SettingsStore } from '../../src/services/settings-store.ts';
import { isRecord } from '../../src/utils/is-record.ts';
import { kind, messagesBody, mode, responsesBody, sentinel } from '../helpers/arbitraries.ts';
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
