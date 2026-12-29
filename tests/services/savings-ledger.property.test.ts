import { describe, expect, test } from 'bun:test';

import * as fc from 'fast-check';

import { EMPTY_COUNTERS } from '../../src/constants/savings.ts';
import type { CacheUsage, ModelRef } from '../../src/models/cache.ts';
import type { LedgerCounters, ModelPrice, WriteBasis } from '../../src/models/savings.ts';
import { LedgerStore } from '../../src/services/ledger-store.ts';
import { SavingsLedger } from '../../src/services/savings-ledger.ts';
import { avoidedUnits, avoidedUsd, pingUnits, pingUsd } from '../../src/services/savings-math.ts';
import { cacheUsage, modelPrice, writeBasis } from '../helpers/arbitraries.ts';
import { memoryKv } from '../helpers/memory-kv.ts';

type Ev =
  | { kind: 'ping'; model: ModelRef; t: WriteBasis; usage: CacheUsage }
  | { kind: 'rescue'; model: ModelRef; t: WriteBasis; tokens: number };
const refs: readonly ModelRef[] = [
  { id: 'm', providerID: 'p' },
  { id: 'n', providerID: 'p' },
  { id: 'm', providerID: 'q' },
];
const eventModel = fc.constantFrom(...refs);
const counterKeys = Object.keys(EMPTY_COUNTERS) as (keyof LedgerCounters)[];
const expectNoneLower = (next: LedgerCounters, previous: LedgerCounters): void => {
  for (const key of counterKeys) expect(next[key]).toBeGreaterThanOrEqual(previous[key]);
};
const event = fc.oneof(
  fc.record({
    kind: fc.constant('ping' as const),
    model: eventModel,
    t: writeBasis,
    usage: cacheUsage,
  }),
  fc.record({
    kind: fc.constant('rescue' as const),
    model: eventModel,
    t: writeBasis,
    tokens: fc.integer({ max: 1e6, min: 0 }),
  })
);

const make = (lookup: () => Promise<ModelPrice | undefined>) => {
  const store = new LedgerStore(memoryKv().kv);
  const ledger = new SavingsLedger({ onChange: () => {}, prices: { lookup }, store });
  return { ledger, store };
};
const fire = (ledger: SavingsLedger, e: Ev): Promise<void> =>
  e.kind === 'ping'
    ? ledger.pingCharged('s', { ref: e.model }, e.usage, e.t)
    : ledger.stretchRescued('s', { ref: e.model }, e.tokens, e.t, e.tokens);

describe('SavingsLedger properties', () => {
  test('totals equal the savings-math sums over the same events', async () => {
    await fc.assert(
      fc.property(modelPrice, fc.array(event, { maxLength: 12 }), async (price, events) => {
        const store = new LedgerStore(memoryKv().kv);
        const ledger = new SavingsLedger({
          onChange: () => {},
          prices: { lookup: async () => price },
          store,
        });
        for (const e of events) await fire(ledger, e);
        const pings = events.flatMap((e) => (e.kind === 'ping' ? [e] : []));
        const rescues = events.flatMap((e) => (e.kind === 'rescue' ? [e] : []));
        const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
        const totals = await store.load('s');
        expect(totals.pings).toBe(pings.length);
        expect(totals.rescues).toBe(rescues.length);
        expect(totals.pingUnits).toBeCloseTo(sum(pings.map((e) => pingUnits(e.usage, e.t))), 3);
        expect(totals.pingUsd).toBeCloseTo(sum(pings.map((e) => pingUsd(e.usage, e.t, price))), 3);
        expect(totals.avoidedUnits).toBeCloseTo(
          sum(rescues.map((e) => avoidedUnits(e.tokens, e.t))),
          3
        );
        expect(totals.avoidedUsd).toBeCloseTo(
          sum(rescues.map((e) => avoidedUsd(e.tokens, e.t, price))),
          3
        );
        expect(totals.avoidedTokens).toBe(sum(rescues.map((e) => e.tokens)));
        const readout = ledger.readout('s');
        if (readout?.netUsd !== null && readout !== null) {
          expect(readout.netUsd).toBeCloseTo(totals.avoidedUsd - totals.pingUsd, 6);
        }
      })
    );
  });

  test('a session with any unpriced event never yields a dollar readout', async () => {
    await fc.assert(
      fc.property(
        modelPrice,
        fc.array(fc.tuple(event, fc.boolean()), { maxLength: 10 }),
        async (price, steps) => {
          let priced = true;
          const { ledger } = make(async () => (priced ? price : undefined));
          let unpriced = false;
          for (const [e, isPriced] of steps) {
            priced = isPriced;
            unpriced ||= !isPriced;
            await fire(ledger, e);
            const readout = ledger.readout('s');
            if (unpriced) {
              expect(readout).toMatchObject({ netUsd: null, priced: false, stretchUsd: null });
            }
          }
        }
      )
    );
  });

  test('no totals counter ever decreases', async () => {
    await fc.assert(
      fc.property(
        modelPrice,
        fc.array(fc.tuple(event, fc.boolean()), { maxLength: 10 }),
        async (price, steps) => {
          let priced = true;
          const { ledger, store } = make(async () => (priced ? price : undefined));
          let previous = await store.load('s');
          for (const [e, isPriced] of steps) {
            priced = isPriced;
            await fire(ledger, e);
            const next = store.peek('s') ?? previous;
            expectNoneLower(next, previous);
            for (const [key, entry] of Object.entries(previous.models ?? {})) {
              expectNoneLower(next.models?.[key] ?? EMPTY_COUNTERS, entry);
            }
            previous = next;
          }
        }
      )
    );
  });

  test('concurrent events give the same totals as sequential ones', async () => {
    await fc.assert(
      fc.property(
        modelPrice,
        fc.array(fc.tuple(event, fc.boolean()), { maxLength: 10 }),
        async (price, steps) => {
          const run = async (concurrent: boolean) => {
            let index = 0;
            const flags = steps.map(([, p]) => p);
            // Lookups are consumed in event order because the chain serializes them.
            const { ledger, store } = make(async () => (flags[index++] ? price : undefined));
            const events = steps.map(([e]) => e);
            if (concurrent) await Promise.all(events.map((e) => fire(ledger, e)));
            else for (const e of events) await fire(ledger, e);
            return store.load('s');
          };
          expect(await run(true)).toEqual(await run(false));
        }
      )
    );
  });

  test('the per-model counters add up to the session totals', async () => {
    await fc.assert(
      fc.property(modelPrice, fc.array(event, { maxLength: 12 }), async (price, events) => {
        const { ledger, store } = make(async () => price);
        for (const e of events) await fire(ledger, e);
        const totals = await store.load('s');
        const entries = Object.values(totals.models ?? {});
        for (const key of counterKeys) {
          const sum = entries.reduce((total, entry) => total + entry[key], 0);
          if (key.endsWith('Units') || key.endsWith('Usd')) {
            expect(sum).toBeCloseTo(totals[key], 3);
          } else {
            expect(sum).toBe(totals[key]);
          }
        }
      })
    );
  });

  test('a model readout exists exactly when another model was pinged', async () => {
    await fc.assert(
      fc.property(modelPrice, fc.array(event, { maxLength: 12 }), async (price, events) => {
        const { ledger, store } = make(async () => price);
        await store.load('s');
        for (const e of events) await fire(ledger, e);
        for (const ref of refs) {
          const otherPinged = events.some((e) => e.kind === 'ping' && e.model !== ref);
          expect(ledger.modelReadout('s', ref) !== null).toBe(otherPinged);
        }
      })
    );
  });
});
