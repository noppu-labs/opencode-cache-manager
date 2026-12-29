import { EMPTY_COUNTERS } from '../constants/savings.ts';
import type { CacheUsage, ModelRef } from '../models/cache.ts';
import type {
  LedgerCounters,
  LedgerTotals,
  ModelPrice,
  SavingsReadout,
  WriteBasis,
} from '../models/savings.ts';
import { modelKey } from '../utils/model-key.ts';
import type { LedgerStore } from './ledger-store.ts';
import type { PriceBook } from './model-prices.ts';
import { avoidedUnits, avoidedUsd, pingUnits, pingUsd, toReadout } from './savings-math.ts';
import { contextTokens } from './usage.ts';

/** The model an event is priced for; `reportedModel` is what the response named. */
interface PricedModel {
  ref: ModelRef;
  reportedModel?: string;
}

interface SavingsLedgerDeps {
  prices: Pick<PriceBook, 'lookup'>;
  store: Pick<LedgerStore, 'peek' | 'load' | 'update'>;
  /** Called after any readout change, including a load that got the totals; not after a failed one. */
  onChange: (sessionID: string) => void;
}

/**
 * Turns keepalive events into per-session savings totals. Events of one session are
 * applied strictly in call order (each waits for the previous one's price lookup),
 * so a ping called before `stretchStarted` counts toward the old stretch.
 */
class SavingsLedger {
  private readonly stretchUsd = new Map<string, number>();
  private readonly chains = new Map<string, Promise<void>>();
  private readonly loading = new Set<string>();

  public constructor(private readonly deps: SavingsLedgerDeps) {}

  /**
   * A real request ended the stretch: resets the stretch ping cost. The reset is applied
   * in event order, asynchronously, so `readout` right after may still show the old
   * stretch cost until earlier events settle.
   */
  public stretchStarted(sessionID: string): void {
    void this.enqueue(sessionID, () => {
      this.stretchUsd.delete(sessionID);
    });
  }

  /** `inStretch` is false for a ping answered after its stretch ended: it counts in the totals only. */
  public async pingCharged(
    sessionID: string,
    model: PricedModel,
    usage: CacheUsage,
    basis: WriteBasis,
    inStretch = true
  ): Promise<void> {
    await this.enqueue(sessionID, async () => {
      const price = await this.lookupPrice(model, contextTokens(usage));
      const usd = price === undefined ? 0 : pingUsd(usage, basis, price);
      await this.record(sessionID, model.ref, (counters) => ({
        ...counters,
        pingUnits: counters.pingUnits + pingUnits(usage, basis),
        pingUsd: counters.pingUsd + usd,
        pings: counters.pings + 1,
        unpricedEvents: counters.unpricedEvents + (price === undefined ? 1 : 0),
      }));
      if (price !== undefined && inStretch) {
        this.stretchUsd.set(sessionID, (this.stretchUsd.get(sessionID) ?? 0) + usd);
      }
    });
  }

  /** `returnContextTokens` is the return response's own context size, which picks the price tier. */
  public async stretchRescued(
    sessionID: string,
    model: PricedModel,
    avoidedTokens: number,
    basis: WriteBasis,
    returnContextTokens: number
  ): Promise<void> {
    await this.enqueue(sessionID, async () => {
      const price = await this.lookupPrice(model, returnContextTokens);
      const usd = price === undefined ? 0 : avoidedUsd(avoidedTokens, basis, price);
      await this.record(sessionID, model.ref, (counters) => ({
        ...counters,
        avoidedTokens: counters.avoidedTokens + avoidedTokens,
        avoidedUnits: counters.avoidedUnits + avoidedUnits(avoidedTokens, basis),
        avoidedUsd: counters.avoidedUsd + usd,
        rescues: counters.rescues + 1,
        unpricedEvents: counters.unpricedEvents + (price === undefined ? 1 : 0),
      }));
    });
  }

  /** Synchronous; null before the session's totals are loaded (starts the load). */
  public readout(sessionID: string): SavingsReadout | null {
    const totals = this.peekOrLoad(sessionID);
    if (totals === undefined) return null;
    return toReadout(totals, this.stretchUsd.get(sessionID) ?? null);
  }

  /**
   * The share of `ref` in the session's totals. Null until the totals are loaded (starts the
   * load), while no other model was pinged, or when the per-model counters miss some events.
   */
  public modelReadout(sessionID: string, ref: ModelRef): SavingsReadout | null {
    const totals = this.peekOrLoad(sessionID);
    if (totals === undefined) return null;
    const key = modelKey(ref);
    const models = Object.entries(totals.models ?? {});
    const split = (field: 'pings' | 'rescues'): boolean =>
      models.reduce((sum, [, counters]) => sum + counters[field], 0) === totals[field];
    const switched = models.some(([other, counters]) => other !== key && counters.pings > 0);
    if (!switched || !split('pings') || !split('rescues')) return null;
    return toReadout(totals.models?.[key] ?? EMPTY_COUNTERS, null);
  }

  /** Adds one event to the session's counters and the model's in a single write. */
  private async record(
    sessionID: string,
    ref: ModelRef,
    change: (counters: LedgerCounters) => LedgerCounters
  ): Promise<void> {
    const key = modelKey(ref);
    await this.deps.store.update(sessionID, (totals) => ({
      ...totals,
      ...change(totals),
      models: { ...totals.models, [key]: change(totals.models?.[key] ?? EMPTY_COUNTERS) },
    }));
  }

  private peekOrLoad(sessionID: string): LedgerTotals | undefined {
    const totals = this.deps.store.peek(sessionID);
    if (totals === undefined) this.startLoad(sessionID);
    return totals;
  }

  /** A rejected lookup counts as unpriced. */
  private async lookupPrice(model: PricedModel, tokens: number): Promise<ModelPrice | undefined> {
    let price: ModelPrice | undefined;
    try {
      price = await this.deps.prices.lookup(model.ref, tokens, model.reportedModel);
    } catch {
      // Left unpriced.
    }
    return price;
  }

  /**
   * Notifies only once the totals are there: the listener reads the ledger again, so notifying of
   * a failed read would start the next one at once, without end.
   */
  private startLoad(sessionID: string): void {
    if (this.loading.has(sessionID)) return;
    this.loading.add(sessionID);
    void this.deps.store
      .load(sessionID)
      .catch(() => {})
      .then(() => {
        this.loading.delete(sessionID);
        if (this.deps.store.peek(sessionID) !== undefined) this.notify(sessionID);
      });
  }

  /** Runs `step` after the session's earlier events, then notifies. Never rejects. */
  private async enqueue(sessionID: string, step: () => Promise<void> | void): Promise<void> {
    const run = (this.chains.get(sessionID) ?? Promise.resolve()).then(async () => {
      try {
        await step();
      } catch {
        // A failed event is dropped; the chain must keep moving.
      }
      this.notify(sessionID);
    });
    this.chains.set(sessionID, run);
    await run;
  }

  private notify(sessionID: string): void {
    try {
      this.deps.onChange(sessionID);
    } catch {
      // A failing listener must not break the ledger.
    }
  }
}

export type { PricedModel, SavingsLedgerDeps };
export { SavingsLedger };
