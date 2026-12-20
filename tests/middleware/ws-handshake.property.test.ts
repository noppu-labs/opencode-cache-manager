import { describe, expect, test } from 'bun:test';

import * as fc from 'fast-check';

import { SENTINEL_HEADER } from '../../src/constants/anthropic.ts';
import { createWsHandshakeHook } from '../../src/middleware/ws-handshake.ts';
import { SocketTurns } from '../../src/services/socket-turns.ts';
import { handshakeHeaders } from '../helpers/arbitraries.ts';

const URL = 'wss://api.openai.com/v1/responses';
const isSentinel = (key: string): boolean => key.toLowerCase() === SENTINEL_HEADER;

describe('createWsHandshakeHook properties', () => {
  test('removes every casing of the sentinel and keeps everything else', async () => {
    const hook = createWsHandshakeHook({
      options: {
        cacheProfiles: [],
        modelsDevPrices: false,
        respectOpenCodeTtl: false,
        openaiCompatible: true,
      },
      turns: new SocketTurns(),
    });
    await fc.assert(
      fc.property(handshakeHeaders, async (input) => {
        const evt = {
          headers: { ...input },
          kind: 'primary' as const,
          model: { id: 'gpt-5.6', providerID: 'openai' },
          sessionID: 'ses_1',
          url: URL,
        };

        await hook(evt);

        expect(Object.keys(evt.headers).some((key) => isSentinel(key))).toBe(false);
        const kept = Object.fromEntries(Object.entries(input).filter(([key]) => !isSentinel(key)));
        expect(evt.headers).toEqual(kept);
        expect(evt.url).toBe(URL);
      })
    );
  });
});
