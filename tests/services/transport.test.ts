import { describe, expect, test } from 'bun:test';

import { parseCacheProfiles } from '../../src/config/model-patterns.ts';
import {
  providersToForceHttp,
  toTransportProviders,
  type TransportProvider,
} from '../../src/services/transport.ts';

const provider = (
  id: string,
  transport: string | undefined,
  ...modelIDs: string[]
): TransportProvider => ({ id, modelIDs, transport });

describe('providersToForceHttp', () => {
  test('a websocket provider with a GPT-5.6+ model is forced', () => {
    expect(providersToForceHttp([provider('openai', 'websocket', 'gpt-5.6')], [])).toEqual([
      'openai',
    ]);
  });

  test.each([
    ['already on http', 'http'],
    ['no transport set', undefined],
  ])('a provider %s is left alone', (_label, transport) => {
    expect(providersToForceHttp([provider('openai', transport, 'gpt-5.6')], [])).toEqual([]);
  });

  test('a provider with only older GPT models is left alone', () => {
    expect(providersToForceHttp([provider('openai', 'websocket', 'gpt-5.4')], [])).toEqual([]);
  });

  test('a pattern mapping the model to implicit wins over the name', () => {
    const patterns = parseCacheProfiles({ 'gpt-5.6': 'implicit' });
    expect(providersToForceHttp([provider('openai', 'websocket', 'gpt-5.6')], patterns)).toEqual(
      []
    );
  });

  test('a pattern mapping an alias to openai forces its provider', () => {
    const patterns = parseCacheProfiles({ 'proxy/my-alias': 'openai' });
    expect(providersToForceHttp([provider('proxy', 'websocket', 'my-alias')], patterns)).toEqual([
      'proxy',
    ]);
  });

  test('a provider with no managed model is left alone', () => {
    expect(providersToForceHttp([provider('xai', 'websocket', 'grok-4')], [])).toEqual([]);
  });

  test('only the providers needing it are returned', () => {
    expect(
      providersToForceHttp(
        [
          provider('openai', 'websocket', 'gpt-5.4', 'gpt-5.6'),
          provider('xai', 'websocket', 'grok-4'),
        ],
        []
      )
    ).toEqual(['openai']);
  });
});

describe('toTransportProviders', () => {
  test('takes the ID, the transport setting and the model IDs', () => {
    const records = [
      {
        models: new Map([
          ['gpt-5.4', {}],
          ['gpt-5.6', {}],
        ]),
        provider: { id: 'openai', settings: { transport: 'websocket' } },
      },
      { models: new Map(), provider: { id: 'anthropic' } },
    ];
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- partial host records carrying only the fields read
    expect(toTransportProviders(records as never)).toEqual([
      { id: 'openai', modelIDs: ['gpt-5.4', 'gpt-5.6'], transport: 'websocket' },
      { id: 'anthropic', modelIDs: [], transport: undefined },
    ]);
  });
});
