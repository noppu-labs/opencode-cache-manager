import { describe, expect, test } from 'bun:test';

import * as fc from 'fast-check';

import { SocketTurns } from '../../src/services/socket-turns.ts';
import { responsesBody } from '../helpers/arbitraries.ts';
import { breakpoints } from '../helpers/properties.ts';

/** One socket turn: its input items, whether it continues the last response, and its output item count. */
const turn = fc.record({
  continues: fc.boolean(),
  input: responsesBody.map((body) => (Array.isArray(body.input) ? body.input : [])),
  outputs: fc.nat({ max: 4 }),
});

describe('SocketTurns properties', () => {
  test('the record holds every input and output item, with at most one breakpoint', async () => {
    await fc.assert(
      fc.property(fc.array(turn, { maxLength: 6, minLength: 1 }), (sequence) => {
        const turns = new SocketTurns();
        let expected = 0;
        let previous: string | undefined;
        for (const [index, { continues, input, outputs }] of sequence.entries()) {
          const continuing = continues && previous !== undefined;
          const frame = continuing ? { input, previous_response_id: previous } : { input };
          if (!continuing) expected = 0;
          const items = turns.sent('ses_a', structuredClone(frame), true);
          expected += input.length;
          expect(items).toHaveLength(expected);
          expect(breakpoints({ input: items }).length).toBeLessThanOrEqual(1);
          for (let item = 0; item < outputs; item++) turns.itemDone('ses_a');
          previous = `resp_${index}`;
          turns.completed('ses_a', previous);
          expected += outputs;
        }
      })
    );
  });
});
