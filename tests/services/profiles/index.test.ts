import { describe, expect, test } from 'bun:test';

import { anthropicProfile } from '../../../src/services/profiles/anthropic.ts';
import { implicitProfile } from '../../../src/services/profiles/implicit.ts';
import { profileFor } from '../../../src/services/profiles/index.ts';
import { openaiProfile } from '../../../src/services/profiles/openai.ts';

describe('profile registry', () => {
  test('maps every profile ID to its profile', () => {
    expect(profileFor('anthropic')).toBe(anthropicProfile);
    expect(profileFor('openai')).toBe(openaiProfile);
    expect(profileFor('implicit')).toBe(implicitProfile);
    for (const id of ['anthropic', 'openai', 'implicit'] as const) {
      expect(profileFor(id).id).toBe(id);
    }
  });

  test('an implicit model with a lifetime gets a pinging profile that rewrites nothing', () => {
    const kept = profileFor('implicit', '30m');
    expect(kept).toMatchObject({
      estimated: true,
      id: 'implicit',
      pings: true,
      wires: implicitProfile.wires,
    });
    expect('headers' in kept).toBe(false);
    for (const mode of ['5m', '1h', 'hybrid'] as const) {
      expect(kept.ttlForMode(mode)).toBe('30m');
      const body = { messages: [{ content: 'hi', role: 'user' }], model: 'm' };
      const before = structuredClone(body);
      for (const wire of kept.wires) {
        expect(
          kept.rewrite(body, { inject: true, isPing: false, kind: 'primary', mode, wire })
        ).toBe(false);
      }
      expect(body).toEqual(before);
    }
  });

  test('a lifetime does not change another profile, or the plain implicit one', () => {
    expect(profileFor('anthropic', '30m')).toBe(anthropicProfile);
    expect(profileFor('openai', '30m')).toBe(openaiProfile);
    expect(profileFor('implicit')).toBe(implicitProfile);
    expect(implicitProfile.pings).toBe(false);
    expect(implicitProfile.estimated).toBeUndefined();
  });
});
