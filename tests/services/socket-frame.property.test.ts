import { describe, expect, test } from 'bun:test';

import * as fc from 'fast-check';

import { rewriteSocketFrame } from '../../src/services/socket-frame.ts';
import { isRecord } from '../../src/utils/is-record.ts';
import { mode, responsesBody } from '../helpers/arbitraries.ts';
import { breakpoints } from '../helpers/properties.ts';

type Rec = Record<string, unknown>;

/** A Responses body as a `response.create` frame, sometimes a continuation. */
const frame: fc.Arbitrary<Rec> = fc
  .tuple(responsesBody, fc.option(fc.string({ maxLength: 8 }), { nil: undefined }))
  .map(([body, previous]) => ({
    ...body,
    type: 'response.create',
    ...(previous === undefined ? {} : { previous_response_id: previous }),
  }));

describe('rewriteSocketFrame properties', () => {
  test('never throws', async () => {
    await fc.assert(
      fc.property(frame, mode, (input, m) => {
        expect(() => rewriteSocketFrame(structuredClone(input), m)).not.toThrow();
      })
    );
  });

  test('never adds prompt_cache_options', async () => {
    await fc.assert(
      fc.property(frame, mode, (input, m) => {
        const body = structuredClone(input);
        rewriteSocketFrame(body, m);
        expect('prompt_cache_options' in body).toBe('prompt_cache_options' in input);
        expect(body.prompt_cache_options).toEqual(input.prompt_cache_options);
      })
    );
  });

  test('ends with at most one 12h breakpoint, unless the frame is left alone', async () => {
    await fc.assert(
      fc.property(frame, mode, (input, m) => {
        const body = structuredClone(input);
        rewriteSocketFrame(body, m);
        const leftAlone =
          (m === 'hybrid' && typeof input.previous_response_id === 'string') ||
          (m === '5m' &&
            isRecord(input.prompt_cache_options) &&
            input.prompt_cache_options.mode === 'explicit');
        if (leftAlone) {
          expect(body).toEqual(input);
          return;
        }
        const found = breakpoints(body);
        expect(found.length).toBeLessThanOrEqual(1);
        for (const bp of found) expect(bp).toEqual({ mode: 'explicit', ttl: '12h' });
      })
    );
  });

  test('leaves a hybrid continuation frame unchanged', async () => {
    await fc.assert(
      fc.property(frame, (input) => {
        fc.pre(typeof input.previous_response_id === 'string');
        const body = structuredClone(input);
        expect(rewriteSocketFrame(body, 'hybrid')).toBe(false);
        expect(body).toEqual(input);
      })
    );
  });
});
