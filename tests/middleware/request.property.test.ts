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
import { fullUsage, openaiSse, responsesSse } from '../helpers/fixtures.ts';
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
      isKeepingWarm: () => false,
      isOtherModel: () => false,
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
            cachingOff: new WeakSet(),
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
        isKeepingWarm: () => false,
        isOtherModel: () => false,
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
              cachingOff: new WeakSet(),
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

describe('createRequestHook properties on pings that are not sent', () => {
  const CACHED = 60_000;
  const MESSAGES = 'https://omni.example/v1/messages';
  const CHAT = 'https://omni.example/v1/chat/completions';
  const RESPONSES = 'https://omni.example/v1/responses';
  // An Anthropic endpoint under a path of its own.
  const UNKNOWN = 'https://omni.example/v1/claude';
  /** A model known only from its responses. */
  const ALIAS = 'combo';

  /** An answer read from cache, in the wire's own format, that names `model`. */
  function answer(url: string, model: string): Response {
    if (url === MESSAGES || url === UNKNOWN) return Response.json({ model, usage: fullUsage });
    const details = { cached_tokens: CACHED };
    const text =
      url === CHAT
        ? openaiSse({ prompt_tokens: CACHED, prompt_tokens_details: details }, { model })
        : responsesSse({ input_tokens: CACHED, input_tokens_details: details }, { model });
    return new Response(text, { headers: { 'content-type': 'text/event-stream' } });
  }

  const settled = async (): Promise<void> => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  };

  /** The hooks and the engine of one plugin instance: every session shares its learned profiles. */
  function instance(openaiCompatible: boolean) {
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
    const profiles = new ProfileStore(kv);
    const shared = {
      answeredElsewhere: new WeakSet<Request>(),
      cachingOff: new WeakSet<Request>(),
      options: {
        cacheProfiles: parseCacheProfiles({ kimi: { keepWarm: '30m' } }),
        modelsDevPrices: false,
        openaiCompatible,
        respectOpenCodeTtl: false,
      },
      pings,
      profiles,
    };
    const onRequest = createRequestHook({
      ...shared,
      engine: {
        isKeepingWarm: (sessionID, model) => engine.isKeepingWarm(sessionID, model),
        isOtherModel: (sessionID, model) => engine.isOtherModel(sessionID, model),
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
    return { engine, onRequest, onResponse, pings, profiles, skips };
  }

  test('a ping is unmanaged exactly when a turn on its route arms none, unless only a learned profile changed on /messages', async () => {
    await fc.assert(
      fc.property(
        fc.record({
          hasSentinel: fc.boolean(),
          id: fc.constantFrom(
            ALIAS,
            'claude-opus-5-5',
            'gpt-5.6',
            'subq-savant-1.5',
            'kimi-k3',
            'deepseek-v4'
          ),
          learned: fc.constantFrom('claude-opus-5-5', 'deepseek-v4', undefined),
          openaiCompatible: fc.boolean(),
          providerID: fc.constantFrom('anthropic', 'omniroute'),
          url: fc.constantFrom(MESSAGES, CHAT, RESPONSES, UNKNOWN),
        }),
        // What another session on the same model gets back between the turn and its ping.
        fc.constantFrom('nothing', 400, 422, 'claude-opus-5-5', 'gpt-5.6', 'deepseek-v4'),
        async ({ hasSentinel, id, learned, openaiCompatible, providerID, url }, between) => {
          const it = instance(openaiCompatible);
          const model = { id, providerID };
          const event = (sessionID: string, last: string): Omit<HttpRequestEvent, 'kind'> => ({
            model,
            request: new Request(url, {
              body: JSON.stringify({
                [url === RESPONSES ? 'input' : 'messages']: [{ content: last, role: 'user' }],
                model: id,
              }),
              headers: hasSentinel ? { [SENTINEL_HEADER]: '1h' } : {},
              method: 'POST',
            }),
            response: undefined,
            sessionID,
          });
          /** Whether a session turn arms a ping. */
          const turnArms = async (sessionID: string, response: Response): Promise<boolean> => {
            const turn: HttpRequestEvent = { ...event(sessionID, 'hello'), kind: 'primary' };
            await it.onRequest(turn);
            await it.onResponse({ ...turn, response });
            await settled();
            return it.engine.snapshot(sessionID).nextPingAt !== null;
          };

          await it.profiles.learnFromResponse(
            model,
            learned === undefined ? undefined : { model: learned }
          );
          // A router keeps naming the model it last answered with.
          let answeredBy: string = learned ?? id;
          const armed = await turnArms('ses_a', answer(url, answeredBy));
          if (typeof between === 'number') {
            await turnArms('ses_b', Response.json({ error: 'rejected' }, { status: between }));
          } else if (between !== 'nothing') {
            answeredBy = between;
            await turnArms('ses_b', answer(url, answeredBy));
          }

          const ping: HttpRequestEvent = { ...event('ses_a', PING_PROMPT), kind: 'generate' };
          await it.pings.send('ses_a', async () => it.onRequest(ping));
          const armsNow = await turnArms('ses_c', answer(url, answeredBy));

          const sent = armsNow || (armed && url === MESSAGES);
          expect(it.skips).toEqual(sent ? [] : ['unmanaged']);
          const answered = ping.response?.headers.get(SKIPPED_PING_HEADER) ?? null;
          expect(answered).toBe(sent || url === UNKNOWN ? null : 'unmanaged');
        }
      )
    );
  });

  test("a ping reaches the provider only on the model of the session's latest turn", async () => {
    const anyModel = fc.record({
      id: fc.constantFrom('claude-opus-5-5', 'gpt-5.6', 'subq-savant-1.5'),
      providerID: fc.constantFrom('omniroute', 'openrouter'),
    });
    await fc.assert(
      fc.property(anyModel, anyModel, async (turnModel, pingModel) => {
        const it = instance(true);
        const event = (
          model: HttpRequestEvent['model'],
          last: string
        ): Omit<HttpRequestEvent, 'kind'> => ({
          model,
          request: new Request(CHAT, {
            body: JSON.stringify({
              messages: [{ content: last, role: 'user' }],
              model: model.id,
            }),
            method: 'POST',
          }),
          response: undefined,
          sessionID: 'ses_a',
        });
        const turn: HttpRequestEvent = { ...event(turnModel, 'hello'), kind: 'primary' };
        await it.onRequest(turn);
        await it.onResponse({ ...turn, response: answer(CHAT, turnModel.id) });
        await settled();
        expect(it.engine.snapshot('ses_a').nextPingAt).not.toBeNull();

        const ping: HttpRequestEvent = { ...event(pingModel, PING_PROMPT), kind: 'generate' };
        await it.pings.send('ses_a', async () => it.onRequest(ping));

        const same = turnModel.id === pingModel.id && turnModel.providerID === pingModel.providerID;
        expect(it.skips).toEqual(same ? [] : ['other-model']);
        const answered = ping.response?.headers.get(SKIPPED_PING_HEADER) ?? null;
        expect(answered).toBe(same ? null : 'other-model');
      })
    );
  });
});
