import { describe, expect, test } from 'bun:test';

import * as fc from 'fast-check';

import { RESPONSES_PARSERS } from '../../src/services/usage-responses.ts';
import { sseText, tokenish } from '../helpers/arbitraries.ts';
import { expectFiniteUsage } from '../helpers/properties.ts';

const junkDetails = fc.oneof(
  fc.jsonValue(),
  fc.record(
    {
      cache_write_tokens: tokenish,
      cache_write_tokens_details: fc.oneof(
        fc.jsonValue(),
        fc.record({ ttl_12h_tokens: tokenish, ttl_30m_tokens: tokenish }, { requiredKeys: [] })
      ),
      cached_tokens: tokenish,
    },
    { requiredKeys: [] }
  )
);

const junkResponse = fc.record(
  {
    output: fc.jsonValue(),
    status: fc.jsonValue(),
    usage: fc.record(
      { input_tokens: tokenish, input_tokens_details: junkDetails },
      { requiredKeys: [] }
    ),
  },
  { requiredKeys: [] }
);

/** A terminal event whose usage always carries `input_tokens`, so non-finite counts reach the parser. */
const terminalEvent = fc.record({
  response: fc.record({
    usage: fc.record({ input_tokens: tokenish, input_tokens_details: junkDetails }),
  }),
  type: fc.constantFrom('response.completed', 'response.incomplete'),
});

const event = fc.oneof(
  { arbitrary: fc.jsonValue(), weight: 1 },
  {
    arbitrary: fc.record({
      response: junkResponse,
      type: fc.constantFrom('response.completed', 'response.incomplete', 'response.created'),
    }),
    weight: 2,
  },
  { arbitrary: terminalEvent, weight: 3 }
);

const known = fc
  .record({ extra: fc.nat(), read: fc.nat(), write: fc.nat() })
  .map(({ extra, read, write }) => ({
    expected: {
      cacheReadTokens: read,
      cacheWriteReported: true,
      cacheWriteTokens: write,
      inputTokens: extra,
      outputTokens: 0,
      write1hTokens: undefined,
      write30mTokens: undefined,
      write12hTokens: undefined,
      write5mTokens: undefined,
    },
    response: {
      status: 'completed',
      usage: {
        input_tokens: read + write + extra,
        input_tokens_details: { cache_write_tokens: write, cached_tokens: read },
      },
    },
  }));

describe('RESPONSES_PARSERS properties', () => {
  test('fromJson never throws and reports finite, non-negative input', async () => {
    await fc.assert(
      fc.property(fc.oneof(fc.jsonValue(), junkResponse), (body) => {
        const { usage } = RESPONSES_PARSERS.fromJson(body);
        expectFiniteUsage(usage);
        if (usage) expect(usage.inputTokens).toBeGreaterThanOrEqual(0);
      })
    );
  });

  test('fromSse never throws and reports only finite usage', async () => {
    await fc.assert(
      fc.property(fc.oneof(fc.string(), sseText(event)), (text) => {
        expectFiniteUsage(RESPONSES_PARSERS.fromSse(text).usage);
      })
    );
  });

  test('reads back known counts from a body and from response.completed', async () => {
    await fc.assert(
      fc.property(known, ({ expected, response }) => {
        expect(RESPONSES_PARSERS.fromJson(response).usage).toEqual(expected);
        const text = `event: response.completed\ndata: ${JSON.stringify({ response, type: 'response.completed' })}\n\n`;
        expect(RESPONSES_PARSERS.fromSse(text).usage).toEqual(expected);
      })
    );
  });

  test('reads back a per-TTL write breakdown', async () => {
    await fc.assert(
      fc.property(fc.nat(), fc.nat(), (m30, h12) => {
        const response = {
          usage: {
            input_tokens: m30 + h12,
            input_tokens_details: {
              cache_write_tokens: m30 + h12,
              cache_write_tokens_details: { ttl_12h_tokens: h12, ttl_30m_tokens: m30 },
            },
          },
        };
        const { usage } = RESPONSES_PARSERS.fromJson(response);
        expect(usage?.write30mTokens).toBe(m30);
        expect(usage?.write12hTokens).toBe(h12);
      })
    );
  });
});
