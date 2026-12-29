import { describe, expect, test } from 'bun:test';

import { EMPTY_TOTALS } from '../../src/constants/savings.ts';
import type { CacheUsage, ModelRef } from '../../src/models/cache.ts';
import type { LedgerTotals, ModelPrice } from '../../src/models/savings.ts';
import { LedgerStore } from '../../src/services/ledger-store.ts';
import { SavingsLedger } from '../../src/services/savings-ledger.ts';
import { avoidedUsd, pingUsd } from '../../src/services/savings-math.ts';
import { memoryKv, outageKv } from '../helpers/memory-kv.ts';

const usage: CacheUsage = {
  cacheReadTokens: 20_000,
  cacheWriteTokens: 0,
  inputTokens: 100,
  outputTokens: 5,
  write1hTokens: undefined,
  write5mTokens: undefined,
  write30mTokens: undefined,
  write12hTokens: undefined,
};
const price: ModelPrice = { cacheRead: 0.3, cacheWrite: 3.75, input: 3, output: 15 };
const model = { ref: { id: 'claude-sonnet-4-5', providerID: 'anthropic' } };
const a: ModelRef = { id: 'a', providerID: 'p' };
const b: ModelRef = { id: 'b', providerID: 'p' };

function setup(
  lookup?: (tokens: number, ref: ModelRef) => Promise<ModelPrice | undefined>,
  seed: Record<string, unknown> = {}
) {
  const { kv, data } = memoryKv();
  for (const [key, value] of Object.entries(seed)) data.set(key, value);
  const store = new LedgerStore(kv);
  const lookups: number[] = [];
  const changes: string[] = [];
  const ledger = new SavingsLedger({
    onChange: (id) => changes.push(id),
    prices: {
      lookup: async (ref, tokens) => {
        lookups.push(tokens);
        return lookup === undefined ? price : lookup(tokens, ref);
      },
    },
    store,
  });
  return { changes, ledger, lookups, store };
}

/** A ledger on unreadable storage whose listener reads it again on every change, as the engine does. */
function outageSetup(seed: LedgerTotals) {
  const storage = outageKv();
  storage.data.set('ledger/s', seed);
  const changes: string[] = [];
  const ledger: SavingsLedger = new SavingsLedger({
    onChange: (id) => {
      changes.push(id);
      ledger.readout(id);
    },
    prices: { lookup: async () => price },
    store: new LedgerStore(storage.kv),
  });
  return { changes, ledger, storage };
}

