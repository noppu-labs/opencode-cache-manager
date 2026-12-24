import { describe, expect, test } from 'bun:test';

import * as fc from 'fast-check';

import { SENTINEL_HEADER } from '../../src/constants/anthropic.ts';
import { createRequestHook, type HttpRequestEvent } from '../../src/middleware/request.ts';
import type { KeepaliveEngine } from '../../src/services/keepalive-engine.ts';
import { PingTracker } from '../../src/services/ping-tracker.ts';
import { SettingsStore } from '../../src/services/settings-store.ts';
import { kind, messagesBody, mode, sentinel } from '../helpers/arbitraries.ts';
import { memoryKv } from '../helpers/memory-kv.ts';

const URL = 'https://omni.example/v1/chat/completions';

describe('createRequestHook properties on a kept-warm model', () => {
  test('the body text is unchanged and only x-cache-ttl is removed', async () => {
    const engine = {
      requestSent: () => {},
      snapshot: () => ({ skipReason: null }),
    } as unknown as KeepaliveEngine;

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
});
