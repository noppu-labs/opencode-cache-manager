import { describe, expect, test } from 'bun:test';

import { anthropicProfile } from '../../src/services/profiles/anthropic.ts';
import { implicitProfile, keptWarmProfile } from '../../src/services/profiles/implicit.ts';
import { openaiProfile } from '../../src/services/profiles/openai.ts';
import { buildRequestInfo } from '../../src/services/request-info.ts';

const ref = { id: 'gpt-5.6', providerID: 'openai' };
const primary = { isPing: false, kind: 'primary', ref } as const;

describe('buildRequestInfo', () => {
  test('hybrid on the openai profile is a split 30m cache', () => {
    expect(buildRequestInfo('hybrid', openaiProfile, primary)).toEqual({
      isPing: false,
      kind: 'primary',
      model: ref,
      requestedTtl: '30m',
      split: true,
    });
  });

  test('1h on the openai profile tracks 12h, unsplit', () => {
    expect(buildRequestInfo('1h', openaiProfile, primary)).toMatchObject({
      requestedTtl: '12h',
      split: false,
    });
  });

  test('hybrid on the anthropic profile is split at 5m', () => {
    expect(buildRequestInfo('hybrid', anthropicProfile, primary)).toMatchObject({
      requestedTtl: '5m',
      split: true,
    });
  });

  test('an implicit profile has nothing to keep warm, so it is never split', () => {
    expect(buildRequestInfo('hybrid', implicitProfile, primary)).toMatchObject({
      requestedTtl: null,
      split: false,
    });
  });

  test('a kept-warm turn says why it is one and is never split', () => {
    const keptWarm = { by: 'entry', wire: 'anthropic-messages' } as const;
    expect(buildRequestInfo('hybrid', keptWarmProfile('30m'), { ...primary, keptWarm })).toEqual({
      isPing: false,
      keptWarm,
      kind: 'primary',
      model: ref,
      requestedTtl: '30m',
      split: false,
    });
  });

  test('carries the ping flag and kind, and never sets pingPrompt', () => {
    const info = buildRequestInfo('5m', openaiProfile, { isPing: true, kind: 'compaction', ref });
    expect(info).toMatchObject({ isPing: true, kind: 'compaction' });
    expect('pingPrompt' in info).toBe(false);
  });
});
