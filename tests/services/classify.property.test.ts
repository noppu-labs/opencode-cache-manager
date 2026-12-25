import { describe, expect, test } from 'bun:test';

import * as fc from 'fast-check';

import type { CacheProfileId, KeepWarm, Wire } from '../../src/models/cache.ts';
import { canBePinged, routeRequest, type Classification } from '../../src/services/classify.ts';

interface Case {
  anthropicProvider: boolean;
  hasSentinel: boolean;
  keepWarm: KeepWarm | undefined;
  openaiCompatible: boolean;
  profile: CacheProfileId;
  wire: Wire | undefined;
}

const keepWarm = fc.constantFrom<KeepWarm>(
  { by: 'savant', ttl: '30m' },
  { by: 'entry', ttl: '5m' },
  { by: 'entry', ttl: '12h' }
);

/** Every classification a request can get; only `implicit` comes with a lifetime. */
const anyCase: fc.Arbitrary<Case> = fc
  .record({
    anthropicProvider: fc.boolean(),
    hasSentinel: fc.boolean(),
    keepWarm: fc.option(keepWarm, { nil: undefined }),
    openaiCompatible: fc.boolean(),
    profile: fc.constantFrom<CacheProfileId>('anthropic', 'openai', 'implicit'),
    wire: fc.constantFrom<Wire | undefined>(
      'anthropic-messages',
      'openai-chat',
      'openai-responses',
      undefined
    ),
  })
  .map((input) => (input.profile === 'implicit' ? input : { ...input, keepWarm: undefined }));

/** What the engine needs of a session turn to keep its cache warm: a lifetime, and a response whose usage it can read. */
function turnCanBeKeptWarm({
  anthropicProvider,
  keepWarm: lifetime,
  openaiCompatible,
  profile,
  wire,
}: Case): boolean {
  switch (wire) {
    case undefined: {
      return anthropicProvider;
    }
    case 'anthropic-messages': {
      return profile === 'anthropic' || lifetime !== undefined;
    }
    case 'openai-chat': {
      return openaiCompatible && (profile !== 'implicit' || lifetime !== undefined);
    }
    case 'openai-responses': {
      return openaiCompatible && (profile === 'openai' || lifetime !== undefined);
    }
    default: {
      throw new Error(`unknown wire: ${String(wire satisfies never)}`);
    }
  }
}

describe('canBePinged', () => {
  test('is true exactly on a route whose session turns the engine can keep warm', async () => {
    await fc.assert(
      fc.property(anyCase, (input) => {
        const { keepWarm: lifetime, profile, wire } = input;
        const cls: Classification | undefined =
          wire === undefined
            ? undefined
            : { profile, wire, ...(lifetime === undefined ? {} : { keepWarm: lifetime }) };
        const route = routeRequest({ ...input, cls });
        expect(canBePinged(route, input.openaiCompatible)).toBe(turnCanBeKeptWarm(input));
      })
    );
  });
});