describe('SavingsLedger', () => {
  test('a priced ping adds totals and the stretch cost', async () => {
    const { changes, ledger, lookups, store } = setup();
    await store.load('s');
    await ledger.pingCharged('s', model, usage, '5m');
    const totals = store.peek('s');
    expect(totals?.pings).toBe(1);
    expect(totals?.pingUsd).toBeCloseTo(pingUsd(usage, '5m', price));
    expect(totals?.pingUnits).toBeGreaterThan(0);
    expect(ledger.readout('s')?.stretchUsd).toBeCloseTo(pingUsd(usage, '5m', price));
    expect(lookups).toEqual([20_100]);
    expect(changes).toContain('s');
  });

  test('an unpriced ping counts as unpriced with no dollars', async () => {
    const { ledger, store } = setup(async () => undefined);
    await store.load('s');
    await ledger.pingCharged('s', model, usage, '5m');
    expect(store.peek('s')?.unpricedEvents).toBe(1);
    expect(store.peek('s')?.pingUsd).toBe(0);
    expect(ledger.readout('s')).toMatchObject({ priced: false, stretchUsd: null });
  });

  test('stretchStarted resets the stretch cost and keeps totals', async () => {
    const { ledger, store } = setup();
    await store.load('s');
    await ledger.pingCharged('s', model, usage, '5m');
    ledger.stretchStarted('s');
    await ledger.pingCharged('s', model, usage, '5m').then(() => undefined);
    expect(ledger.readout('s')?.pings).toBe(2);
    ledger.stretchStarted('s');
    await Bun.sleep(0);
    expect(ledger.readout('s')).toMatchObject({ pings: 2, stretchUsd: null });
  });

  test('a ping still pricing when the stretch starts counts toward the old stretch', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { ledger, store } = setup(async () => {
      await gate;
      return price;
    });
    await store.load('s');
    const ping = ledger.pingCharged('s', model, usage, '5m');
    ledger.stretchStarted('s');
    release();
    await ping;
    await Bun.sleep(0);
    expect(ledger.readout('s')?.stretchUsd).toBeNull();
    expect(store.peek('s')?.pings).toBe(1);
  });

  test('a ping of an ended stretch adds totals but no stretch cost', async () => {
    const { ledger, store } = setup();
    await store.load('s');
    await ledger.pingCharged('s', model, usage, '5m', false);
    expect(store.peek('s')?.pings).toBe(1);
    expect(store.peek('s')?.pingUsd).toBeCloseTo(pingUsd(usage, '5m', price));
    expect(ledger.readout('s')?.stretchUsd).toBeNull();
    await ledger.pingCharged('s', model, usage, '5m');
    await ledger.pingCharged('s', model, usage, '5m', false);
    expect(ledger.readout('s')?.stretchUsd).toBeCloseTo(pingUsd(usage, '5m', price));
  });

  test('a rescue adds avoided totals priced at its own context size', async () => {
    const { ledger, lookups, store } = setup();
    await store.load('s');
    await ledger.stretchRescued('s', model, 50_000, '1h', 60_000);
    const totals = store.peek('s');
    expect(totals).toMatchObject({ avoidedTokens: 50_000, rescues: 1, unpricedEvents: 0 });
    expect(totals?.avoidedUsd).toBeCloseTo(avoidedUsd(50_000, '1h', price));
    expect(totals?.avoidedUnits).toBeGreaterThan(0);
    expect(lookups).toEqual([60_000]);
  });

  test('one unpriced event keeps the session unpriced', async () => {
    let calls = 0;
    const { ledger, store } = setup(async () => (calls++ === 0 ? undefined : price));
    await store.load('s');
    await ledger.pingCharged('s', model, usage, '5m');
    await ledger.pingCharged('s', model, usage, '5m');
    expect(ledger.readout('s')?.priced).toBe(false);
  });

  test('readout on an unloaded session is null, then onChange fires once the load settles', async () => {
    const { changes, ledger } = setup();
    expect(ledger.readout('s')).toBeNull();
    expect(ledger.readout('s')).toBeNull();
    await Bun.sleep(5);
    expect(changes).toEqual(['s']);
    expect(ledger.readout('s')).not.toBeNull();
  });

  test('a rejected price lookup counts the event as unpriced', async () => {
    const { ledger, store } = setup(async () => {
      throw new Error('boom');
    });
    await store.load('s');
    await ledger.pingCharged('s', model, usage, '5m');
    await ledger.stretchRescued('s', model, 1000, '5m', 1000);
    expect(store.peek('s')).toMatchObject({ pings: 1, rescues: 1, unpricedEvents: 2, pingUsd: 0 });
    expect(ledger.readout('s')?.priced).toBe(false);
  });

  test('modelReadout is null while every ping was on the asked model', async () => {
    const { ledger, store } = setup();
    await store.load('s');
    await ledger.pingCharged('s', { ref: a }, usage, '5m');
    expect(ledger.modelReadout('s', a)).toBeNull();
  });

  test('after a switch each model reads its own totals', async () => {
    const { ledger, store } = setup();
    await store.load('s');
    await ledger.pingCharged('s', { ref: a }, usage, '5m');
    await ledger.stretchRescued('s', { ref: a }, 50_000, '5m', 60_000);
    await ledger.pingCharged('s', { ref: b }, usage, '5m');
    expect(ledger.modelReadout('s', b)).toMatchObject({
      pings: 1,
      rescues: 0,
      returnRatio: null,
      stretchUsd: null,
    });
    expect(ledger.modelReadout('s', a)).toMatchObject({
      avoidedTokens: 50_000,
      pings: 1,
      rescues: 1,
      stretchUsd: null,
    });
    expect(ledger.readout('s')).toMatchObject({ pings: 2, rescues: 1 });
  });

  test('a model without pings reads as empty once another model was pinged', async () => {
    const { ledger, store } = setup();
    await store.load('s');
    await ledger.pingCharged('s', { ref: a }, usage, '5m');
    expect(ledger.modelReadout('s', b)).toMatchObject({
      netUsd: null,
      pings: 0,
      priced: false,
      rescues: 0,
    });
  });

  test('one unpriced model leaves the other priced', async () => {
    const { ledger, store } = setup(async (_tokens, ref) => (ref.id === 'a' ? undefined : price));
    await store.load('s');
    await ledger.pingCharged('s', { ref: a }, usage, '5m');
    await ledger.pingCharged('s', { ref: b }, usage, '5m');
    expect(ledger.readout('s')?.priced).toBe(false);
    expect(ledger.modelReadout('s', b)?.priced).toBe(true);
  });

  test('the same model ID under two providers is two models', async () => {
    const { ledger, store } = setup();
    await store.load('s');
    await ledger.pingCharged('s', { ref: a }, usage, '5m');
    expect(ledger.modelReadout('s', { id: 'a', providerID: 'q' })).toMatchObject({ pings: 0 });
  });

  test('the reported model does not split a model', async () => {
    const { ledger, store } = setup();
    await store.load('s');
    await ledger.pingCharged('s', { ref: a, reportedModel: 'one' }, usage, '5m');
    await ledger.pingCharged('s', { ref: a, reportedModel: 'two' }, usage, '5m');
    expect(ledger.modelReadout('s', a)).toBeNull();
  });

  test('an incomplete split never yields a model readout', async () => {
    const { ledger, store } = setup(undefined, { 'ledger/s': { ...EMPTY_TOTALS, pings: 4 } });
    await store.load('s');
    await ledger.pingCharged('s', { ref: a }, usage, '5m');
    await ledger.pingCharged('s', { ref: b }, usage, '5m');
    expect(ledger.modelReadout('s', b)).toBeNull();
    expect(ledger.readout('s')?.pings).toBe(6);
  });

  test('an incomplete rescue split never yields a model readout', async () => {
    const { ledger, store } = setup(undefined, { 'ledger/s': { ...EMPTY_TOTALS, rescues: 1 } });
    await store.load('s');
    await ledger.pingCharged('s', { ref: a }, usage, '5m');
    await ledger.pingCharged('s', { ref: b }, usage, '5m');
    expect(ledger.modelReadout('s', b)).toBeNull();
    expect(ledger.readout('s')?.rescues).toBe(1);
  });

  test('modelReadout before the totals are loaded is null and starts the load', async () => {
    const { changes, ledger } = setup();
    expect(ledger.modelReadout('s', a)).toBeNull();
    expect(ledger.modelReadout('s', a)).toBeNull();
    await Bun.sleep(5);
    expect(changes).toEqual(['s']);
    expect(ledger.readout('s')).not.toBeNull();
  });

  test('a failed read does not notify, and only the next readout reads again', async () => {
    const { changes, ledger, storage } = outageSetup({ ...EMPTY_TOTALS, pings: 4 });
    expect(ledger.readout('s')).toBeNull();
    await Bun.sleep(5);
    expect(storage.reads).toBe(1);
    expect(changes).toEqual([]);
    expect(ledger.readout('s')).toBeNull();
    await Bun.sleep(5);
    expect(storage.reads).toBe(2);
    expect(changes).toEqual([]);
  });

  test('the first load after storage recovers notifies once and has the stored totals', async () => {
    const { changes, ledger, storage } = outageSetup({ ...EMPTY_TOTALS, pings: 4 });
    ledger.readout('s');
    await Bun.sleep(5);
    storage.recover();
    expect(ledger.readout('s')).toBeNull();
    await Bun.sleep(5);
    expect(changes).toEqual(['s']);
    expect(ledger.readout('s')?.pings).toBe(4);
    expect(storage.reads).toBe(2);
  });

  test('pings and rescues recorded during an outage are added to the stored totals', async () => {
    const { ledger, storage } = outageSetup({ ...EMPTY_TOTALS, pings: 4, rescues: 2 });
    await ledger.pingCharged('s', model, usage, '5m');
    await ledger.stretchRescued('s', model, 50_000, '5m', 60_000);
    await Bun.sleep(5);
    expect(ledger.readout('s')).toBeNull();
    expect(storage.data.get('ledger/s')).toMatchObject({ pings: 4, rescues: 2 });
    storage.recover();
    await ledger.pingCharged('s', model, usage, '5m');
    expect(ledger.readout('s')).toMatchObject({ pings: 6, rescues: 3 });
    expect(storage.data.get('ledger/s')).toMatchObject({
      avoidedTokens: 50_000,
      pings: 6,
      rescues: 3,
    });
  });
});
