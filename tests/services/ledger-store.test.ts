import { describe, expect, test } from 'bun:test';

import { EMPTY_COUNTERS, EMPTY_TOTALS } from '../../src/constants/savings.ts';
import type { LedgerTotals } from '../../src/models/savings.ts';
import { LEDGER_KEY_PREFIX, LedgerStore } from '../../src/services/ledger-store.ts';
import { memoryKv } from '../helpers/memory-kv.ts';

const addPing = (totals: LedgerTotals): LedgerTotals => ({ ...totals, pings: totals.pings + 1 });

describe('LedgerStore', () => {
  test('peek is undefined before load', () => {
    const { kv } = memoryKv();
    expect(new LedgerStore(kv).peek('ses_a')).toBeUndefined();
  });

  test('a missing entry loads as empty totals', async () => {
    const { kv } = memoryKv();
    const store = new LedgerStore(kv);
    expect(await store.load('ses_a')).toEqual(EMPTY_TOTALS);
    expect(store.peek('ses_a')).toEqual(EMPTY_TOTALS);
  });

  test('update persists so a fresh store loads the same totals', async () => {
    const { kv, data } = memoryKv();
    await new LedgerStore(kv).update('ses_a', addPing);
    expect(data.has(`${LEDGER_KEY_PREFIX}ses_a`)).toBe(true);
    expect(await new LedgerStore(kv).load('ses_a')).toEqual({ ...EMPTY_TOTALS, pings: 1 });
  });

  test('update on an unloaded session builds on the stored totals', async () => {
    const { kv, data } = memoryKv();
    data.set('ledger/ses_a', { ...EMPTY_TOTALS, pings: 4 });
    const totals = await new LedgerStore(kv).update('ses_a', addPing);
    expect(totals.pings).toBe(5);
  });

  test('change receives the stored totals unmodified and not aliased', async () => {
    const { kv, data } = memoryKv();
    const stored = { ...EMPTY_TOTALS, pings: 4 };
    data.set('ledger/ses_a', stored);
    const store = new LedgerStore(kv);
    let received: LedgerTotals | undefined;
    await store.update('ses_a', (totals) => {
      received = totals;
      return { ...totals, pings: 9 };
    });
    expect(received).toEqual({ ...EMPTY_TOTALS, pings: 4 });
    expect(received).not.toBe(stored);
    expect(stored.pings).toBe(4);
  });

  test.each([
    ['a string', 'junk'],
    ['a wrong-typed field', { ...EMPTY_TOTALS, pings: 'x' }],
    ['a NaN field', { ...EMPTY_TOTALS, pings: Number.NaN }],
    ['an infinite field', { ...EMPTY_TOTALS, avoidedUsd: Number.POSITIVE_INFINITY }],
    ['a negative field', { ...EMPTY_TOTALS, rescues: -1 }],
    ['a missing field', { version: 1, pings: 2 }],
    ['another version', { ...EMPTY_TOTALS, version: 2 }],
  ])('%s loads as empty totals', async (_name, stored) => {
    const { kv, data } = memoryKv();
    data.set('ledger/ses_a', stored);
    expect(await new LedgerStore(kv).load('ses_a')).toEqual(EMPTY_TOTALS);
  });

  test('extra unknown fields are ignored', async () => {
    const { kv, data } = memoryKv();
    data.set('ledger/ses_a', { ...EMPTY_TOTALS, pings: 3, extra: true });
    expect(await new LedgerStore(kv).load('ses_a')).toEqual({ ...EMPTY_TOTALS, pings: 3 });
  });

  test('a rejecting get loads as empty totals', async () => {
    const { kv } = memoryKv();
    kv.get = async () => {
      throw new Error('read failed');
    };
    expect(await new LedgerStore(kv).load('ses_a')).toEqual(EMPTY_TOTALS);
  });

  test('a failed read is not cached and does not clobber the stored record', async () => {
    const { kv, data } = memoryKv();
    data.set('ledger/ses_a', { ...EMPTY_TOTALS, pings: 40 });
    const original = kv.get;
    let failNext = true;
    kv.get = async (key) => {
      if (failNext) {
        failNext = false;
        throw new Error('transient');
      }
      return original(key);
    };
    const store = new LedgerStore(kv);
    await store.update('ses_a', addPing);
    expect((data.get('ledger/ses_a') as LedgerTotals).pings).toBe(40);
    expect(store.peek('ses_a')).toBeUndefined();
    const after = await store.update('ses_a', addPing);
    expect(after.pings).toBe(42);
    expect((data.get('ledger/ses_a') as LedgerTotals).pings).toBe(42);
  });

  test('a synchronously throwing get leaves no stale load, so a later load retries', async () => {
    const { kv, data } = memoryKv();
    data.set('ledger/ses_a', { ...EMPTY_TOTALS, pings: 7 });
    const original = kv.get;
    let throwNext = true;
    kv.get = (key) => {
      if (throwNext) {
        throwNext = false;
        throw new Error('sync');
      }
      return original(key);
    };
    const store = new LedgerStore(kv);
    expect(await store.load('ses_a')).toEqual(EMPTY_TOTALS);
    expect((await store.load('ses_a')).pings).toBe(7);
  });

  test('concurrent loads share one read', async () => {
    const { kv } = memoryKv();
    let reads = 0;
    const original = kv.get;
    kv.get = async (key) => {
      reads += 1;
      return original(key);
    };
    const store = new LedgerStore(kv);
    await Promise.all([store.load('ses_a'), store.load('ses_a')]);
    expect(reads).toBe(1);
  });

  test('update keeps the totals in memory when persisting fails', async () => {
    const { kv } = memoryKv();
    kv.set = async () => {
      throw new Error('disk full');
    };
    const store = new LedgerStore(kv);
    const totals = await store.update('ses_a', addPing);
    expect(totals.pings).toBe(1);
    expect(store.peek('ses_a')?.pings).toBe(1);
  });

  test('a throwing change resolves with the unchanged totals and later updates still apply', async () => {
    const { kv } = memoryKv();
    const store = new LedgerStore(kv);
    await store.update('ses_a', addPing);
    const failed = await store.update('ses_a', () => {
      throw new Error('bad change');
    });
    expect(failed).toEqual({ ...EMPTY_TOTALS, pings: 1 });
    expect(await store.update('ses_a', addPing)).toEqual({ ...EMPTY_TOTALS, pings: 2 });
  });

  test('concurrent updates on a fresh session both apply', async () => {
    const { kv, data } = memoryKv();
    const store = new LedgerStore(kv);
    await Promise.all([store.update('ses_a', addPing), store.update('ses_a', addPing)]);
    expect(store.peek('ses_a')?.pings).toBe(2);
    expect((data.get('ledger/ses_a') as LedgerTotals).pings).toBe(2);
  });

  test('sessions are independent', async () => {
    const { kv } = memoryKv();
    const store = new LedgerStore(kv);
    await store.update('ses_a', addPing);
    expect((await store.load('ses_b')).pings).toBe(0);
  });

  test('a per-model map survives a reload', async () => {
    const { kv } = memoryKv();
    const totals: LedgerTotals = {
      ...EMPTY_TOTALS,
      models: { 'p/a': { ...EMPTY_COUNTERS, pings: 1 } },
      pings: 1,
    };
    await new LedgerStore(kv).update('ses_a', () => totals);
    expect(await new LedgerStore(kv).load('ses_a')).toEqual(totals);
  });

  test.each([
    ['a string map', 'junk'],
    ['an array map', []],
    ['a non-record entry', { 'p/a': 1 }],
    ['an entry with a missing counter', { 'p/a': { pings: 1 } }],
    ['an entry with a negative counter', { 'p/a': { ...EMPTY_COUNTERS, pings: -1 } }],
  ])('%s in the per-model map drops the map and keeps the totals', async (_name, models) => {
    const { kv, data } = memoryKv();
    data.set('ledger/ses_a', { ...EMPTY_TOTALS, models, pings: 3 });
    const totals = await new LedgerStore(kv).load('ses_a');
    expect(totals).toEqual({ ...EMPTY_TOTALS, pings: 3 });
    expect(totals.models).toBeUndefined();
  });
});
