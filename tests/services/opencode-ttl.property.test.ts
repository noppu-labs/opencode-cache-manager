import { describe, expect, test } from 'bun:test';

import * as fc from 'fast-check';

import { openCodeMode } from '../../src/services/opencode-ttl.ts';
import { isRecord } from '../../src/utils/is-record.ts';
import { messagesBody } from '../helpers/arbitraries.ts';
import { ephemeralBlocks, withoutTtls } from '../helpers/properties.ts';

type Rec = Record<string, unknown>;

/** A deep copy with every ephemeral breakpoint on the detector's walk set to `ttl`. */
function withUniformTtl(body: Rec, ttl: string): Rec {
  const copy = structuredClone(body);
  const set = (node: unknown): void => {
    if (isRecord(node) && isRecord(node.cache_control) && node.cache_control.type === 'ephemeral') {
      node.cache_control.ttl = ttl;
    }
  };
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  for (const tool of list(copy.tools)) {
    set(tool);
    if (isRecord(tool)) for (const child of list(tool.tools)) set(child);
  }
  for (const block of list(copy.system)) set(block);
  for (const message of list(copy.messages)) {
    set(message);
    if (isRecord(message)) for (const part of list(message.content)) set(part);
  }
  return copy;
}

describe('openCodeMode properties', () => {
  test('a value only when every breakpoint carries that same ttl', async () => {
    await fc.assert(
      fc.property(messagesBody, (body) => {
        const result = openCodeMode(body);
        if (result === undefined) return;
        const blocks = ephemeralBlocks(body, 'anthropic-messages');
        expect(blocks.length).toBeGreaterThan(0);
        for (const block of blocks) expect(block.ttl).toBe(result);
      })
    );
  });

  test('a uniform ttl is detected whenever the body has a breakpoint', async () => {
    await fc.assert(
      fc.property(messagesBody, fc.constantFrom('5m', '1h'), (body, ttl) => {
        const uniform = withUniformTtl(body, ttl);
        const hasBreakpoint = ephemeralBlocks(uniform, 'anthropic-messages').length > 0;
        expect(openCodeMode(uniform)).toBe(hasBreakpoint ? ttl : undefined);
      })
    );
  });

  test('never a value for a body without any ttl', async () => {
    await fc.assert(
      fc.property(messagesBody, (body) => {
        const stripped = withoutTtls(body);
        expect(isRecord(stripped) && openCodeMode(stripped)).toBeFalsy();
      })
    );
  });

  test('never throws on any JSON value', async () => {
    await fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (body) => {
        expect(() => openCodeMode(body)).not.toThrow();
      })
    );
  });
});
