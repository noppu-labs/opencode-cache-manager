import { describe, expect, test } from 'bun:test';

import { openCodeMode } from '../../src/services/opencode-ttl.ts';
import { isRecord } from '../../src/utils/is-record.ts';
import { collectCacheControls, ephemeral, sampleBody } from '../helpers/fixtures.ts';

function withTtl(ttl: string): Record<string, unknown> {
  const body = sampleBody();
  for (const control of collectCacheControls(body)) control.ttl = ttl;
  return body;
}

describe('openCodeMode', () => {
  test('every breakpoint at 1h gives 1h', () => {
    expect(openCodeMode(withTtl('1h'))).toBe('1h');
  });

  test('every breakpoint at 5m gives 5m', () => {
    expect(openCodeMode(withTtl('5m'))).toBe('5m');
  });

  test('no ttl anywhere gives undefined', () => {
    expect(openCodeMode(sampleBody())).toBeUndefined();
  });

  test('one breakpoint without ttl gives undefined', () => {
    const body = withTtl('1h');
    const tools = body.tools as { tools?: { cache_control?: Record<string, unknown> }[] }[];
    delete tools[2]?.tools?.[0]?.cache_control?.ttl;
    expect(openCodeMode(body)).toBeUndefined();
  });

  test('mixed ttls give undefined', () => {
    const body = withTtl('5m');
    const system = body.system as { cache_control?: Record<string, unknown> }[];
    const control = system[0]?.cache_control;
    if (control) control.ttl = '1h';
    expect(openCodeMode(body)).toBeUndefined();
  });

  test('an unknown ttl gives undefined', () => {
    expect(openCodeMode(withTtl('30m'))).toBeUndefined();
  });

  test('no breakpoints gives undefined', () => {
    expect(openCodeMode({ messages: [{ role: 'user', content: 'hi' }] })).toBeUndefined();
  });

  test('a chat body with 1h on message parts gives 1h', () => {
    const body = {
      tools: [{ type: 'function', cache_control: ephemeral({ ttl: '1h' }) }],
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'hi', cache_control: ephemeral({ ttl: '1h' }) }],
        },
      ],
    };
    expect(openCodeMode(body)).toBe('1h');
  });

  test('cache_control inside a tool input_schema is ignored', () => {
    const body = withTtl('1h');
    const tools = body.tools as Record<string, unknown>[];
    const [first] = tools;
    if (isRecord(first)) {
      first.input_schema = {
        properties: { cache_control: { type: 'ephemeral', ttl: '5m' } },
      };
    }
    expect(openCodeMode(body)).toBe('1h');
  });

  test('malformed nodes are skipped', () => {
    const body = {
      tools: 'x',
      messages: [null, 1, { content: 'text' }],
      system: [{ type: 'text', text: 's', cache_control: ephemeral({ ttl: '1h' }) }],
    };
    expect(openCodeMode(body)).toBe('1h');
  });
});
