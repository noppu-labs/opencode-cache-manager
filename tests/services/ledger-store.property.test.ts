import { describe, expect, test } from 'bun:test';

import * as fc from 'fast-check';

import type { LedgerTotals } from '../../src/models/savings.ts';
import { COUNTER_FIELDS, LEDGER_KEY_PREFIX, LedgerStore } from '../../src/services/ledger-store.ts';
import { isRecord } from '../../src/utils/is-record.ts';
import { ledgerCounters, ledgerTotals } from '../helpers/arbitraries.ts';
import { memoryKv } from '../helpers/memory-kv.ts';

const load = (stored: unknown): Promise<LedgerTotals> => {
  const { data, kv } = memoryKv();
  data.set(`${LEDGER_KEY_PREFIX}s`, stored);
  return new LedgerStore(kv).load('s');
};

/** A value no counter, and no per-model entry, can be. */
const badValue: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom(undefined, null, Number.NaN, Number.POSITIVE_INFINITY),
  fc.double({ max: -Number.MIN_VALUE, noNaN: true }),
  fc.string(),
  fc.boolean(),
  fc.object()
);

/** Any string, including the names that plain object assignment or lookup gets wrong. */
const modelName = fc.oneof(fc.string(), fc.constantFrom('__proto__', 'constructor', 'toString'));

/** Built with `fromEntries`, so a `__proto__` key is an own property. */
const modelMap = <T>(value: fc.Arbitrary<T>, minLength = 0) =>
  fc
    .uniqueArray(fc.tuple(modelName, value), { maxLength: 4, minLength, selector: ([key]) => key })
    .map((entries) => Object.fromEntries(entries));

/** Mostly `valid`, so that some records get past every check. */
const mostly = (valid: fc.Arbitrary<unknown>): fc.Arbitrary<unknown> =>
  fc.oneof(
    { arbitrary: valid, weight: 20 },
    { arbitrary: badValue, weight: 1 },
    { arbitrary: fc.anything(), weight: 1 }
  );

const count = fc.nat();
/** Mostly well-formed: one bad entry drops the whole map, and with it the per-entry checks. */
const anyEntry = fc.oneof(
  { arbitrary: ledgerCounters, weight: 20 },
  {
    arbitrary: fc.record(Object.fromEntries(COUNTER_FIELDS.map((field) => [field, mostly(count)]))),
    weight: 1,
  },
  { arbitrary: fc.anything(), weight: 1 }
);
const anyRecord = fc.record({
  ...Object.fromEntries(COUNTER_FIELDS.map((field) => [field, mostly(count)])),
  models: fc.oneof(modelMap(anyEntry), fc.anything()),
  version: mostly(fc.constant(1)),
});

const expectWellFormedCounters = (counters: unknown): void => {
  for (const field of COUNTER_FIELDS) {
    const value = isRecord(counters) ? counters[field] : undefined;
    expect(Number.isFinite(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(0);
  }
};

const wellFormed = fc
  .tuple(ledgerTotals, fc.option(modelMap(ledgerCounters), { nil: undefined }))
  .map(([totals, models]): LedgerTotals => ({
    ...totals,
    ...(models !== undefined && { models }),
  }));

/** Totals whose map has exactly one bad entry: replaced whole, or with one field bad or absent. */
const oneBadEntry = fc
  .record({
    badField: fc.constantFrom(...COUNTER_FIELDS),
    damage: fc.constantFrom('entry' as const, 'field' as const, 'absent field' as const),
    models: modelMap(ledgerCounters, 1),
    position: fc.nat(),
    totals: ledgerTotals,
    value: badValue,
  })
  .map(({ badField, damage, models, position, totals, value }) => {
    const entries = Object.entries(models);
    const target = position % entries.length;
    const damaged = entries.map(([key, entry], index): [string, unknown] => {
      if (index !== target) return [key, entry];
      if (damage === 'entry') return [key, value];
      if (damage === 'field') return [key, { ...entry, [badField]: value }];
      const kept = Object.entries(entry).filter(([field]) => field !== badField);
      return [key, Object.fromEntries(kept)];
    });
    return { stored: { ...totals, models: Object.fromEntries(damaged) }, totals };
  });

describe('LedgerStore properties', () => {
  test('any stored value loads as well-formed totals', async () => {
    await fc.assert(
      fc.property(fc.oneof(fc.anything(), anyRecord), async (stored) => {
        const totals = await load(stored);

        expect(totals.version).toBe(1);
        expectWellFormedCounters(totals);
        if (totals.models === undefined) return;
        expect(isRecord(totals.models)).toBe(true);
        for (const entry of Object.values(totals.models)) expectWellFormedCounters(entry);
      })
    );
  });

  test('well-formed totals load as they were stored', async () => {
    await fc.assert(
      fc.property(wellFormed, async (stored) => {
        const totals = await load(stored);

        expect(totals).toStrictEqual(stored);
        // Listed, so a lost `__proto__` entry cannot go unnoticed.
        expect(Object.keys(totals.models ?? {})).toEqual(Object.keys(stored.models ?? {}));
      })
    );
  });

  test('one malformed entry drops the map and keeps the totals', async () => {
    await fc.assert(
      fc.property(oneBadEntry, async ({ stored, totals }) => {
        expect(await load(stored)).toStrictEqual(totals);
      })
    );
  });
});
