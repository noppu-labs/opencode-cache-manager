import { describe, expect, test } from 'bun:test';

import { modelKey } from '../../src/utils/model-key.ts';

describe('modelKey', () => {
  test('joins the provider and model ID with a slash', () => {
    expect(modelKey({ id: 'claude-x', providerID: 'anthropic' })).toBe('anthropic/claude-x');
  });

  test('a slash inside the model ID is kept', () => {
    expect(modelKey({ id: 'anthropic/claude-x', providerID: 'openrouter' })).toBe(
      'openrouter/anthropic/claude-x'
    );
  });
});
