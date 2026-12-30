import { describe, expect, test } from 'bun:test';

import { BUILTIN_DEFAULTS, type Settings } from '../../src/config/settings.ts';
import {
  EXPIRY_MARGIN_MS,
  PING_OFFSET_MS,
  RETRY_DELAY_MS,
  TTL_MS,
} from '../../src/constants/keepalive.ts';
import { SAVINGS_EXPIRY_MARGIN_MS } from '../../src/constants/savings.ts';
import type { CacheUsage, ModelRef, Ttl } from '../../src/models/cache.ts';
import type {
  KeepaliveSnapshot,
  KeptWarm,
  PingSkip,
  RequestKind,
} from '../../src/models/keepalive.ts';
import type { SavingsReadout } from '../../src/models/savings.ts';
import { type EngineDeps, KeepaliveEngine } from '../../src/services/keepalive-engine.ts';
import { LedgerStore } from '../../src/services/ledger-store.ts';
import { SavingsLedger } from '../../src/services/savings-ledger.ts';
import { parseOpenAiUsageFromJson } from '../../src/services/usage-openai.ts';
import { useDebugTrace } from '../helpers/debug-log.ts';
import { memoryKv, outageKv } from '../helpers/memory-kv.ts';

const MIN = 60_000;
const MODEL: ModelRef = { providerID: 'anthropic', id: 'claude-sonnet-5-5' };

const write1h: CacheUsage = {
  inputTokens: 100,
  cacheReadTokens: 0,
  cacheWriteTokens: 80_000,
  outputTokens: 0,
  write5mTokens: 0,
  write30mTokens: undefined,
  write12hTokens: undefined,
  write1hTokens: 80_000,
};
const write5m: CacheUsage = { ...write1h, write5mTokens: 80_000, write1hTokens: 0 };
const writeNoBreakdown: CacheUsage = {
  ...write1h,
  outputTokens: 0,
  write5mTokens: undefined,
  write30mTokens: undefined,
  write12hTokens: undefined,
  write1hTokens: undefined,
};
const pureRead: CacheUsage = {
  inputTokens: 100,
  cacheReadTokens: 80_000,
  cacheWriteTokens: 0,
  outputTokens: 0,
  write5mTokens: 0,
  write30mTokens: undefined,
  write12hTokens: undefined,
  write1hTokens: 0,
};
const write12h: CacheUsage = {
  ...pureRead,
  cacheReadTokens: 0,
  cacheWriteTokens: 80_000,
  write5mTokens: undefined,
  write1hTokens: undefined,
  write30mTokens: 0,
  write12hTokens: 80_000,
};
const writeGptSplit: CacheUsage = { ...write12h, write30mTokens: 33, write12hTokens: 79_967 };
const noCache: CacheUsage = {
  inputTokens: 80_100,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  write5mTokens: 0,
  write30mTokens: undefined,
  write12hTokens: undefined,
  write1hTokens: 0,
};
const smallWrite: CacheUsage = {
  inputTokens: 1000,
  cacheReadTokens: 0,
  cacheWriteTokens: 30_000,
  outputTokens: 0,
  write5mTokens: 0,
  write30mTokens: undefined,
  write12hTokens: undefined,
  write1hTokens: 30_000,
};
const hit: CacheUsage = { ...pureRead, cacheReadTokens: 80_100 };
const miss: CacheUsage = {
  inputTokens: 100,
  cacheReadTokens: 1000,
  cacheWriteTokens: 79_000,
  outputTokens: 0,
  write5mTokens: 0,
  write30mTokens: undefined,
  write12hTokens: undefined,
  write1hTokens: 79_000,
};

/** Records every ledger call; `readout` and `modelReadout` return whatever the test sets. */
function fakeLedger() {
  const calls: [string, ...unknown[]][] = [];
  const readoutCalls: string[] = [];
  let value: SavingsReadout | null = null;
  const modelReadoutCalls: [string, ModelRef][] = [];
  let modelValue: SavingsReadout | null = null;
  return {
    calls,
    readoutCalls,
    modelReadoutCalls,
    setModelReadout(next: SavingsReadout | null) {
      modelValue = next;
    },
    setReadout(next: SavingsReadout | null) {
      value = next;
    },
    deps: {
      stretchStarted: (sessionID: string) => {
        calls.push(['stretchStarted', sessionID]);
      },
      pingCharged: async (...args: unknown[]) => {
        calls.push(['pingCharged', ...args]);
      },
      stretchRescued: async (...args: unknown[]) => {
        calls.push(['stretchRescued', ...args]);
      },
      readout: (sessionID: string) => {
        readoutCalls.push(sessionID);
        return value;
      },
      modelReadout: (sessionID: string, ref: ModelRef) => {
        modelReadoutCalls.push([sessionID, ref]);
        return modelValue;
      },
    },
  };
}

type Behavior =
  | { kind: 'respond'; usage?: CacheUsage; ok?: boolean; model?: ModelRef }
  | { kind: 'reject' }
  | { kind: 'notok-then-reject' }
  | { kind: 'silent' }
  | { kind: 'hold'; model?: ModelRef }
  | { kind: 'respond-then-hold' }
  /**
   * The host builds the ping's HTTP request: `before` runs first (time passing, a real request), then the request hook
   * asks for a verdict. A skipped ping is answered locally (`afterVerdict` runs before the response hook reports it);
   * otherwise it is sent and hits.
   */
  | {
      kind: 'check';
      before?: () => void | Promise<void>;
      afterVerdict?: () => void | Promise<void>;
    }
  /**
   * The request hook finds the ping's request unmanaged, or on another model as `reason` says, and ends the schedule:
   * `before` runs first. Without `sent` the ping is answered locally, and the response hook reports the skip again after
   * `between`. With it the ping goes out all the same; `usage` is what the provider's response reports, or undefined when
   * no response is observed.
   */
  | {
      kind: 'unmanaged';
      reason?: 'unmanaged' | 'other-model';
      before?: () => void | Promise<void>;
      between?: () => void | Promise<void>;
      sent?: { usage?: CacheUsage };
    }
  /**
   * The first attempt fails; after `gapMs` the host sends the same call again, `between` runs, and `retry` answers it.
   * `pingPrompt: false` makes the second request another caller's `generate` rather than the host's retry.
   */
  | {
      kind: 'host-retry';
      gapMs: number;
      retry: { usage?: CacheUsage; ok: boolean; model?: ModelRef };
      between?: () => void;
      pingPrompt?: boolean;
    };

function harness(
  options: {
    settings?: Partial<Settings>;
    child?: boolean;
    requestedTtl?: Ttl;
    savings?: EngineDeps['savings'];
  } = {}
) {
  let clock = 0;
  let nextHandle = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const settings: Settings = { ...BUILTIN_DEFAULTS, ...options.settings };
  const pings: { sessionID: string; at: number }[] = [];
  const changes: KeepaliveSnapshot[] = [];
  const queue: Behavior[] = [];
  const held: (() => void)[] = [];
  const verdicts: (PingSkip | null)[] = [];
  let isChildCalls = 0;
  let isChildResult = options.child ?? false;
  let isChildFails = false;
  let settingsGate: (() => Promise<void>) | undefined;
  let settingsFails = false;
  const requested = options.requestedTtl ?? '1h';
  const ledger = fakeLedger();

  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  };

  const engine = new KeepaliveEngine({
    now: () => clock,
    setTimer: (fn, ms) => {
      const handle = nextHandle++;
      timers.set(handle, { at: clock + ms, fn });
      return handle;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
    ping,
    settings: async () => {
      if (settingsGate) await settingsGate();
      if (settingsFails) throw new Error('settings unavailable');
      return { ...settings };
    },
    isChild: async () => {
      isChildCalls++;
      if (isChildFails) throw new Error('lookup failed');
      return isChildResult;
    },
    onChange: (snapshot) => changes.push(snapshot),
    savings: options.savings ?? ledger.deps,
  });

  async function unmanagedPing(
    sessionID: string,
    { before, between, reason = 'unmanaged', sent }: Extract<Behavior, { kind: 'unmanaged' }>,
    markSent: () => void
  ): Promise<void> {
    await before?.();
    if (sent) markSent();
    engine.pingSkipped(sessionID, reason);
    await between?.();
    if (!sent) {
      engine.pingSkipped(sessionID, reason);
      return;
    }
    if (!sent.usage) return;
    await engine.responseObserved(sessionID, {
      usage: sent.usage,
      ok: true,
      isPing: true,
      kind: 'generate',
    });
  }

  async function ping(sessionID: string): Promise<void> {
    pings.push({ sessionID, at: clock });
    const behavior: Behavior = queue.shift() ?? { kind: 'respond' };
    const sent = () =>
      engine.requestSent(sessionID, { requestedTtl: requested, isPing: true, pingPrompt: true });
    // A checked ping's request reaches the engine only once the verdict lets it go out.
    if (behavior.kind !== 'check' && behavior.kind !== 'unmanaged') sent();
    switch (behavior.kind) {
      case 'reject': {
        throw new Error('network');
      }
      case 'silent': {
        return;
      }
      case 'hold': {
        await new Promise<void>((resolve) => held.push(resolve));
        await engine.responseObserved(sessionID, {
          usage: hit,
          ok: true,
          isPing: true,
          kind: 'generate',
          model: behavior.model,
        });
        return;
      }
      case 'respond-then-hold': {
        await engine.responseObserved(sessionID, {
          usage: hit,
          ok: true,
          isPing: true,
          kind: 'generate',
        });
        await new Promise<void>((resolve) => held.push(resolve));
        return;
      }
      case 'check': {
        await behavior.before?.();
        const verdict = engine.pingVerdict(sessionID);
        verdicts.push(verdict);
        if (verdict) {
          await behavior.afterVerdict?.();
          engine.pingSkipped(sessionID, verdict);
          return;
        }
        sent();
        await engine.responseObserved(sessionID, {
          usage: hit,
          ok: true,
          isPing: true,
          kind: 'generate',
        });
        return;
      }
      case 'unmanaged': {
        await unmanagedPing(sessionID, behavior, sent);
        return;
      }
      case 'host-retry': {
        await engine.responseObserved(sessionID, {
          usage: undefined,
          ok: false,
          isPing: true,
          kind: 'generate',
        });
        clock += behavior.gapMs;
        engine.requestSent(sessionID, {
          requestedTtl: requested,
          isPing: true,
          pingPrompt: behavior.pingPrompt ?? true,
        });
        behavior.between?.();
        await engine.responseObserved(sessionID, {
          usage: behavior.retry.usage,
          ok: behavior.retry.ok,
          isPing: true,
          kind: 'generate',
          model: behavior.retry.model,
        });
        return;
      }
      case 'notok-then-reject': {
        await engine.responseObserved(sessionID, {
          usage: undefined,
          ok: false,
          isPing: true,
          kind: 'generate',
        });
        throw new Error('http 500');
      }
      case 'respond': {
        await engine.responseObserved(sessionID, {
          usage: behavior.usage ?? hit,
          ok: behavior.ok ?? true,
          isPing: true,
          kind: 'generate',
          model: behavior.model,
        });
        return;
      }
      default: {
        throw new Error(`unknown behavior: ${String(behavior satisfies never)}`);
      }
    }
  }

  const runDue = async (stepClock: boolean, target: number) => {
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, t]) => t.at <= target)
        .toSorted((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      timers.delete(due[0]);
      if (stepClock) clock = Math.max(clock, due[1].at);
      due[1].fn();
      await flush();
    }
  };

  return {
    engine,
    ledger,
    settings,
    pings,
    changes,
    queue,
    held,
    verdicts,
    /** Moves the clock without running timers, as time passing inside a host call. */
    pass(ms: number) {
      clock += ms;
    },
    get clock() {
      return clock;
    },
    get timerCount() {
      return timers.size;
    },
    get isChildCalls() {
      return isChildCalls;
    },
    setChild(value: boolean) {
      isChildResult = value;
    },
    failChildLookup(value: boolean) {
      isChildFails = value;
    },
    failSettings(value: boolean) {
      settingsFails = value;
    },
    gateSettings(gate: (() => Promise<void>) | undefined) {
      settingsGate = gate;
    },
    flush,
    /** Moves the clock forward, running timers in due order as the clock reaches each. */
    async advance(ms: number) {
      const target = clock + ms;
      await runDue(true, target);
      clock = target;
      await flush();
    },
    /** Moves the clock in one jump (a stalled event loop), then runs whatever is due. */
    async jump(ms: number) {
      clock += ms;
      await runDue(false, clock);
      await flush();
    },
    async request(
      sessionID: string,
      usage: CacheUsage | undefined,
      ttl: Ttl | null = requested,
      extra: {
        kind?: RequestKind;
        stopReason?: string;
        split?: boolean;
        keptWarm?: KeptWarm;
        model?: ModelRef;
      } = {}
    ) {
      const model = extra.model ?? MODEL;
      engine.requestSent(sessionID, {
        requestedTtl: ttl,
        isPing: false,
        kind: extra.kind,
        split: extra.split,
        keptWarm: extra.keptWarm,
        model,
      });
      await flush();
      await engine.responseObserved(sessionID, {
        usage,
        ok: usage !== undefined,
        isPing: false,
        kind: extra.kind ?? 'primary',
        stopReason: extra.stopReason,
        model,
      });
      await flush();
    },
  };
}

describe('keepalive engine: scheduling', () => {
  test('does not ping a partially cached first turn when writes are explicitly zero', async () => {
    const h = harness({ settings: { minContextTokens: 1000 } });
    const usage = parseOpenAiUsageFromJson({
      usage: {
        prompt_tokens: 21_882,
        prompt_tokens_details: { cached_tokens: 7551, cache_write_tokens: 0 },
      },
    });
    await h.request('s1', usage, '5m');
    expect(h.engine.snapshot('s1')).toMatchObject({
      contextTokens: 21_882,
      lastCache: { read: 7551, total: 21_882 },
      nextPingAt: null,
      skipReason: 'insufficient-cache',
    });
    await h.advance(4 * MIN);
    expect(h.pings).toHaveLength(0);
  });

  test('a later turn with enough cache coverage resumes the schedule at the hit threshold', async () => {
    const h = harness({ settings: { minContextTokens: 1000 } });
    const partial: CacheUsage = {
      ...pureRead,
      inputTokens: 2000,
      cacheReadTokens: 8000,
      cacheWriteReported: true,
    };
    await h.request('s1', partial, '5m');
    expect(h.engine.snapshot('s1').skipReason).toBe('insufficient-cache');
    await h.request('s1', { ...partial, inputTokens: 1000, cacheWriteTokens: 1000 }, '5m');
    expect(h.engine.snapshot('s1')).toMatchObject({ skipReason: null, nextPingAt: 4 * MIN });
  });

  test('a read-only usage report does not prove that fresh input was not cached', async () => {
    const h = harness({ settings: { minContextTokens: 1000 } });
    const usage = parseOpenAiUsageFromJson({
      usage: { prompt_tokens: 21_882, prompt_tokens_details: { cached_tokens: 7551 } },
    });
    await h.request('s1', usage, '5m');
    expect(h.engine.snapshot('s1')).toMatchObject({ skipReason: null, nextPingAt: 4 * MIN });
  });

  test('a kept-warm model keeps its existing schedule even with explicit zero writes', async () => {
    const h = harness({ settings: { minContextTokens: 1000 } });
    await h.request('s1', { ...noCache, cacheWriteReported: true }, '30m', {
      keptWarm: { by: 'savant', wire: 'openai-chat' },
    });
    expect(h.engine.snapshot('s1')).toMatchObject({
      skipReason: null,
      nextPingAt: PING_OFFSET_MS['30m'],
    });
  });

  test('a compaction can stop an armed schedule, and title usage cannot restart it', async () => {
    const h = harness();
    await h.request('s1', write1h);
    expect(h.timerCount).toBe(1);
    await h.request(
      's1',
      { ...pureRead, inputTokens: 60_000, cacheReadTokens: 30_000, cacheWriteReported: true },
      '1h',
      {
        kind: 'compaction',
      }
    );
    expect(h.engine.snapshot('s1')).toMatchObject({
      skipReason: 'insufficient-cache',
      nextPingAt: null,
    });
    await h.request('s1', write1h, '1h', { kind: 'title' });
    expect(h.engine.snapshot('s1').skipReason).toBe('insufficient-cache');
    await h.advance(50 * MIN);
    expect(h.pings).toHaveLength(0);
  });

  test('1h detected: pings at 50m, 100m, ... and stops after maxPings', async () => {
    const h = harness();
    await h.request('s1', write1h);
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '1h',
      ttlSource: 'detected',
      lastRequestAt: 0,
      expiresAt: TTL_MS['1h'],
      nextPingAt: 50 * MIN,
      pingsUsed: 0,
      maxPings: 5,
      minContextTokens: 50_000,
      skipReason: null,
      contextTokens: 80_100,
    });

    await h.advance(50 * MIN - 1);
    expect(h.pings).toHaveLength(0);
    await h.advance(1);
    expect(h.pings).toEqual([{ sessionID: 's1', at: 50 * MIN }]);
    expect(h.engine.snapshot('s1')).toMatchObject({
      pingsUsed: 1,
      lastPing: 'hit',
      lastRequestAt: 50 * MIN,
      nextPingAt: 100 * MIN,
    });

    await h.advance(50 * MIN);
    expect(h.pings.map((p) => p.at)).toEqual([50 * MIN, 100 * MIN]);

    await h.advance(150 * MIN);
    expect(h.pings.map((p) => p.at)).toEqual([50, 100, 150, 200, 250].map((m) => m * MIN));
    expect(h.engine.snapshot('s1')).toMatchObject({
      pingsUsed: 5,
      lastPing: 'hit',
      skipReason: 'exhausted',
      nextPingAt: null,
    });

    await h.advance(5 * 60 * MIN);
    expect(h.pings).toHaveLength(5);
    expect(h.timerCount).toBe(0);
  });

  test('5m session pings every 4m', async () => {
    const h = harness();
    await h.request('s1', write5m, '5m');
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '5m',
      ttlSource: 'detected',
      nextPingAt: 4 * MIN,
    });
    await h.advance(12 * MIN);
    expect(h.pings.map((p) => p.at)).toEqual([4 * MIN, 8 * MIN, 12 * MIN]);
    expect(h.engine.snapshot('s1').pingsUsed).toBe(3);
  });

  test('hybrid requested falls back to 5m schedule', async () => {
    const h = harness();
    await h.request('s1', writeNoBreakdown, '5m');
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '5m',
      ttlSource: 'requested',
      expiresAt: TTL_MS['5m'],
      nextPingAt: PING_OFFSET_MS['5m'],
    });
    await h.advance(4 * MIN);
    expect(h.pings).toHaveLength(1);
  });

  test('30m requested pings at 25m and stays requested without a breakdown', async () => {
    const h = harness();
    await h.request('s1', writeNoBreakdown, '30m');
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '30m',
      ttlSource: 'requested',
      expiresAt: TTL_MS['30m'],
      nextPingAt: 25 * MIN,
    });
    await h.advance(25 * MIN - 1);
    expect(h.pings).toHaveLength(0);
    await h.advance(1);
    expect(h.pings).toEqual([{ sessionID: 's1', at: 25 * MIN }]);
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '30m',
      ttlSource: 'requested',
      lastPing: 'hit',
    });
  });

  test('a detected Claude 1h gives way to a requested 30m after a switch to GPT', async () => {
    const h = harness();
    await h.request('s1', write1h, '1h');
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '1h', ttlSource: 'detected' });
    await h.advance(10 * MIN);
    await h.request('s1', writeNoBreakdown, '30m');
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '30m',
      ttlSource: 'requested',
      expiresAt: 10 * MIN + TTL_MS['30m'],
      nextPingAt: 35 * MIN,
    });
    await h.advance(25 * MIN);
    expect(h.pings).toEqual([{ sessionID: 's1', at: 35 * MIN }]);
  });

  test('a detected GPT 12h gives way to a requested 5m after a switch to Claude', async () => {
    const h = harness();
    await h.request('s1', write12h, '12h');
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '12h', ttlSource: 'detected' });
    await h.advance(MIN);
    await h.request('s1', writeNoBreakdown, '5m');
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '5m',
      ttlSource: 'requested',
      nextPingAt: MIN + PING_OFFSET_MS['5m'],
    });
  });

  test('GPT hybrid split detects 30m', async () => {
    const h = harness();
    await h.request('s1', writeGptSplit, '30m', { split: true });
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '30m',
      ttlSource: 'detected',
      nextPingAt: PING_OFFSET_MS['30m'],
    });
  });

  test('GPT 1h mode detects 12h and pings at 10h', async () => {
    const h = harness();
    await h.request('s1', write12h, '12h');
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '12h',
      ttlSource: 'detected',
      nextPingAt: 600 * MIN,
    });
  });

  test('GPT 1h mode keeps 12h when a 30m tail is also written', async () => {
    const h = harness();
    await h.request('s1', { ...write12h, write30mTokens: 39, write12hTokens: 31_516 }, '12h');
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '12h',
      ttlSource: 'detected',
      nextPingAt: 600 * MIN,
    });
  });

  test('GPT 1h mode on a route that ignores the breakpoint detects 30m', async () => {
    const h = harness();
    await h.request('s1', { ...write12h, write30mTokens: 27_913, write12hTokens: 0 }, '12h');
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '30m',
      ttlSource: 'detected',
      nextPingAt: PING_OFFSET_MS['30m'],
    });
  });

  test('a detected GPT 12h gives way to a requested 5m on a compaction turn', async () => {
    const h = harness();
    await h.request('s1', write12h, '12h');
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '12h', ttlSource: 'detected' });
    await h.advance(MIN);
    await h.request('s1', writeNoBreakdown, '5m', { kind: 'compaction' });
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '5m',
      ttlSource: 'requested',
      nextPingAt: MIN + PING_OFFSET_MS['5m'],
    });
  });

  test('a detected 12h survives a pure read on the same family', async () => {
    const h = harness();
    await h.request('s1', write12h, '12h');
    await h.advance(MIN);
    await h.request('s1', pureRead, '12h');
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '12h', ttlSource: 'detected' });
  });

  test('a GPT 30m detected on a Claude-pinned alias survives the next 5m turn', async () => {
    const h = harness();
    await h.request('s1', { ...write12h, write30mTokens: 80_000, write12hTokens: 0 }, '5m');
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '30m', ttlSource: 'detected' });
    await h.advance(MIN);
    h.engine.requestSent('s1', { requestedTtl: '5m', isPing: false, model: MODEL });
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '30m', ttlSource: 'detected' });
    await h.engine.responseObserved('s1', {
      usage: pureRead,
      ok: true,
      isPing: false,
      kind: 'primary',
      model: MODEL,
    });
    await h.flush();
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '30m',
      ttlSource: 'detected',
      nextPingAt: MIN + 25 * MIN,
    });
  });

  test('a GPT 30m detected on a Claude-pinned alias survives the next 1h turn', async () => {
    const h = harness();
    await h.request('s1', { ...write12h, write30mTokens: 80_000, write12hTokens: 0 }, '1h');
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '30m', ttlSource: 'detected' });
    await h.advance(MIN);
    await h.request('s1', pureRead, '1h');
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '30m',
      ttlSource: 'detected',
      nextPingAt: MIN + 25 * MIN,
    });
  });

  test('a detected GPT 12h gives way to a requested 30m after a route switch', async () => {
    const h = harness();
    const routeA: ModelRef = { providerID: 'openai', id: 'gpt-6' };
    const routeB: ModelRef = { providerID: 'omniroute', id: 'gpt-6' };
    await h.request('s1', write12h, '12h', { model: routeA });
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '12h', ttlSource: 'detected' });
    await h.advance(MIN);
    await h.request('s1', writeNoBreakdown, '30m', { model: routeB });
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '30m',
      ttlSource: 'requested',
      nextPingAt: MIN + 25 * MIN,
    });
  });

  test('a detected Claude 1h gives way to a requested 5m after a route switch', async () => {
    const h = harness();
    const routeA: ModelRef = { providerID: 'omniroute', id: 'claude-sonnet-5-5' };
    const routeB: ModelRef = { providerID: 'openrouter', id: 'anthropic/claude-sonnet-5-5' };
    await h.request('s1', write1h, '1h', { model: routeA });
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '1h', ttlSource: 'detected' });
    await h.advance(MIN);
    await h.request('s1', writeNoBreakdown, '5m', { model: routeB });
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '5m',
      ttlSource: 'requested',
      nextPingAt: MIN + 4 * MIN,
    });
  });

  test('a family switch shows the requested TTL while the turn is in flight', async () => {
    const h = harness();
    await h.request('s1', write12h, '12h');
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '12h', ttlSource: 'detected' });
    await h.advance(MIN);
    h.engine.requestSent('s1', { requestedTtl: '5m', isPing: false, model: MODEL });
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '5m', ttlSource: 'requested' });
  });

  test('GPT 1h mode keeps a detected 12h when the next turn writes only a small 30m tail', async () => {
    // Probe 2026-12-21, OpenRouter, openai/gpt-6-luna: turn 2 ends in an image-only user message.
    const h = harness({ settings: { minContextTokens: 10_000 } });
    const turn1: CacheUsage = {
      ...write12h,
      inputTokens: 3,
      cacheReadTokens: 0,
      cacheWriteTokens: 30_610,
      write12hTokens: 30_610,
      write30mTokens: 0,
    };
    const turn2: CacheUsage = {
      ...write12h,
      inputTokens: 3,
      cacheReadTokens: 30_610,
      cacheWriteTokens: 52,
      write12hTokens: 0,
      write30mTokens: 52,
    };
    await h.request('s1', turn1, '12h');
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '12h', ttlSource: 'detected' });
    await h.advance(MIN);
    await h.request('s1', turn2, '12h');
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '12h',
      ttlSource: 'detected',
      nextPingAt: MIN + 600 * MIN,
    });
  });

  test('GPT 1h mode keeps a detected 12h when the 30m tail is exactly a tenth of the context', async () => {
    const h = harness();
    await h.request('s1', write12h, '12h');
    await h.advance(MIN);
    await h.request(
      's1',
      {
        ...write12h,
        inputTokens: 0,
        cacheReadTokens: 90_000,
        cacheWriteTokens: 10_000,
        write30mTokens: 10_000,
        write12hTokens: 0,
      },
      '12h'
    );
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '12h',
      ttlSource: 'detected',
      nextPingAt: MIN + 600 * MIN,
    });
  });

  test('GPT 1h mode detects 30m when the 30m tail is most of the write', async () => {
    const h = harness();
    await h.request(
      's1',
      { ...write12h, cacheWriteTokens: 71_000, write30mTokens: 70_000, write12hTokens: 1000 },
      '12h'
    );
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '30m',
      ttlSource: 'detected',
      nextPingAt: PING_OFFSET_MS['30m'],
    });
  });

  test('12h requested pings at 10h and stays requested without a breakdown', async () => {
    const h = harness();
    await h.request('s1', writeNoBreakdown, '12h');
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '12h',
      ttlSource: 'requested',
      expiresAt: TTL_MS['12h'],
      nextPingAt: 600 * MIN,
    });
    await h.advance(600 * MIN - 1);
    expect(h.pings).toHaveLength(0);
    await h.advance(1);
    expect(h.pings).toEqual([{ sessionID: 's1', at: 600 * MIN }]);
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '12h',
      ttlSource: 'requested',
      lastPing: 'hit',
    });
  });

  test('granted 1h overrides requested 5m', async () => {
    const h = harness();
    await h.request('s1', write1h, '5m');
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '1h',
      ttlSource: 'detected',
      nextPingAt: PING_OFFSET_MS['1h'],
    });
    await h.advance(4 * MIN);
    expect(h.pings).toHaveLength(0);
  });

  test('pure read keeps previous ttl', async () => {
    const h = harness();
    await h.request('s1', write1h);
    await h.advance(10 * MIN);
    await h.request('s1', pureRead, '5m');
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '1h',
      ttlSource: 'detected',
      lastRequestAt: 10 * MIN,
      nextPingAt: 60 * MIN,
      pingsUsed: 0,
    });
  });

  test('a pure read with no ttl seen yet falls back to the requested ttl', async () => {
    const h = harness();
    await h.request('s1', pureRead, '5m');
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '5m',
      ttlSource: 'requested',
      nextPingAt: 4 * MIN,
    });
  });

  test('no ping before cache activity is seen', async () => {
    const h = harness();
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: null,
      ttlSource: null,
      contextTokens: null,
      skipReason: 'no-cache-seen',
      nextPingAt: null,
      minContextTokens: BUILTIN_DEFAULTS.minContextTokens,
    });
    h.engine.requestSent('s1', { requestedTtl: '5m', isPing: false });
    await h.flush();
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: null,
      contextTokens: null,
      skipReason: 'no-cache-seen',
    });

    await h.engine.responseObserved('s1', {
      usage: noCache,
      ok: true,
      isPing: false,
      kind: 'primary',
    });
    await h.flush();
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: null,
      contextTokens: 80_100,
      skipReason: 'no-cache-seen',
      nextPingAt: null,
    });
    await h.advance(120 * MIN);
    expect(h.pings).toHaveLength(0);
  });

  test('small context skips', async () => {
    const h = harness();
    await h.request('s1', smallWrite);
    expect(h.engine.snapshot('s1')).toMatchObject({
      contextTokens: 31_000,
      skipReason: 'small-context',
      nextPingAt: null,
    });
    await h.advance(120 * MIN);
    expect(h.pings).toHaveLength(0);
  });

  test('child session never pinged', async () => {
    const h = harness({ child: true });
    await h.request('c1', write1h);
    await h.request('c1', write1h);
    expect(h.engine.snapshot('c1')).toMatchObject({ skipReason: 'child', nextPingAt: null });
    expect(h.isChildCalls).toBe(1);
    await h.advance(120 * MIN);
    expect(h.pings).toHaveLength(0);
  });

  test('keepalive disabled, then reevaluate after enabling schedules a ping', async () => {
    const h = harness({ settings: { keepalive: false } });
    await h.request('s1', write1h);
    expect(h.engine.snapshot('s1')).toMatchObject({ skipReason: 'disabled', nextPingAt: null });
    await h.advance(30 * MIN);
    expect(h.pings).toHaveLength(0);

    h.settings.keepalive = true;
    await h.engine.reevaluate();
    expect(h.engine.snapshot('s1')).toMatchObject({ skipReason: null, nextPingAt: 50 * MIN });
    await h.advance(20 * MIN);
    expect(h.pings).toEqual([{ sessionID: 's1', at: 50 * MIN }]);
  });

  test('changing minContextTokens via reevaluate updates the snapshot field', async () => {
    const h = harness();
    await h.request('s1', write1h);
    expect(h.engine.snapshot('s1').minContextTokens).toBe(50_000);

    h.settings.minContextTokens = 100_000;
    await h.engine.reevaluate('s1');
    expect(h.engine.snapshot('s1')).toMatchObject({
      minContextTokens: 100_000,
      skipReason: 'small-context',
    });
    expect(h.changes.at(-1)).toMatchObject({ minContextTokens: 100_000 });
  });

  test('lowering maxPings below used ends the run', async () => {
    const h = harness();
    await h.request('s1', write1h);
    await h.advance(100 * MIN);
    expect(h.engine.snapshot('s1').pingsUsed).toBe(2);

    h.settings.maxPings = 1;
    await h.engine.reevaluate('s1');
    expect(h.engine.snapshot('s1')).toMatchObject({
      skipReason: 'exhausted',
      nextPingAt: null,
      maxPings: 1,
    });
    expect(h.timerCount).toBe(0);
    await h.advance(120 * MIN);
    expect(h.pings).toHaveLength(2);
  });

  test('two sessions are scheduled independently', async () => {
    const h = harness();
    await h.request('a', write1h);
    await h.advance(2 * MIN);
    await h.request('b', write5m, '5m');

    await h.advance(4 * MIN);
    expect(h.pings).toEqual([{ sessionID: 'b', at: 6 * MIN }]);
    expect(h.engine.snapshot('a')).toMatchObject({ pingsUsed: 0, nextPingAt: 50 * MIN });
    expect(h.engine.snapshot('b')).toMatchObject({
      pingsUsed: 1,
      lastRequestAt: 6 * MIN,
      nextPingAt: 10 * MIN,
    });

    await h.request('a', pureRead);
    await h.advance(4 * MIN);
    expect(h.pings.map((p) => `${p.sessionID}@${p.at / MIN}`)).toEqual(['b@6', 'b@10']);
    expect(h.engine.snapshot('a')).toMatchObject({ lastRequestAt: 6 * MIN, nextPingAt: 56 * MIN });
  });
});

describe('keepalive engine: ping outcomes', () => {
  test('miss stops keepalive until next real request', async () => {
    const h = harness();
    await h.request('s1', write1h);
    await h.advance(50 * MIN);
    await h.advance(50 * MIN);
    expect(h.engine.snapshot('s1')).toMatchObject({ lastPing: 'hit', pingsUsed: 2 });

    // Third ping misses: read 1 000 of an 80 100-token context
    h.queue.push({ kind: 'respond', usage: miss });
    await h.advance(50 * MIN);
    expect(h.pings).toHaveLength(3);
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: 'miss',
      skipReason: 'missed',
      nextPingAt: null,
      lastRequestAt: 100 * MIN,
    });
    await h.advance(5 * 60 * MIN);
    expect(h.pings).toHaveLength(3);

    h.engine.requestSent('s1', { requestedTtl: '1h', isPing: false });
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: null,
      pingsUsed: 0,
      skipReason: null,
    });
    await h.flush();
    await h.engine.responseObserved('s1', {
      usage: write1h,
      ok: true,
      isPing: false,
      kind: 'primary',
    });
    await h.flush();
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: null,
      skipReason: null,
      pingsUsed: 0,
      nextPingAt: h.clock + 50 * MIN,
    });
    await h.advance(50 * MIN);
    expect(h.pings).toHaveLength(4);
  });

  test('a retry that cannot land before the expiry says so instead of stopping silently', async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);

    // The ping resolves without a response ever being observed, so it counts as failed.
    h.queue.push({ kind: 'silent' });
    await h.advance(PING_OFFSET_MS['5m']);
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: 'failed',
      nextPingAt: h.clock + RETRY_DELAY_MS,
      skipReason: null,
    });

    // The retry fails too, and a further retry would land past the expiry cutoff.
    h.queue.push({ kind: 'silent' });
    await h.advance(RETRY_DELAY_MS);
    expect(h.pings).toHaveLength(2);
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: 'failed',
      nextPingAt: null,
      // Below maxPings, so `exhausted` would be wrong: nothing can land in time.
      skipReason: 'too-late',
    });
  });

  test('hit threshold is 90% of the context seen before the ping', async () => {
    const h = harness();
    await h.request('s1', write1h);
    const context = 80_100;
    h.queue.push({ kind: 'respond', usage: { ...hit, cacheReadTokens: 0.9 * context } });
    await h.advance(50 * MIN);
    expect(h.engine.snapshot('s1').lastPing).toBe('hit');
    h.queue.push({ kind: 'respond', usage: { ...hit, cacheReadTokens: 0.9 * context - 1 } });
    await h.advance(50 * MIN);
    expect(h.engine.snapshot('s1').lastPing).toBe('miss');
  });

  test('a ping does not change the tracked context size', async () => {
    const h = harness();
    await h.request('s1', write1h);
    h.queue.push({
      kind: 'respond',
      usage: { ...hit, inputTokens: 10_000, cacheReadTokens: 90_000 },
    });
    await h.advance(50 * MIN);
    expect(h.engine.snapshot('s1').contextTokens).toBe(80_100);
  });

  test('failed ping retries within expiry, else stops', async () => {
    const h = harness();
    await h.request('s1', write5m, '5m');

    h.queue.push(
      { kind: 'reject' },
      { kind: 'respond', usage: { ...write5m, cacheReadTokens: 80_100 } }
    );
    await h.advance(4 * MIN);
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: 'failed',
      pingsUsed: 1,
      lastRequestAt: 0,
      nextPingAt: 4 * MIN + RETRY_DELAY_MS,
    });
    await h.advance(RETRY_DELAY_MS - 1);
    expect(h.pings).toHaveLength(1);
    await h.advance(1);
    expect(h.pings.map((p) => p.at)).toEqual([4 * MIN, 4 * MIN + RETRY_DELAY_MS]);
    expect(h.engine.snapshot('s1')).toMatchObject({ lastPing: 'hit', pingsUsed: 2 });

    // Fresh run: 240s ping fails, 270s retry fails, next retry (300s) is past 285s
    const g = harness();
    await g.request('s1', write5m, '5m');
    g.queue.push({ kind: 'reject' }, { kind: 'reject' }, { kind: 'reject' });
    await g.advance(10 * MIN);
    expect(g.pings.map((p) => p.at)).toEqual([4 * MIN, 4 * MIN + RETRY_DELAY_MS]);
    expect(g.engine.snapshot('s1')).toMatchObject({
      lastPing: 'failed',
      pingsUsed: 2,
      nextPingAt: null,
    });
    expect(4 * MIN + 2 * RETRY_DELAY_MS).toBeGreaterThan(TTL_MS['5m'] - EXPIRY_MARGIN_MS);
    expect(g.timerCount).toBe(0);
  });

  test('a failure is counted once whether the response is not ok, the call rejects, or both', async () => {
    const h = harness();
    await h.request('s1', write1h);
    h.queue.push({ kind: 'notok-then-reject' });
    await h.advance(50 * MIN);
    expect(h.engine.snapshot('s1')).toMatchObject({ lastPing: 'failed', pingsUsed: 1 });
    expect(h.timerCount).toBe(1);
    await h.advance(RETRY_DELAY_MS);
    expect(h.pings).toHaveLength(2);
    expect(h.engine.snapshot('s1')).toMatchObject({ lastPing: 'hit', pingsUsed: 2 });

    const g = harness();
    await g.request('s1', write1h);
    g.queue.push({ kind: 'respond', ok: false, usage: undefined });
    await g.advance(50 * MIN);
    expect(g.engine.snapshot('s1')).toMatchObject({
      lastPing: 'failed',
      pingsUsed: 1,
      lastRequestAt: 0,
    });
  });

  test('a ping that resolves without a response being observed counts as failed', async () => {
    const h = harness();
    await h.request('s1', write1h);
    h.queue.push({ kind: 'silent' });
    await h.advance(50 * MIN);
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: 'failed',
      pingsUsed: 1,
      lastRequestAt: 0,
      nextPingAt: 50 * MIN + RETRY_DELAY_MS,
    });
  });

  test('retries count toward maxPings', async () => {
    const h = harness({ settings: { maxPings: 2 } });
    await h.request('s1', write1h);
    h.queue.push({ kind: 'reject' });
    await h.advance(50 * MIN + RETRY_DELAY_MS);
    expect(h.pings).toHaveLength(2);
    expect(h.engine.snapshot('s1')).toMatchObject({
      pingsUsed: 2,
      lastPing: 'hit',
      skipReason: 'exhausted',
    });
    await h.advance(5 * 60 * MIN);
    expect(h.pings).toHaveLength(2);
  });

  test('a host retry that hits after a failed ping attempt confirms the cache and cancels the engine retry', async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    let retrySentAt = 0;
    h.queue.push({
      kind: 'host-retry',
      gapMs: 2000,
      retry: { usage: hit, ok: true },
      between: () => {
        retrySentAt = h.clock;
      },
    });
    await h.advance(PING_OFFSET_MS['5m']);
    expect(retrySentAt).toBe(PING_OFFSET_MS['5m'] + 2000);
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: 'hit',
      lastRequestAt: retrySentAt,
      expiresAt: retrySentAt + TTL_MS['5m'],
      nextPingAt: retrySentAt + PING_OFFSET_MS['5m'],
      pingsUsed: 1,
    });
    await h.advance(RETRY_DELAY_MS);
    expect(h.pings).toHaveLength(1);
    expect(h.ledger.calls.filter(([name]) => name === 'pingCharged')).toHaveLength(1);
  });

  test('a host retry that also fails keeps the engine retry', async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    h.queue.push({ kind: 'host-retry', gapMs: 2000, retry: { usage: undefined, ok: false } });
    await h.advance(PING_OFFSET_MS['5m']);
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: 'failed',
      lastRequestAt: 0,
      nextPingAt: PING_OFFSET_MS['5m'] + RETRY_DELAY_MS,
    });
    await h.advance(RETRY_DELAY_MS);
    expect(h.pings.map((p) => p.at)).toEqual([
      PING_OFFSET_MS['5m'],
      PING_OFFSET_MS['5m'] + RETRY_DELAY_MS,
    ]);
    expect(h.engine.snapshot('s1')).toMatchObject({ lastPing: 'hit', pingsUsed: 2 });
  });

  test('a host retry hit after a new session turn does not move the new anchor', async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    let turnAt = 0;
    h.queue.push({
      kind: 'host-retry',
      gapMs: 2000,
      retry: { usage: hit, ok: true },
      between: () => {
        h.pass(1000);
        turnAt = h.clock;
        h.engine.requestSent('s1', { requestedTtl: '5m', isPing: false, kind: 'primary' });
      },
    });
    await h.advance(PING_OFFSET_MS['5m']);
    expect(turnAt).toBe(PING_OFFSET_MS['5m'] + 3000);
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: null,
      lastRequestAt: turnAt,
      pingsUsed: 0,
    });
  });

  test("another caller's generate after a failed ping attempt is not taken for the host's retry", async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    h.queue.push({
      kind: 'host-retry',
      gapMs: 2000,
      pingPrompt: false,
      retry: { usage: miss, ok: true },
    });
    await h.advance(PING_OFFSET_MS['5m']);
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: 'failed',
      lastRequestAt: 0,
      nextPingAt: PING_OFFSET_MS['5m'] + RETRY_DELAY_MS,
      skipReason: null,
    });
    await h.advance(RETRY_DELAY_MS);
    expect(h.pings).toHaveLength(2);
    expect(h.engine.snapshot('s1')).toMatchObject({ lastPing: 'hit', pingsUsed: 2 });
  });
});

describe("keepalive engine: another caller's generate calls", () => {
  test('one after every ping does not restore the ping budget', async () => {
    const h = harness({ settings: { maxPings: 2 } });
    await h.request('s1', write1h);
    for (let i = 0; i < 6; i++) {
      await h.advance(51 * MIN);
      await h.request('s1', pureRead, '1h', { kind: 'generate' });
    }
    expect(h.pings).toHaveLength(2);
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: 'hit',
      nextPingAt: null,
      pingsUsed: 2,
      skipReason: 'exhausted',
    });
  });

  test('one moves the expiry and the next ping', async () => {
    const h = harness();
    await h.request('s1', write1h);
    await h.advance(60 * MIN);
    await h.request('s1', pureRead, '1h', { kind: 'generate' });
    expect(h.engine.snapshot('s1')).toMatchObject({
      expiresAt: 120 * MIN,
      lastPing: 'hit',
      nextPingAt: 110 * MIN,
      pingsUsed: 1,
      skipReason: null,
    });
  });

  test('one after a miss leaves keepalive stopped', async () => {
    const h = harness();
    await h.request('s1', write1h);
    h.queue.push({ kind: 'respond', usage: miss });
    await h.advance(51 * MIN);
    const before = h.changes.length;
    await h.request('s1', pureRead, '1h', { kind: 'generate' });
    // Every snapshot on the way, since the sidebar shows them all.
    expect(h.changes.length).toBeGreaterThan(before);
    for (const snapshot of h.changes.slice(before)) {
      expect(snapshot).toMatchObject({ lastPing: 'miss', pingsUsed: 1, skipReason: 'missed' });
    }
    await h.advance(120 * MIN);
    expect(h.pings).toHaveLength(1);
  });

  test('one after a failed ping replaces its retry', async () => {
    const h = harness();
    await h.request('s1', write1h);
    h.queue.push({ kind: 'reject' });
    await h.advance(50 * MIN);
    await h.advance(RETRY_DELAY_MS / 2);
    const sentAt = h.clock;
    await h.request('s1', pureRead, '1h', { kind: 'generate' });
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: 'failed',
      nextPingAt: sentAt + PING_OFFSET_MS['1h'],
      pingsUsed: 1,
    });
    await h.advance(PING_OFFSET_MS['1h'] - 1);
    expect(h.pings).toHaveLength(1);
    await h.advance(1);
    expect(h.pings).toHaveLength(2);
  });

  test("the host's retry of a failed ping is still judged after one", async () => {
    const h = harness();
    await h.request('s1', write1h);
    h.queue.push({ kind: 'reject' });
    await h.advance(50 * MIN);
    h.pass(1000);
    await h.request('s1', pureRead, '1h', { kind: 'generate' });
    h.pass(1000);
    const sentAt = h.clock;
    h.engine.requestSent('s1', { isPing: true, pingPrompt: true, requestedTtl: '1h' });
    await h.engine.responseObserved('s1', {
      isPing: true,
      kind: 'generate',
      ok: true,
      usage: hit,
    });
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: 'hit',
      lastRequestAt: sentAt,
      nextPingAt: sentAt + PING_OFFSET_MS['1h'],
      pingsUsed: 1,
    });
  });

  // The request hook tells a ping from another call before it reads the body, so a ping can fire in between.
  test("one reported after a ping fired outdates that ping's hit", async () => {
    const h = harness();
    await h.request('s1', write1h);
    h.queue.push({ kind: 'hold' });
    await h.advance(50 * MIN);
    h.pass(1000);
    const sentAt = h.clock;
    await h.request('s1', pureRead, '1h', { kind: 'generate' });
    h.held[0]();
    await h.flush();
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: null,
      lastRequestAt: sentAt,
      nextPingAt: sentAt + PING_OFFSET_MS['1h'],
      pingsUsed: 1,
    });
  });

  test("one reported after the host's retry was sent outdates that retry's hit", async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    let sentAt = 0;
    h.queue.push({
      between: () => {
        h.pass(1000);
        sentAt = h.clock;
        h.engine.requestSent('s1', { isPing: false, kind: 'generate', requestedTtl: '5m' });
      },
      gapMs: 2000,
      kind: 'host-retry',
      retry: { ok: true, usage: hit },
    });
    await h.advance(PING_OFFSET_MS['5m']);
    expect(sentAt).toBe(PING_OFFSET_MS['5m'] + 3000);
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: 'failed',
      lastRequestAt: sentAt,
      pingsUsed: 1,
    });
  });

  test('one sent while the session waits on a tool call does not end the wait', async () => {
    const h = harness();
    await h.request('s1', write1h, '1h', { stopReason: 'tool_use' });
    await h.advance(10 * MIN);
    await h.request('s1', pureRead, '1h', { kind: 'generate' });
    expect(h.engine.snapshot('s1')).toMatchObject({
      expiresAt: 70 * MIN,
      nextPingAt: null,
      skipReason: 'busy',
    });
    await h.advance(55 * MIN);
    expect(h.pings).toHaveLength(0);
  });

  test("an answer to one the engine never heard of keeps a later ping's expiry", async () => {
    const h = harness();
    await h.request('s1', write1h);
    await h.advance(52 * MIN);
    const before = h.engine.snapshot('s1');
    expect(before).toMatchObject({ expiresAt: 110 * MIN, lastPing: 'hit', nextPingAt: 100 * MIN });
    await h.engine.responseObserved('s1', {
      isPing: false,
      kind: 'generate',
      ok: true,
      usage: pureRead,
    });
    expect(h.engine.snapshot('s1')).toEqual(before);
  });

  test.each(['primary', 'compaction'] as const)(
    'a %s request restores the ping budget and clears a miss',
    async (kind) => {
      const h = harness();
      await h.request('s1', write1h);
      h.queue.push({ kind: 'respond', usage: miss });
      await h.advance(51 * MIN);
      await h.request('s1', write1h, '1h', { kind });
      expect(h.engine.snapshot('s1')).toMatchObject({
        lastPing: null,
        nextPingAt: 101 * MIN,
        pingsUsed: 0,
        skipReason: null,
      });
    }
  );
});

describe('keepalive engine: title calls', () => {
  type Harness = ReturnType<typeof harness>;
  const idle = async (h: Harness) => {
    await h.request('s1', write1h);
    await h.advance(20 * MIN);
  };
  const pinged = async (h: Harness) => {
    await h.request('s1', write1h);
    await h.advance(55 * MIN);
  };
  const missed = async (h: Harness) => {
    await h.request('s1', write1h);
    h.queue.push({ kind: 'respond', usage: miss });
    await h.advance(55 * MIN);
  };
  const retrying = async (h: Harness) => {
    await h.request('s1', write1h);
    h.queue.push({ kind: 'reject' });
    await h.advance(50 * MIN);
    await h.advance(RETRY_DELAY_MS / 2);
  };
  const waiting = async (h: Harness) => {
    await h.request('s1', write1h, '1h', { stopReason: 'tool_use' });
    await h.advance(20 * MIN);
  };
  const inFlight = async (h: Harness) => {
    await h.request('s1', write1h);
    h.engine.requestSent('s1', {
      isPing: false,
      kind: 'primary',
      model: MODEL,
      requestedTtl: '1h',
    });
    await h.flush();
    await h.advance(MIN);
  };

  describe.each([
    ['idle', idle],
    ['pinged', pinged],
    ['stopped after a miss', missed],
    ['about to retry a failed ping', retrying],
    ['waiting on a tool call', waiting],
    ['with a turn in flight', inFlight],
  ])('on a session %s', (_label, prepare) => {
    test.each([
      ['answered ok', pureRead],
      ['that fails', undefined],
    ])('one %s changes nothing', async (_outcome, usage) => {
      const h = harness();
      await prepare(h);
      const before = h.engine.snapshot('s1');
      const emitted = h.changes.length;
      const pings = h.pings.length;
      const other: ModelRef = { id: 'gpt-6', providerID: 'openai' };
      await h.request('s1', usage, '30m', { kind: 'title', model: other });
      expect(h.engine.snapshot('s1')).toEqual(before);
      expect(h.changes).toHaveLength(emitted);

      // The timer armed before it still fires on time, and nothing else does.
      const due = before.nextPingAt;
      if (due === null) {
        await h.advance(60 * MIN);
        expect(h.pings).toHaveLength(pings);
        return;
      }
      await h.advance(due - h.clock - 1);
      expect(h.pings).toHaveLength(pings);
      await h.advance(1);
      expect(h.pings).toHaveLength(pings + 1);
    });
  });

  test.each([
    ['answered ok', pureRead],
    ['that fails', undefined],
  ])("one %s during a ping leaves the ping's hit in place", async (_outcome, usage) => {
    const h = harness();
    await h.request('s1', write1h);
    h.queue.push({ kind: 'hold' });
    await h.advance(50 * MIN);
    h.pass(1000);
    await h.request('s1', usage, '1h', { kind: 'title' });
    h.held[0]();
    await h.flush();
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: 'hit',
      lastRequestAt: 50 * MIN,
      nextPingAt: 100 * MIN,
      pingsUsed: 1,
    });
  });

  test('one answered before the turn that returns to the session does not hide the saving', async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    await h.advance(7 * MIN);
    h.engine.requestSent('s1', {
      isPing: false,
      kind: 'primary',
      model: MODEL,
      requestedTtl: '5m',
    });
    await h.request('s1', pureRead, '5m', { kind: 'title' });
    await h.engine.responseObserved('s1', {
      isPing: false,
      kind: 'primary',
      model: MODEL,
      ok: true,
      usage: pureRead,
    });
    expect(h.ledger.calls.filter(([name]) => name === 'stretchRescued')).toHaveLength(1);
  });
});

describe('keepalive engine: pings answered locally', () => {
  test('a ping built on time and not overtaken is sent', async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    h.queue.push({ kind: 'check' });
    await h.advance(PING_OFFSET_MS['5m']);
    expect(h.verdicts).toEqual([null]);
    expect(h.engine.snapshot('s1')).toMatchObject({ lastPing: 'hit', pingsUsed: 1 });
  });

  test('a ping whose request is built past the expiry margin is skipped as too late', async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    const expiresAt = TTL_MS['5m'];
    h.queue.push({
      kind: 'check',
      before: () => {
        h.pass(expiresAt - EXPIRY_MARGIN_MS + 1 - h.clock);
      },
    });
    await h.advance(PING_OFFSET_MS['5m']);
    expect(h.verdicts).toEqual(['too-late']);
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: null,
      nextPingAt: null,
      // Nothing reached the provider, so the ping is not counted.
      pingsUsed: 0,
      skipReason: 'too-late',
    });
    expect(h.ledger.calls.filter(([name]) => name === 'pingCharged')).toEqual([]);
    expect(h.timerCount).toBe(0);
    await h.advance(10 * MIN);
    expect(h.pings).toHaveLength(1);
  });

  test('the expiry margin itself is still on time', async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    h.queue.push({
      kind: 'check',
      before: () => {
        h.pass(TTL_MS['5m'] - EXPIRY_MARGIN_MS - h.clock);
      },
    });
    await h.advance(PING_OFFSET_MS['5m']);
    expect(h.verdicts).toEqual([null]);
  });

  test('a host retry of a failed ping that would land too late is skipped and not retried again', async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    h.queue.push({
      kind: 'check',
      before: async () => {
        // The first attempt is answered 529, then the host waits before its own retry.
        h.engine.requestSent('s1', { requestedTtl: '5m', isPing: true, pingPrompt: true });
        await h.engine.responseObserved('s1', {
          usage: undefined,
          ok: false,
          isPing: true,
          kind: 'generate',
        });
        h.pass(TTL_MS['5m'] - h.clock);
      },
    });
    await h.advance(PING_OFFSET_MS['5m']);
    expect(h.verdicts).toEqual(['too-late']);
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: 'failed',
      nextPingAt: null,
      // The first attempt was sent, so it still counts.
      pingsUsed: 1,
      skipReason: 'too-late',
    });
    expect(h.timerCount).toBe(0);
    await h.advance(10 * MIN);
    expect(h.pings).toHaveLength(1);
  });

  test('a late retry of an attempt that was sent but never answered is not refunded', async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    h.queue.push({
      kind: 'check',
      before: () => {
        // The first attempt went out and failed in transport, so no response reached the hook.
        h.engine.requestSent('s1', { requestedTtl: '5m', isPing: true, pingPrompt: true });
        h.pass(TTL_MS['5m'] - h.clock);
      },
    });
    await h.advance(PING_OFFSET_MS['5m']);
    expect(h.verdicts).toEqual(['too-late']);
    expect(h.engine.snapshot('s1')).toMatchObject({
      nextPingAt: null,
      pingsUsed: 1,
      skipReason: 'too-late',
    });
  });

  test('a session turn between the verdict and the skip report keeps its schedule', async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    let turnAt = 0;
    h.queue.push({
      kind: 'check',
      before: () => {
        h.pass(TTL_MS['5m'] - EXPIRY_MARGIN_MS + 1 - h.clock);
      },
      afterVerdict: async () => {
        turnAt = h.clock;
        await h.request('s1', { ...write5m, cacheReadTokens: 80_100 }, '5m');
      },
    });
    await h.advance(PING_OFFSET_MS['5m']);
    await h.flush();
    expect(h.verdicts).toEqual(['too-late']);
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastRequestAt: turnAt,
      nextPingAt: turnAt + PING_OFFSET_MS['5m'],
      skipReason: null,
    });
    expect(h.timerCount).toBe(1);
  });

  test('a ping overtaken by a session turn is skipped and the turn keeps its schedule', async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    h.queue.push({
      kind: 'check',
      before: () => {
        h.engine.requestSent('s1', { requestedTtl: '5m', isPing: false, kind: 'primary' });
      },
    });
    await h.advance(PING_OFFSET_MS['5m']);
    expect(h.verdicts).toEqual(['overtaken']);
    const turnAt = h.clock;
    await h.engine.responseObserved('s1', {
      usage: { ...write5m, cacheReadTokens: 80_100 },
      ok: true,
      isPing: false,
      kind: 'primary',
    });
    await h.flush();
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: null,
      pingsUsed: 0,
      skipReason: null,
      nextPingAt: turnAt + PING_OFFSET_MS['5m'],
    });
    await h.advance(PING_OFFSET_MS['5m']);
    expect(h.pings).toHaveLength(2);
  });

  test.each(['title', 'generate'] as const)(
    'a %s request does not overtake a ping',
    async (kind) => {
      const h = harness({ requestedTtl: '5m' });
      await h.request('s1', write5m);
      h.queue.push({
        kind: 'check',
        before: () => {
          h.engine.requestSent('s1', { requestedTtl: null, isPing: false, kind });
        },
      });
      await h.advance(PING_OFFSET_MS['5m']);
      expect(h.verdicts).toEqual([null]);
    }
  );

  test('an unknown or disposed session gets no verdict', async () => {
    const h = harness({ requestedTtl: '5m' });
    expect(h.engine.pingVerdict('nobody')).toBeNull();
    await h.request('s1', write5m);
    h.engine.dispose();
    expect(h.engine.pingVerdict('s1')).toBeNull();
    h.engine.pingSkipped('s1', 'too-late');
    expect(h.engine.snapshot('s1').skipReason).toBeNull();
  });
});

describe('keepalive engine: the model a session is kept warm for', () => {
  const OTHER: ModelRef = { providerID: 'omniroute', id: 'combo' };

  test('is the one its latest session turn went to, answered or not', async () => {
    const h = harness();
    expect(h.engine.isKeepingWarm('s1', MODEL)).toBe(false);
    await h.request('s1', write1h);
    expect(h.engine.isKeepingWarm('s1', { ...MODEL })).toBe(true);
    expect(h.engine.isKeepingWarm('s1', OTHER)).toBe(false);
    expect(h.engine.isKeepingWarm('s1', { ...MODEL, providerID: 'omniroute' })).toBe(false);

    await h.request('s1', undefined, '1h', { model: OTHER });
    expect(h.engine.isKeepingWarm('s1', OTHER)).toBe(true);
    expect(h.engine.isKeepingWarm('s1', MODEL)).toBe(false);
  });

  test.each(['title', 'generate'] as const)('is not moved by a %s request', async (kind) => {
    const h = harness();
    await h.request('s1', write1h);
    await h.request('s1', noCache, null, { kind, model: OTHER });
    expect(h.engine.isKeepingWarm('s1', MODEL)).toBe(true);
    expect(h.engine.isKeepingWarm('s1', OTHER)).toBe(false);
  });

  test('is none after a turn that asked for no TTL, or once an unmanaged ping ended the schedule', async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', pureRead, null);
    expect(h.engine.isKeepingWarm('s1', MODEL)).toBe(false);
    await h.request('s1', write5m);
    h.queue.push({ kind: 'unmanaged' });
    await h.advance(PING_OFFSET_MS['5m']);
    expect(h.engine.isKeepingWarm('s1', MODEL)).toBe(false);
  });
});

describe('keepalive engine: unmanaged pings', () => {
  const FIVE = PING_OFFSET_MS['5m'];
  const ENDED = { nextPingAt: null, skipReason: 'implicit' };
  const charges = (h: ReturnType<typeof harness>) =>
    h.ledger.calls.filter(([name]) => name === 'pingCharged');

  test('one answered locally ends the schedule and is refunded, neither failed nor charged', async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    h.queue.push({ kind: 'unmanaged' });
    await h.advance(FIVE);
    expect(h.engine.snapshot('s1')).toMatchObject({ ...ENDED, lastPing: null, pingsUsed: 0 });
    expect(charges(h)).toEqual([]);
    expect(h.timerCount).toBe(0);
    await h.advance(60 * MIN);
    expect(h.pings).toHaveLength(1);
  });

  test('a settings change does not bring the schedule back', async () => {
    const h = harness({ requestedTtl: '1h' });
    await h.request('s1', write1h);
    h.queue.push({ kind: 'unmanaged' });
    await h.advance(PING_OFFSET_MS['1h']);
    await h.engine.reevaluate();
    expect(h.engine.snapshot('s1')).toMatchObject(ENDED);
    expect(h.timerCount).toBe(0);
  });

  test('the second report of the same skip changes nothing', async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    // One ping of this stretch was sent and hit, so a second refund would show.
    await h.advance(FIVE);
    expect(h.engine.snapshot('s1').pingsUsed).toBe(1);
    let changes = 0;
    h.queue.push({
      kind: 'unmanaged',
      between: () => {
        changes = h.changes.length;
        expect(h.engine.snapshot('s1')).toMatchObject({ ...ENDED, pingsUsed: 1 });
      },
    });
    await h.advance(FIVE);
    expect(h.changes).toHaveLength(changes);
    expect(h.engine.snapshot('s1')).toMatchObject({ ...ENDED, lastPing: 'hit', pingsUsed: 1 });
  });

  test('one that was sent ends the schedule too, is not refunded and is not judged', async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    h.queue.push({ kind: 'unmanaged', sent: {} });
    await h.advance(FIVE);
    expect(h.engine.snapshot('s1')).toMatchObject({ ...ENDED, lastPing: null, pingsUsed: 1 });
    await h.advance(60 * MIN);
    expect(h.pings).toHaveLength(1);
  });

  test.each([
    ['hit', hit],
    ['miss', miss],
  ])('a sent one whose usage reads as a %s is charged and moves nothing', async (_label, usage) => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    h.queue.push({ kind: 'unmanaged', sent: { usage } });
    await h.advance(FIVE);
    expect(charges(h)).toHaveLength(1);
    expect(h.engine.snapshot('s1')).toMatchObject({
      ...ENDED,
      lastPing: null,
      lastRequestAt: 0,
      pingsUsed: 1,
    });
    expect(h.timerCount).toBe(0);
  });

  test('a sent one after a failed ping is not judged as the retry of it', async () => {
    const h = harness({ requestedTtl: '1h' });
    await h.request('s1', write1h);
    h.queue.push({ kind: 'respond', ok: false }, { kind: 'unmanaged', sent: { usage: hit } });
    await h.advance(PING_OFFSET_MS['1h'] + RETRY_DELAY_MS);
    expect(h.pings).toHaveLength(2);
    expect(h.engine.snapshot('s1')).toMatchObject({
      ...ENDED,
      lastPing: 'failed',
      lastRequestAt: 0,
      pingsUsed: 2,
    });
  });

  test("a sent host retry of a failed attempt is not judged as that ping's result", async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    h.queue.push({
      kind: 'unmanaged',
      before: async () => {
        h.engine.requestSent('s1', { requestedTtl: '5m', isPing: true, pingPrompt: true });
        await h.engine.responseObserved('s1', {
          usage: undefined,
          ok: false,
          isPing: true,
          kind: 'generate',
        });
      },
      sent: { usage: hit },
    });
    await h.advance(FIVE);
    expect(h.engine.snapshot('s1')).toMatchObject({
      ...ENDED,
      lastPing: 'failed',
      lastRequestAt: 0,
      pingsUsed: 1,
    });
    expect(h.timerCount).toBe(0);
  });

  test('a retry whose first attempt was sent is not refunded', async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    h.queue.push({
      kind: 'unmanaged',
      before: () => {
        // The first attempt was still managed; the user changed the model before the host's retry.
        h.engine.requestSent('s1', { requestedTtl: '5m', isPing: true, pingPrompt: true });
      },
    });
    await h.advance(FIVE);
    expect(h.engine.snapshot('s1')).toMatchObject({ ...ENDED, pingsUsed: 1 });
  });

  test.each(['before', 'between'] as const)(
    'a session turn sent %s the reports keeps its schedule',
    async (when) => {
      const h = harness({ requestedTtl: '5m' });
      await h.request('s1', write5m);
      let turnAt = 0;
      h.queue.push({
        kind: 'unmanaged',
        [when]: async () => {
          h.pass(1000);
          turnAt = h.clock;
          await h.request('s1', { ...write5m, cacheReadTokens: 80_100 }, '5m');
        },
      });
      await h.advance(FIVE);
      expect(h.engine.snapshot('s1')).toMatchObject({
        nextPingAt: turnAt + FIVE,
        pingsUsed: 0,
        skipReason: null,
      });
      expect(h.timerCount).toBe(1);
    }
  );

  test('the next managed turn pings again', async () => {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    h.queue.push({ kind: 'unmanaged' });
    await h.advance(FIVE);
    await h.request('s1', pureRead);
    expect(h.engine.snapshot('s1')).toMatchObject({ skipReason: null, ttl: '5m' });
    await h.advance(FIVE);
    expect(h.pings).toHaveLength(2);
    expect(h.engine.snapshot('s1')).toMatchObject({ lastPing: 'hit', pingsUsed: 1 });
  });

  test('an unknown or disposed session is left alone', async () => {
    const h = harness({ requestedTtl: '5m' });
    h.engine.pingSkipped('nobody', 'unmanaged');
    expect(h.engine.snapshot('nobody').skipReason).toBe('no-cache-seen');
    await h.request('s1', write5m);
    h.engine.dispose();
    h.engine.pingSkipped('s1', 'unmanaged');
    expect(h.engine.snapshot('s1').skipReason).toBeNull();
  });
});

describe('keepalive engine: pings on another model', () => {
  const FIVE = PING_OFFSET_MS['5m'];
  const OTHER: ModelRef = { ...MODEL, id: 'claude-opus-5-5' };
  const ENDED = { nextPingAt: null, skipReason: 'other-model' };
  const charges = (h: ReturnType<typeof harness>) =>
    h.ledger.calls.filter(([name]) => name === 'pingCharged');

  /** A 5m turn on MODEL at 0 whose first ping behaves as `behavior`. */
  async function pinged(behavior: Behavior) {
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    h.queue.push(behavior);
    await h.advance(FIVE);
    expect(h.pings).toHaveLength(1);
    return h;
  }
  const stopped = async () => pinged({ kind: 'unmanaged', reason: 'other-model' });

  test('isOtherModel is true only for a known model that differs', async () => {
    const h = harness({ requestedTtl: '5m' });
    expect(h.engine.isOtherModel('nobody', OTHER)).toBe(false);
    h.engine.requestSent('s2', { requestedTtl: '5m', isPing: false, kind: 'primary' });
    expect(h.engine.isOtherModel('s2', OTHER)).toBe(false);

    await h.request('s1', write5m);
    expect(h.engine.isOtherModel('s1', { ...MODEL })).toBe(false);
    expect(h.engine.isOtherModel('s1', { ...MODEL, providerID: 'omniroute' })).toBe(true);
    expect(h.engine.isOtherModel('s1', OTHER)).toBe(true);

    await h.request('s1', write5m, '5m', { model: OTHER });
    expect(h.engine.isOtherModel('s1', OTHER)).toBe(false);
    expect(h.engine.isOtherModel('s1', MODEL)).toBe(true);
  });

  test('one answered locally stops the schedule and is refunded, neither failed nor charged', async () => {
    const h = await stopped();
    expect(h.engine.snapshot('s1')).toMatchObject({
      ...ENDED,
      expiresAt: TTL_MS['5m'],
      lastPing: null,
      lastRequestAt: 0,
      pingsUsed: 0,
      ttl: '5m',
    });
    expect(charges(h)).toEqual([]);
    expect(h.timerCount).toBe(0);
    await h.advance(60 * MIN);
    expect(h.pings).toHaveLength(1);
  });

  test('a settings change does not bring it back', async () => {
    const h = await stopped();
    await h.engine.reevaluate();
    expect(h.engine.snapshot('s1')).toMatchObject(ENDED);
    expect(h.timerCount).toBe(0);
  });

  test.each(['title', 'generate'] as const)('a %s call does not bring it back', async (kind) => {
    const h = await stopped();
    await h.request('s1', noCache, null, { kind, model: MODEL });
    expect(h.engine.snapshot('s1')).toMatchObject(ENDED);
    await h.advance(60 * MIN);
    expect(h.pings).toHaveLength(1);
  });

  test('the savings readouts stay', async () => {
    const readout: SavingsReadout = {
      avoidedTokens: 80_000,
      netUsd: 0.1,
      pings: 1,
      priced: true,
      rescues: 1,
      returnRatio: 4,
      stretchUsd: null,
    };
    const h = harness({ requestedTtl: '5m' });
    h.ledger.setReadout(readout);
    h.ledger.setModelReadout(readout);
    await h.request('s1', write5m);
    h.queue.push({ kind: 'unmanaged', reason: 'other-model' });
    await h.advance(FIVE);
    expect(h.engine.snapshot('s1')).toMatchObject({
      ...ENDED,
      modelSavings: readout,
      savings: readout,
    });
  });

  test.each(['primary', 'compaction'] as const)('the next %s turn pings again', async (kind) => {
    const h = await stopped();
    await h.request('s1', pureRead, '5m', { kind });
    expect(h.engine.snapshot('s1').skipReason).toBeNull();
    await h.advance(FIVE);
    expect(h.pings).toHaveLength(2);
    expect(h.engine.snapshot('s1')).toMatchObject({ lastPing: 'hit', pingsUsed: 1 });
  });

  test('the turn that clears the stop does not emit it', async () => {
    const h = await stopped();
    const before = h.changes.length;
    h.engine.requestSent('s1', {
      requestedTtl: '5m',
      isPing: false,
      kind: 'primary',
      model: MODEL,
    });
    const emitted = h.changes.slice(before);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.skipReason).toBeNull();
    await h.flush();
    expect(h.engine.snapshot('s1').skipReason).toBeNull();
  });

  test.each([
    ['hit', hit],
    ['miss', miss],
  ])(
    'one that had to be sent is charged once, not judged and not refunded (%s)',
    async (_label, usage) => {
      const h = await pinged({ kind: 'unmanaged', reason: 'other-model', sent: { usage } });
      expect(charges(h)).toHaveLength(1);
      expect(h.engine.snapshot('s1')).toMatchObject({
        ...ENDED,
        lastPing: null,
        lastRequestAt: 0,
        pingsUsed: 1,
      });
    }
  );

  test('a second report of the same skip changes nothing', async () => {
    let changes: KeepaliveSnapshot[] = [];
    const h = harness({ requestedTtl: '5m' });
    await h.request('s1', write5m);
    h.queue.push({
      kind: 'unmanaged',
      reason: 'other-model',
      between: () => {
        changes = [...h.changes];
      },
    });
    await h.advance(FIVE);
    expect(changes.at(-1)).toMatchObject(ENDED);
    expect(h.changes).toEqual(changes);
  });

  test.each([
    ['hit', hit],
    ['miss', miss],
  ])(
    'a response from another model that reaches the engine unreported stops it too (%s)',
    async (_label, usage) => {
      const h = await pinged({ kind: 'respond', model: OTHER, usage });
      expect(h.engine.snapshot('s1')).toMatchObject({
        ...ENDED,
        lastPing: null,
        lastRequestAt: 0,
        pingsUsed: 1,
      });
      await h.advance(60 * MIN);
      expect(h.pings).toHaveLength(1);
    }
  );

  test('a ping whose session has no known model is judged as before', async () => {
    const h = harness({ requestedTtl: '5m' });
    h.engine.requestSent('s1', { requestedTtl: '5m', isPing: false, kind: 'primary' });
    await h.engine.responseObserved('s1', {
      usage: write5m,
      ok: true,
      isPing: false,
      kind: 'primary',
    });
    h.queue.push({ kind: 'respond', model: OTHER });
    await h.advance(FIVE);
    expect(h.engine.snapshot('s1')).toMatchObject({ lastPing: 'hit', lastRequestAt: FIVE });
  });
});

describe('keepalive engine: races and lifecycle', () => {
  test('does not ping when the timer fires after expiry', async () => {
    const h = harness();
    await h.request('s1', write5m, '5m');
    expect(h.engine.snapshot('s1').nextPingAt).toBe(4 * MIN);

    await h.jump(6 * MIN);
    expect(h.pings).toHaveLength(0);
    expect(h.engine.snapshot('s1')).toMatchObject({ nextPingAt: null, pingsUsed: 0 });
    expect(h.timerCount).toBe(0);
  });

  test('a real request during an in-flight ping wins', async () => {
    const h = harness();
    await h.request('s1', write1h);
    h.queue.push({ kind: 'hold' });
    await h.advance(50 * MIN);
    expect(h.pings).toHaveLength(1);
    expect(h.held).toHaveLength(1);

    await h.advance(2 * MIN);
    await h.request('s1', hit);
    const before = h.engine.snapshot('s1');
    expect(before).toMatchObject({ lastRequestAt: 52 * MIN, pingsUsed: 0, lastPing: null });

    h.held[0]();
    await h.flush();
    expect(h.engine.snapshot('s1')).toEqual(before);
    expect(h.pings).toHaveLength(1);
  });

  test('a stale ping that fails late does not mark the session failed', async () => {
    const h = harness();
    await h.request('s1', write1h);
    h.queue.push({ kind: 'hold' });
    await h.advance(50 * MIN);
    await h.request('s1', hit);
    const before = h.engine.snapshot('s1');
    await h.engine.responseObserved('s1', {
      usage: undefined,
      ok: false,
      isPing: true,
      kind: 'generate',
    });
    expect(h.engine.snapshot('s1')).toEqual(before);
  });

  test('a late async schedule from an older request never arms a timer', async () => {
    const h = harness();
    await h.request('s1', write1h);

    const gates: (() => void)[] = [];
    h.gateSettings(() => new Promise<void>((resolve) => gates.push(resolve)));
    h.engine.requestSent('s1', { requestedTtl: '1h', isPing: false });
    await h.advance(MIN);
    h.engine.requestSent('s1', { requestedTtl: '1h', isPing: false });
    expect(h.timerCount).toBe(0);
    expect(gates).toHaveLength(2);

    gates[1]();
    await h.flush();
    gates[0]();
    await h.flush();
    expect(h.timerCount).toBe(1);
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastRequestAt: MIN,
      nextPingAt: MIN + 50 * MIN,
    });

    h.gateSettings(undefined);
    await h.advance(49 * MIN);
    expect(h.pings).toHaveLength(0);
    await h.advance(MIN);
    expect(h.pings).toEqual([{ sessionID: 's1', at: 51 * MIN }]);
  });

  test('reevaluate during an in-flight ping does not start a second ping', async () => {
    const h = harness();
    await h.request('s1', write1h);
    h.queue.push({ kind: 'hold' });
    await h.advance(50 * MIN);
    await h.engine.reevaluate('s1');
    await h.advance(MIN);
    expect(h.pings).toHaveLength(1);
    h.held[0]();
    await h.flush();
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: 'hit',
      pingsUsed: 1,
      nextPingAt: 100 * MIN,
    });
  });

  test('dispose clears all timers', async () => {
    const h = harness();
    await h.request('a', write1h);
    await h.request('b', write5m, '5m');
    expect(h.timerCount).toBe(2);
    h.engine.dispose();
    expect(h.timerCount).toBe(0);
    await h.advance(120 * MIN);
    expect(h.pings).toHaveLength(0);
  });

  test('onChange fires only when the snapshot changes', async () => {
    const h = harness();
    await h.request('s1', write1h);
    await h.engine.reevaluate('s1');
    await h.engine.reevaluate('s1');
    expect(h.changes.length).toBeGreaterThan(0);
    for (let i = 1; i < h.changes.length; i++) {
      expect(JSON.stringify(h.changes[i])).not.toBe(JSON.stringify(h.changes[i - 1]));
    }
    const count = h.changes.length;
    await h.engine.reevaluate('s1');
    expect(h.changes).toHaveLength(count);
    expect(h.changes.at(-1)).toEqual(h.engine.snapshot('s1'));
  });
});

describe('keepalive engine: review fixes', () => {
  test('a failed real request does not extend expiry', async () => {
    /*
     * With maxPings 1, the single allowed ping may fire at 4m (scheduled from the
     * confirmed t=0 request); nothing may be sent later than expiry - margin.
     */
    const h = harness({ settings: { maxPings: 1 } });
    await h.request('s1', write5m, '5m');
    expect(h.engine.snapshot('s1')).toMatchObject({ lastRequestAt: 0, expiresAt: 5 * MIN });

    await h.advance(3 * MIN);
    h.engine.requestSent('s1', { requestedTtl: '5m', isPing: false });
    await h.flush();
    await h.engine.responseObserved('s1', {
      usage: undefined,
      ok: false,
      isPing: false,
      kind: 'primary',
    });
    await h.flush();
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastRequestAt: 0,
      expiresAt: 5 * MIN,
      pingsUsed: 0,
      nextPingAt: 4 * MIN,
    });

    await h.advance(20 * MIN);
    expect(h.pings.length).toBeLessThanOrEqual(1);
    for (const ping of h.pings) {
      expect(ping.at).toBeLessThanOrEqual(TTL_MS['5m'] - EXPIRY_MARGIN_MS);
    }
  });

  test('a failed real request after expiry schedules nothing', async () => {
    const h = harness();
    await h.request('s1', write5m, '5m');
    await h.jump(6 * MIN);
    h.engine.requestSent('s1', { requestedTtl: '5m', isPing: false });
    await h.flush();
    await h.engine.responseObserved('s1', {
      usage: undefined,
      ok: false,
      isPing: false,
      kind: 'primary',
    });
    await h.flush();
    expect(h.engine.snapshot('s1')).toMatchObject({ lastRequestAt: 0, nextPingAt: null });
    await h.advance(30 * MIN);
    expect(h.pings).toHaveLength(0);
  });

  test('a failed first turn after a switch from GPT to Claude arms no ping', async () => {
    const h = harness();
    const gpt: ModelRef = { providerID: 'openai', id: 'gpt-6' };
    await h.request('s1', write12h, '12h', { model: gpt });
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '12h', ttlSource: 'detected' });
    await h.advance(MIN);
    await h.request('s1', undefined, '5m', { model: MODEL });
    expect(h.engine.snapshot('s1')).toMatchObject({
      nextPingAt: null,
      skipReason: 'no-cache-seen',
    });
    await h.advance(10 * MIN);
    expect(h.pings).toHaveLength(0);

    await h.request('s1', writeNoBreakdown, '5m', { model: MODEL });
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '5m',
      skipReason: null,
      nextPingAt: 11 * MIN + PING_OFFSET_MS['5m'],
    });
  });

  test('a failed first turn on another model with the same requested TTL arms no ping', async () => {
    const h = harness();
    const other: ModelRef = { providerID: 'openrouter', id: 'anthropic/claude-sonnet-5-5' };
    await h.request('s1', writeNoBreakdown, '5m');
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '5m', ttlSource: 'requested' });
    await h.advance(MIN);
    await h.request('s1', undefined, '5m', { model: other });
    expect(h.engine.snapshot('s1')).toMatchObject({ nextPingAt: null });
    await h.advance(10 * MIN);
    expect(h.pings).toHaveLength(0);
  });

  test('a failed turn back on the confirmed model pings again after a failed turn on another model', async () => {
    const h = harness();
    const routeA: ModelRef = { providerID: 'openai', id: 'gpt-6' };
    const routeB: ModelRef = { providerID: 'omniroute', id: 'gpt-6' };
    await h.request('s1', write12h, '12h', { model: routeA });
    await h.advance(MIN);
    await h.request('s1', undefined, '12h', { model: routeB });
    expect(h.engine.snapshot('s1')).toMatchObject({
      nextPingAt: null,
      skipReason: 'no-cache-seen',
    });
    await h.advance(MIN);
    await h.request('s1', undefined, '12h', { model: routeA });
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastRequestAt: 0,
      skipReason: null,
      nextPingAt: PING_OFFSET_MS['12h'],
    });
  });

  test('an ok one-off call after a failed turn on another model does not arm a ping', async () => {
    const h = harness();
    const gpt: ModelRef = { providerID: 'openai', id: 'gpt-6' };
    await h.request('s1', write12h, '12h', { model: gpt });
    await h.advance(MIN);
    await h.request('s1', undefined, '5m', { model: MODEL });
    await h.advance(MIN);
    await h.request('s1', pureRead, '5m', { kind: 'generate', model: MODEL });
    expect(h.engine.snapshot('s1')).toMatchObject({ nextPingAt: null });
    await h.advance(10 * MIN);
    expect(h.pings).toHaveLength(0);
  });

  test('a first ok response on another model with no cache activity arms no ping', async () => {
    const h = harness();
    const gpt: ModelRef = { providerID: 'openai', id: 'gpt-6' };
    await h.request('s1', write12h, '12h', { model: gpt });
    await h.advance(MIN);
    await h.request('s1', noCache, '5m', { model: MODEL });
    expect(h.engine.snapshot('s1')).toMatchObject({
      nextPingAt: null,
      skipReason: 'no-cache-seen',
    });
    await h.advance(10 * MIN);
    expect(h.pings).toHaveLength(0);
  });

  test('a failed turn on the same model falls back to the confirmed turn and keeps its ping', async () => {
    const h = harness();
    await h.request('s1', write5m, '5m');
    await h.advance(MIN);
    await h.request('s1', undefined, '5m');
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastRequestAt: 0,
      skipReason: null,
      nextPingAt: PING_OFFSET_MS['5m'],
    });
  });

  test('a failed first request leaves nothing confirmed and an ok one confirms its send time', async () => {
    const h = harness();
    h.engine.requestSent('s1', { requestedTtl: '5m', isPing: false });
    await h.flush();
    await h.engine.responseObserved('s1', {
      usage: undefined,
      ok: false,
      isPing: false,
      kind: 'primary',
    });
    await h.flush();
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastRequestAt: null,
      expiresAt: null,
      nextPingAt: null,
    });

    await h.advance(MIN);
    h.engine.requestSent('s1', { requestedTtl: '5m', isPing: false });
    await h.advance(30_000);
    await h.engine.responseObserved('s1', {
      usage: write5m,
      ok: true,
      isPing: false,
      kind: 'primary',
    });
    await h.flush();
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastRequestAt: MIN,
      expiresAt: 6 * MIN,
      nextPingAt: 5 * MIN,
    });
  });

  test('an ok response without usage after a sent request moves the anchor to the send time', async () => {
    /*
     * A real stream cancelled before its usage block arrives this way (response-observer.ts keeps reading a
     * cancelled stream for the same reason). A plugin registered after this one that answers locally gives
     * the same signal, requestSent then an ok response without usage, and cannot be told apart here.
     */
    const h = harness({ settings: { maxPings: 1 } });
    await h.request('s1', write5m, '5m');
    expect(h.engine.snapshot('s1')).toMatchObject({ lastRequestAt: 0, expiresAt: 5 * MIN });

    await h.advance(3 * MIN);
    h.engine.requestSent('s1', { requestedTtl: '5m', isPing: false });
    await h.flush();
    await h.engine.responseObserved('s1', {
      usage: undefined,
      ok: true,
      isPing: false,
      kind: 'primary',
    });
    await h.flush();
    expect(h.engine.snapshot('s1')).toMatchObject({
      contextTokens: 80_100,
      lastRequestAt: 3 * MIN,
      expiresAt: 8 * MIN,
      nextPingAt: 7 * MIN,
    });
  });

  test('a rejected settings lookup never leaves a stale nextPingAt advertised', async () => {
    const h = harness();
    await h.request('s1', write1h);
    expect(h.engine.snapshot('s1').nextPingAt).toBe(50 * MIN);

    h.failSettings(true);
    await h.engine.reevaluate('s1');
    expect(h.engine.snapshot('s1').nextPingAt).toBeNull();
    expect(h.timerCount).toBe(0);
    await h.advance(20 * MIN);
    expect(h.pings).toHaveLength(0);

    h.failSettings(false);
    await h.engine.reevaluate('s1');
    expect(h.engine.snapshot('s1').nextPingAt).toBe(50 * MIN);
  });

  test('a rejected isChild lookup is treated as child for that computation and retried', async () => {
    const h = harness();
    h.failChildLookup(true);
    await h.request('s1', write1h);
    expect(h.engine.snapshot('s1')).toMatchObject({ skipReason: 'child', nextPingAt: null });
    expect(h.timerCount).toBe(0);
    const failedCalls = h.isChildCalls;
    expect(failedCalls).toBeGreaterThan(1);

    h.failChildLookup(false);
    await h.engine.reevaluate('s1');
    expect(h.isChildCalls).toBe(failedCalls + 1);
    expect(h.engine.snapshot('s1')).toMatchObject({ skipReason: null, nextPingAt: 50 * MIN });

    await h.engine.reevaluate('s1');
    await h.request('s1', pureRead);
    expect(h.isChildCalls).toBe(failedCalls + 1);
  });

  test('dispose while a schedule computation is pending', async () => {
    const h = harness();
    await h.request('s1', write1h);
    const gates: (() => void)[] = [];
    h.gateSettings(() => new Promise<void>((resolve) => gates.push(resolve)));
    h.engine.requestSent('s1', { requestedTtl: '1h', isPing: false });
    const reevaluation = h.engine.reevaluate('s1');
    await h.flush();
    expect(gates.length).toBeGreaterThan(0);

    h.engine.dispose();
    const changesAtDispose = h.changes.length;
    for (const open of gates) open();
    await reevaluation;
    await h.advance(120 * MIN);
    expect(h.timerCount).toBe(0);
    expect(h.pings).toHaveLength(0);
    expect(h.changes).toHaveLength(changesAtDispose);
  });

  test('dispose while a ping is in flight', async () => {
    const h = harness();
    await h.request('s1', write1h);
    h.queue.push({ kind: 'hold' });
    await h.advance(50 * MIN);
    expect(h.pings).toHaveLength(1);

    h.engine.dispose();
    const changesAtDispose = h.changes.length;
    h.held[0]();
    await h.flush();
    await h.advance(120 * MIN);
    expect(h.timerCount).toBe(0);
    expect(h.pings).toHaveLength(1);
    expect(h.changes).toHaveLength(changesAtDispose);
  });

  test('a timer firing inside the last 15s before expiry does not ping', async () => {
    const h = harness();
    await h.request('s1', write5m, '5m');
    await h.jump(TTL_MS['5m'] - 10_000);
    expect(h.pings).toHaveLength(0);
    expect(h.engine.snapshot('s1')).toMatchObject({ nextPingAt: null, pingsUsed: 0 });
    expect(h.timerCount).toBe(0);
  });

  test('a timer firing exactly at expiry - margin still pings', async () => {
    const h = harness();
    await h.request('s1', write5m, '5m');
    await h.jump(TTL_MS['5m'] - EXPIRY_MARGIN_MS);
    expect(h.pings).toEqual([{ sessionID: 's1', at: TTL_MS['5m'] - EXPIRY_MARGIN_MS }]);
  });
});

describe('keepalive engine: busy sessions', () => {
  test('a primary response stopping for tool_use is not pinged until the next real request', async () => {
    const h = harness();
    await h.request('s1', write1h, '1h', { stopReason: 'tool_use' });
    expect(h.engine.snapshot('s1')).toMatchObject({ skipReason: 'busy', nextPingAt: null });
    await h.advance(55 * MIN);
    expect(h.pings).toHaveLength(0);

    await h.request('s1', write1h, '1h', { stopReason: 'end_turn' });
    expect(h.engine.snapshot('s1')).toMatchObject({
      skipReason: null,
      nextPingAt: h.clock + 50 * MIN,
    });
    await h.advance(50 * MIN);
    expect(h.pings).toHaveLength(1);
  });

  test('the busy flag clears as soon as the next real request is sent', async () => {
    const h = harness();
    await h.request('s1', write1h, '1h', { stopReason: 'tool_use' });
    h.engine.requestSent('s1', { requestedTtl: '1h', isPing: false });
    await h.flush();
    expect(h.engine.snapshot('s1').skipReason).toBe(null);
  });

  test('only primary responses mark a session busy', async () => {
    const h = harness();
    await h.request('s1', write1h);
    await h.request('s1', write1h, '1h', { kind: 'generate', stopReason: 'tool_use' });
    await h.request('s1', write1h, '1h', { kind: 'title', stopReason: 'tool_use' });
    expect(h.engine.snapshot('s1').skipReason).toBe(null);
  });

  test('busy is checked right after child', async () => {
    const child = harness({ child: true });
    await child.request('s1', write1h, '1h', { stopReason: 'tool_use' });
    expect(child.engine.snapshot('s1').skipReason).toBe('child');

    const off = harness({ settings: { keepalive: false } });
    await off.request('s1', write1h, '1h', { stopReason: 'tool_use' });
    expect(off.engine.snapshot('s1').skipReason).toBe('busy');
  });
});

describe('keepalive engine: final review fixes', () => {
  test('a missed ping keeps the previous expiry anchor', async () => {
    const h = harness();
    await h.request('s1', write1h);
    h.queue.push({ kind: 'respond', usage: miss });
    await h.advance(50 * MIN);
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: 'miss',
      lastRequestAt: 0,
      expiresAt: TTL_MS['1h'],
    });
  });

  test("a hit still moves the anchor to the ping's send time", async () => {
    const h = harness();
    await h.request('s1', write1h);
    await h.advance(50 * MIN);
    expect(h.engine.snapshot('s1')).toMatchObject({ lastPing: 'hit', lastRequestAt: 50 * MIN });
  });

  test('title and non-ping generate responses do not overwrite the context size or the TTL', async () => {
    const h = harness();
    await h.request('s1', write1h);
    const small: CacheUsage = { ...write5m, cacheWriteTokens: 2000, write5mTokens: 2000 };
    await h.request('s1', small, '5m', { kind: 'title' });
    await h.request('s1', small, '5m', { kind: 'generate' });
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '1h', contextTokens: 80_100 });

    await h.request('s1', write5m, '5m', { kind: 'compaction' });
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '5m', contextTokens: 80_100 });
  });

  test('no new ping fires while the previous ping call is unsettled', async () => {
    const h = harness();
    await h.request('s1', write1h);
    h.queue.push({ kind: 'respond-then-hold' });
    await h.advance(50 * MIN);
    expect(h.pings).toHaveLength(1);
    expect(h.engine.snapshot('s1')).toMatchObject({ lastPing: 'hit', nextPingAt: 100 * MIN });

    await h.advance(52 * MIN);
    expect(h.pings).toHaveLength(1);

    h.held[0]();
    await h.flush();
    await h.advance(0);
    expect(h.pings).toHaveLength(2);
    expect(h.pings[1].at).toBe(102 * MIN);
  });
});

describe('keepalive engine: implicit-cache sessions', () => {
  test('a null requested TTL skips keepalive as implicit and records the latest cache', async () => {
    const h = harness();
    await h.request('s1', pureRead, null);
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: null,
      ttlSource: null,
      skipReason: 'implicit',
      nextPingAt: null,
      lastCache: { read: 80_000, total: 80_100 },
    });
    await h.advance(50 * MIN);
    expect(h.timerCount).toBe(0);
    expect(h.pings).toHaveLength(0);
  });

  test('a later request with a TTL clears implicit and schedules', async () => {
    const h = harness();
    await h.request('s1', pureRead, null);
    await h.request('s1', write1h, '1h');
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '1h',
      skipReason: null,
      nextPingAt: 50 * MIN,
    });
    expect(h.timerCount).toBe(1);
  });

  test('a request with a TTL does not emit the implicit skip reason it is about to clear', async () => {
    const h = harness();
    await h.request('s1', write1h, null);
    await h.advance(MIN);
    const before = h.changes.length;
    h.engine.requestSent('s1', { requestedTtl: '1h', isPing: false, kind: 'primary' });
    const emitted = h.changes.slice(before);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.skipReason).toBeNull();
    await h.flush();
    expect(h.engine.snapshot('s1')).toMatchObject({ skipReason: null });
    expect(h.engine.snapshot('s1').nextPingAt).not.toBeNull();
  });

  test('a request without a TTL keeps an implicit session implicit', async () => {
    const h = harness();
    await h.request('s1', pureRead, null);
    await h.advance(MIN);
    h.engine.requestSent('s1', { requestedTtl: null, isPing: false, kind: 'primary' });
    expect(h.changes.at(-1)?.skipReason).toBe('implicit');
  });

  test.each(['title', 'generate'] as const)(
    'a %s request with a TTL does not turn an implicit primary session into a scheduled one',
    async (kind) => {
      const h = harness();
      h.engine.requestSent('s1', { requestedTtl: null, isPing: false, kind: 'primary' });
      h.engine.requestSent('s1', { requestedTtl: '1h', isPing: false, kind });
      await h.engine.responseObserved('s1', {
        usage: pureRead,
        ok: true,
        isPing: false,
        kind: 'primary',
      });
      await h.flush();
      expect(h.engine.snapshot('s1')).toMatchObject({ skipReason: 'implicit', nextPingAt: null });
      expect(h.timerCount).toBe(0);
    }
  );

  test('a title or generate request without a TTL does not turn a scheduled session implicit', async () => {
    const h = harness();
    for (const kind of ['title', 'generate'] as const) {
      const id = `s-${kind}`;
      h.engine.requestSent(id, { requestedTtl: '1h', isPing: false, kind: 'primary' });
      h.engine.requestSent(id, { requestedTtl: null, isPing: false, kind });
      await h.engine.responseObserved(id, {
        usage: write1h,
        ok: true,
        isPing: false,
        kind: 'primary',
      });
      await h.flush();
      expect(h.engine.snapshot(id)).toMatchObject({ skipReason: null, nextPingAt: 50 * MIN });
    }
  });

  test('a compaction request does decide the requested TTL', async () => {
    const h = harness();
    await h.request('s1', pureRead, '1h');
    await h.request('s1', pureRead, null, { kind: 'compaction' });
    expect(h.engine.snapshot('s1').skipReason).toBe('implicit');
  });

  test('an unmanaged primary response turns a kept-warm session implicit and fires no ping', async () => {
    const h = harness();
    h.engine.requestSent('s1', { requestedTtl: '1h', isPing: false, kind: 'primary' });
    await h.engine.responseObserved('s1', {
      usage: pureRead,
      ok: true,
      isPing: false,
      kind: 'primary',
      unmanaged: true,
    });
    await h.flush();
    expect(h.engine.snapshot('s1')).toMatchObject({ skipReason: 'implicit', nextPingAt: null });
    expect(h.timerCount).toBe(0);
    await h.advance(60 * MIN);
    expect(h.pings).toHaveLength(0);
  });

  test.each(['title', 'generate'] as const)(
    'unmanaged on a %s response leaves the session scheduled',
    async (kind) => {
      const h = harness();
      h.engine.requestSent('s1', { requestedTtl: '1h', isPing: false, kind: 'primary' });
      await h.engine.responseObserved('s1', {
        usage: write1h,
        ok: true,
        isPing: false,
        kind: 'primary',
      });
      await h.engine.responseObserved('s1', {
        usage: write1h,
        ok: true,
        isPing: false,
        kind,
        unmanaged: true,
      });
      await h.flush();
      expect(h.engine.snapshot('s1')).toMatchObject({ skipReason: null, nextPingAt: 50 * MIN });
    }
  );

  test('implicit is checked right after child', async () => {
    const h = harness({ child: true });
    await h.request('s1', pureRead, null);
    expect(h.engine.snapshot('s1').skipReason).toBe('child');
  });

  test('lastCache follows primary responses and ignores pings and other kinds', async () => {
    const h = harness();
    expect(h.engine.snapshot('s1').lastCache).toBeNull();
    await h.request('s1', write1h);
    expect(h.engine.snapshot('s1').lastCache).toEqual({ read: 0, total: 80_100 });
    await h.request('s1', pureRead);
    expect(h.engine.snapshot('s1').lastCache).toEqual({ read: 80_000, total: 80_100 });
    const small = { ...pureRead, cacheReadTokens: 500, inputTokens: 100 };
    for (const kind of ['title', 'generate', 'compaction'] as const) {
      await h.request('s1', small, '1h', { kind });
      expect(h.engine.snapshot('s1').lastCache).toEqual({ read: 80_000, total: 80_100 });
    }

    await h.request('s1', pureRead);
    await h.advance(50 * MIN);
    expect(h.pings).toHaveLength(1);
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: 'hit',
      lastCache: { read: 80_000, total: 80_100 },
    });
  });

  test('lastCache stays null for a response without tokens', async () => {
    const h = harness();
    await h.request('s1', { ...noCache, inputTokens: 0 });
    expect(h.engine.snapshot('s1').lastCache).toBeNull();
  });
});

describe('keepalive engine: requested TTL without a write breakdown', () => {
  const mixedWrite = { ...writeNoBreakdown };
  const readOnly: CacheUsage = {
    inputTokens: 100,
    cacheReadTokens: 80_000,
    cacheWriteTokens: 500,
    outputTokens: 0,
    write5mTokens: undefined,
    write30mTokens: undefined,
    write12hTokens: undefined,
    write1hTokens: undefined,
  };

  test('1h then 5m: the TTL and expiry follow the latest request', async () => {
    const h = harness();
    await h.request('s1', mixedWrite, '1h');
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '1h',
      ttlSource: 'requested',
      expiresAt: TTL_MS['1h'],
    });
    await h.advance(10 * MIN);
    await h.request('s1', readOnly, '5m');
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '5m',
      ttlSource: 'requested',
      expiresAt: 10 * MIN + TTL_MS['5m'],
    });
  });

  test('5m then 1h: the TTL and expiry follow the latest request', async () => {
    const h = harness();
    await h.request('s1', mixedWrite, '5m');
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '5m', expiresAt: TTL_MS['5m'] });
    await h.advance(2 * MIN);
    await h.request('s1', readOnly, '1h');
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '1h',
      ttlSource: 'requested',
      expiresAt: 2 * MIN + TTL_MS['1h'],
    });
  });

  test('a detected TTL is not overridden by a later requested one', async () => {
    const h = harness();
    await h.request('s1', write1h, '1h');
    await h.request('s1', readOnly, '5m');
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '1h', ttlSource: 'detected' });
  });
});

describe('keepalive engine: savings', () => {
  type H = ReturnType<typeof harness>;
  const callsOf = (h: H, name: string) => h.ledger.calls.filter(([call]) => call === name);
  const rescues = (h: H) => callsOf(h, 'stretchRescued');
  const priced = (ref: ModelRef = MODEL) => ({ ref, reportedModel: undefined });
  const hybridWrite: CacheUsage = {
    inputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 80_000,
    outputTokens: 0,
    write5mTokens: 60_000,
    write30mTokens: undefined,
    write12hTokens: undefined,
    write1hTokens: 20_000,
  };

  /** A 5m session at t=0 (context 80_100, original expiry 5m) with a hit ping at 4m. */
  async function pingedStretch(options: Parameters<typeof harness>[0] = {}) {
    const h = harness({ requestedTtl: '5m', ...options });
    await h.request('s1', write5m);
    await h.advance(4 * MIN);
    expect(h.engine.snapshot('s1').lastPing).toBe('hit');
    return h;
  }

  /** A split turn with `turn`, a hit ping 4m later, then a split return with `back` past the original expiry. */
  async function splitPingAndReturn(h: H, turn: CacheUsage, back: CacheUsage = pureRead) {
    await h.request('s1', turn, '5m', { split: true });
    await h.advance(4 * MIN);
    expect(h.engine.snapshot('s1').lastPing).toBe('hit');
    await h.advance(3 * MIN);
    await h.request('s1', back, '5m', { split: true });
  }

  describe('rescued stretches', () => {
    test('a warm return after the original expiry counts its cache reads at the stretch TTL', async () => {
      const h = await pingedStretch();
      await h.advance(3 * MIN);
      await h.request('s1', pureRead);
      expect(rescues(h)).toEqual([['stretchRescued', 's1', priced(), 80_000, '5m', 80_100]]);
    });

    test('a return before the original expiry is no rescue', async () => {
      const h = await pingedStretch();
      await h.advance(MIN / 2);
      await h.request('s1', pureRead);
      expect(rescues(h)).toEqual([]);
    });

    test('a return just inside the margin past the original expiry is no rescue', async () => {
      const h = await pingedStretch();
      // The ping refreshed the cache at 4m, so the next ping is not due until 8m.
      await h.advance(MIN + SAVINGS_EXPIRY_MARGIN_MS - 1000);
      expect(h.pings).toHaveLength(1);
      await h.request('s1', pureRead);
      expect(rescues(h)).toEqual([]);
    });

    test('a return just past the margin is a rescue', async () => {
      const h = await pingedStretch();
      await h.advance(MIN + SAVINGS_EXPIRY_MARGIN_MS + 1000);
      await h.request('s1', pureRead);
      expect(rescues(h)).toEqual([['stretchRescued', 's1', priced(), 80_000, '5m', 80_100]]);
    });

    test('a cold return is no rescue', async () => {
      const h = await pingedStretch();
      await h.advance(3 * MIN);
      await h.request('s1', miss);
      expect(rescues(h)).toEqual([]);
    });

    test('a rescue is priced with the model of the return response', async () => {
      const h = await pingedStretch();
      await h.advance(3 * MIN);
      h.engine.requestSent('s1', { requestedTtl: '5m', isPing: false, model: MODEL });
      await h.engine.responseObserved('s1', {
        usage: pureRead,
        ok: true,
        isPing: false,
        kind: 'primary',
        model: MODEL,
        reportedModel: 'claude-sonnet-5-5-20261001',
      });
      expect(rescues(h)).toEqual([
        [
          'stretchRescued',
          's1',
          { ref: MODEL, reportedModel: 'claude-sonnet-5-5-20261001' },
          80_000,
          '5m',
          80_100,
        ],
      ]);
    });

    test('a warm return to another Claude model is no rescue', async () => {
      const other: ModelRef = { ...MODEL, id: 'claude-opus-5-5' };
      const h = await pingedStretch();
      await h.advance(3 * MIN);
      await h.request('s1', pureRead, '5m', { model: other });
      expect(rescues(h)).toEqual([]);
    });

    test('a hit ping after the model changed without a turn earns no rescue on return', async () => {
      const other: ModelRef = { ...MODEL, id: 'claude-opus-5-5' };
      const h = harness({ requestedTtl: '5m' });
      await h.request('s1', write5m, '5m', { model: MODEL });
      h.queue.push({ kind: 'respond', model: other });
      await h.advance(4 * MIN);
      expect(h.engine.snapshot('s1')).toMatchObject({ lastPing: null, skipReason: 'other-model' });
      await h.advance(3 * MIN);
      await h.request('s1', pureRead, '5m', { model: MODEL });
      expect(rescues(h)).toEqual([]);
    });

    test('a hit on the turn model still counts beside one on another model', async () => {
      const other: ModelRef = { ...MODEL, id: 'claude-opus-5-5' };
      const h = harness({ requestedTtl: '5m' });
      await h.request('s1', write5m, '5m', { model: MODEL });
      h.queue.push({ kind: 'respond', model: MODEL }, { kind: 'respond', model: other });
      await h.advance(4 * MIN);
      await h.advance(4 * MIN);
      expect(h.pings).toHaveLength(2);
      await h.request('s1', pureRead, '5m', { model: MODEL });
      expect(rescues(h)).toHaveLength(1);
    });

    test('a retried ping that hit on another model earns no rescue on return', async () => {
      const other: ModelRef = { ...MODEL, id: 'claude-opus-5-5' };
      const h = harness({ requestedTtl: '5m' });
      await h.request('s1', write5m, '5m', { model: MODEL });
      h.queue.push({
        kind: 'host-retry',
        gapMs: 2000,
        retry: { usage: hit, ok: true, model: other },
      });
      await h.advance(4 * MIN);
      expect(h.engine.snapshot('s1')).toMatchObject({
        lastPing: 'failed',
        skipReason: 'other-model',
      });
      await h.advance(3 * MIN);
      await h.request('s1', pureRead, '5m', { model: MODEL });
      expect(rescues(h)).toEqual([]);
    });

    test('a ping whose model is unknown counts as before', async () => {
      const h = harness({ requestedTtl: '5m' });
      await h.request('s1', write5m, '5m', { model: MODEL });
      await h.advance(4 * MIN);
      await h.advance(3 * MIN);
      await h.request('s1', pureRead, '5m', { model: MODEL });
      expect(rescues(h)).toHaveLength(1);
    });

    test('a stretch whose only ping missed is no rescue', async () => {
      const h = harness({ requestedTtl: '5m' });
      await h.request('s1', write5m);
      h.queue.push({ kind: 'respond', usage: miss });
      await h.advance(4 * MIN);
      expect(h.engine.snapshot('s1').lastPing).toBe('miss');
      await h.advance(3 * MIN);
      await h.request('s1', pureRead);
      expect(rescues(h)).toEqual([]);
    });

    test('a stretch whose pings all failed is no rescue', async () => {
      const h = harness({ requestedTtl: '5m' });
      await h.request('s1', write5m);
      h.queue.push({ kind: 'reject' }, { kind: 'reject' });
      await h.advance(7 * MIN);
      expect(h.pings).toHaveLength(2);
      expect(h.engine.snapshot('s1').lastPing).toBe('failed');
      await h.request('s1', pureRead);
      expect(rescues(h)).toEqual([]);
    });

    test('a hit ping of an earlier stretch does not carry over', async () => {
      const h = await pingedStretch();
      await h.advance(MIN / 2);
      await h.request('s1', pureRead, '5m');
      // Past the original expiry and its margin, before the next ping.
      await h.advance(2 * MIN);
      expect(h.pings).toHaveLength(1);
      await h.request('s1', pureRead);
      expect(rescues(h)).toEqual([]);
    });

    test('pings sent while a slow turn is answered still count from when the turn was sent', async () => {
      const h = harness({ requestedTtl: '5m' });
      await h.request('s1', write5m);
      h.engine.requestSent('s1', {
        isPing: false,
        kind: 'primary',
        model: MODEL,
        requestedTtl: '5m',
      });
      await h.flush();
      await h.advance(4.5 * MIN);
      expect(h.pings).toHaveLength(1);
      await h.engine.responseObserved('s1', {
        isPing: false,
        kind: 'primary',
        model: MODEL,
        ok: true,
        usage: pureRead,
      });
      // The ping moved the expiry to 9 minutes; without it the cache was gone at 5.
      expect(h.engine.snapshot('s1')).toMatchObject({ expiresAt: 9 * MIN, nextPingAt: 8 * MIN });
      await h.advance(2.5 * MIN);
      await h.request('s1', pureRead);
      expect(rescues(h)).toHaveLength(1);
    });

    test.each(['title', 'generate'] as const)(
      'a %s call inside the stretch neither ends it nor overtakes the return',
      async (kind) => {
        const h = await pingedStretch();
        await h.advance(MIN / 2);
        await h.request('s1', pureRead, '5m', { kind });
        await h.advance(2 * MIN);
        await h.request('s1', pureRead);
        expect(rescues(h)).toEqual([['stretchRescued', 's1', priced(), 80_000, '5m', 80_100]]);
      }
    );

    test('a return that fails is no rescue, and neither is the request after it', async () => {
      const h = await pingedStretch();
      await h.advance(3 * MIN);
      h.engine.requestSent('s1', { requestedTtl: '5m', isPing: false, model: MODEL });
      await h.engine.responseObserved('s1', {
        usage: undefined,
        ok: false,
        isPing: false,
        kind: 'primary',
        model: MODEL,
      });
      await h.request('s1', pureRead);
      expect(rescues(h)).toEqual([]);
    });

    test('a return overtaken by a second request before its response is no rescue', async () => {
      const h = await pingedStretch();
      await h.advance(3 * MIN);
      h.engine.requestSent('s1', { requestedTtl: '5m', isPing: false, model: MODEL });
      h.engine.requestSent('s1', { requestedTtl: '5m', isPing: false, model: MODEL });
      for (let i = 0; i < 2; i++) {
        await h.engine.responseObserved('s1', {
          usage: pureRead,
          ok: true,
          isPing: false,
          kind: 'primary',
          model: MODEL,
        });
      }
      expect(rescues(h)).toEqual([]);
    });

    test('a compaction can be the return', async () => {
      const h = await pingedStretch();
      await h.advance(3 * MIN);
      await h.request('s1', pureRead, '5m', { kind: 'compaction' });
      expect(rescues(h)).toEqual([['stretchRescued', 's1', priced(), 80_000, '5m', 80_100]]);
    });

    test('after a restart the first return is no rescue', async () => {
      const h = harness({ requestedTtl: '5m' });
      await h.advance(7 * MIN);
      await h.request('s1', pureRead);
      expect(h.ledger.calls).toEqual([]);
    });
  });

  describe('split caches', () => {
    test('Claude hybrid subtracts the 1h write', async () => {
      const h = harness({ requestedTtl: '5m' });
      await h.request('s1', hybridWrite, '5m', { split: true });
      await h.advance(MIN);
      // No 1h write on this turn: the prefix stays at 20_000.
      await splitPingAndReturn(h, pureRead);
      expect(rescues(h)).toEqual([['stretchRescued', 's1', priced(), 60_000, '5m', 80_100]]);
    });

    test('Claude hybrid keeps the largest 1h write when a later turn rewrites only part of it', async () => {
      const h = harness({ requestedTtl: '5m' });
      await h.request('s1', hybridWrite, '5m', { split: true });
      await h.advance(MIN);
      // A later system block changed: only its 2k segment is rewritten at 1h, then the messages at 5m.
      const partial: CacheUsage = {
        ...pureRead,
        cacheReadTokens: 18_000,
        cacheWriteTokens: 62_000,
        write1hTokens: 2000,
        write5mTokens: 60_000,
        write30mTokens: undefined,
        write12hTokens: undefined,
      };
      await splitPingAndReturn(h, partial);
      expect(rescues(h)).toEqual([['stretchRescued', 's1', priced(), 60_000, '5m', 80_100]]);
    });

    test('Claude hybrid without any 1h write seen is no rescue', async () => {
      const h = await pingedStretch();
      await h.advance(3 * MIN);
      await h.request('s1', pureRead, '5m', { split: true });
      expect(rescues(h)).toEqual([]);
    });

    test('Claude hybrid on a wire without the 1h split estimates the prefix from the first primary context', async () => {
      const h = harness({ requestedTtl: '5m' });
      const first: CacheUsage = {
        ...writeNoBreakdown,
        inputTokens: 100,
        cacheWriteTokens: 19_900,
      };
      await h.request('s1', first, '5m', { split: true });
      await h.advance(MIN);
      await splitPingAndReturn(h, writeNoBreakdown, hit);
      expect(rescues(h)).toEqual([
        ['stretchRescued', 's1', priced(), 80_100 - 20_000, '5m', 80_200],
      ]);
    });

    test('a 1h-mode full write is not a prefix for a later hybrid turn', async () => {
      const h = harness({ requestedTtl: '1h' });
      const full: CacheUsage = {
        ...hybridWrite,
        cacheWriteTokens: 80_000,
        write5mTokens: 0,
        write30mTokens: undefined,
        write12hTokens: undefined,
        write1hTokens: 80_000,
      };
      await h.request('s1', full, '1h');
      await h.advance(MIN);
      await h.request('s1', hybridWrite, '5m', { split: true });
      await h.advance(MIN);
      await splitPingAndReturn(h, pureRead);
      expect(rescues(h)).toEqual([['stretchRescued', 's1', priced(), 60_000, '5m', 80_100]]);
    });

    test('a split stretch stays split when the return is not', async () => {
      const h = harness({ requestedTtl: '5m' });
      await h.request('s1', write5m, '5m', { split: true });
      await h.advance(7 * MIN);
      await h.request('s1', pureRead, '5m', { split: false });
      expect(rescues(h)).toEqual([]);
    });

    test('OpenAI hybrid never takes a zero context as the prefix', async () => {
      const h = harness({ requestedTtl: '30m', settings: { minContextTokens: 0 } });
      const empty: CacheUsage = {
        ...writeNoBreakdown,
        inputTokens: 0,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
      };
      await h.request('s1', empty, '30m', { split: true });
      await h.advance(MIN);
      await h.request('s1', writeNoBreakdown, '30m', { split: true });
      await h.advance(25 * MIN);
      expect(h.engine.snapshot('s1').lastPing).toBe('hit');
      await h.advance(14 * MIN);
      await h.request('s1', hit, '30m', { split: true });
      expect(rescues(h)).toEqual([]);
    });

    test('OpenAI hybrid subtracts the context of the first primary response', async () => {
      const h = harness({ requestedTtl: '30m', settings: { minContextTokens: 0 } });
      const first: CacheUsage = {
        ...writeNoBreakdown,
        inputTokens: 1000,
        cacheWriteTokens: 30_000,
      };
      await h.request('s1', first, '30m', { split: true });
      await h.advance(MIN);
      await h.request('s1', writeNoBreakdown, '30m', { split: true });
      await h.advance(25 * MIN);
      expect(h.engine.snapshot('s1').lastPing).toBe('hit');
      await h.advance(14 * MIN);
      await h.request('s1', hit, '30m', { split: true });
      expect(rescues(h)).toEqual([
        ['stretchRescued', 's1', priced(), 80_100 - 31_000, '30m', 80_200],
      ]);
    });
  });

  describe('ping cost', () => {
    test('a hit and a miss ping are both charged at the stretch TTL', async () => {
      const h = harness({ requestedTtl: '5m' });
      await h.request('s1', write5m);
      h.queue.push({ kind: 'respond', usage: hit }, { kind: 'respond', usage: miss });
      await h.advance(8 * MIN);
      expect(callsOf(h, 'pingCharged')).toEqual([
        ['pingCharged', 's1', priced(), hit, '5m', true],
        ['pingCharged', 's1', priced(), miss, '5m', true],
      ]);
    });

    test('a failed ping without usage is not charged', async () => {
      const h = harness({ requestedTtl: '5m' });
      await h.request('s1', write5m);
      h.queue.push({ kind: 'reject' }, { kind: 'notok-then-reject' });
      await h.advance(5 * MIN);
      expect(h.pings).toHaveLength(2);
      expect(callsOf(h, 'pingCharged')).toEqual([]);
    });

    test('a ping answered after a real request is still charged, but its hit does not count', async () => {
      const h = harness({ requestedTtl: '5m' });
      await h.request('s1', write5m);
      h.queue.push({ kind: 'hold' });
      await h.advance(4 * MIN);
      await h.request('s1', pureRead);
      h.held.shift()?.();
      await h.flush();
      expect(callsOf(h, 'pingCharged')).toEqual([
        ['pingCharged', 's1', priced(), hit, '5m', false],
      ]);
      await h.advance(MIN + MIN / 2);
      await h.request('s1', pureRead);
      expect(rescues(h)).toEqual([]);
    });

    test('a late ping is charged to the model it was sent to', async () => {
      const other: ModelRef = { ...MODEL, id: 'claude-opus-5-5' };
      const h = harness({ requestedTtl: '5m' });
      await h.request('s1', write5m);
      h.queue.push({ kind: 'hold', model: MODEL });
      await h.advance(4 * MIN);
      await h.request('s1', pureRead, '5m', { model: other });
      h.held.shift()?.();
      await h.flush();
      expect(callsOf(h, 'pingCharged')).toEqual([
        ['pingCharged', 's1', priced(), hit, '5m', false],
      ]);
    });

    test("a ping answered after a real request leaves the new stretch's cost empty", async () => {
      const store = new LedgerStore(memoryKv().kv);
      const price = { cacheRead: 0.3, cacheWrite: 3.75, input: 3, output: 15 };
      const ledger = new SavingsLedger({
        onChange: () => {},
        prices: { lookup: async () => price },
        store,
      });
      const h = harness({ requestedTtl: '5m', savings: ledger });
      await store.load('s1');
      await h.request('s1', write5m);
      h.queue.push({ kind: 'hold' });
      await h.advance(4 * MIN);
      await h.request('s1', pureRead);
      h.held.shift()?.();
      await h.flush();
      expect(ledger.readout('s1')).toMatchObject({ pings: 1, stretchUsd: null });
    });

    test('a ledger that cannot be read is not read again until the next snapshot', async () => {
      const storage = outageKv();
      // Bound after the engine exists, as in src/server.ts.
      const changed: { refresh?: (sessionID: string) => void } = {};
      const ledger = new SavingsLedger({
        onChange: (sessionID) => changed.refresh?.(sessionID),
        prices: { lookup: async () => undefined },
        store: new LedgerStore(storage.kv),
      });
      const h = harness({ requestedTtl: '5m', savings: ledger });
      changed.refresh = (sessionID) => {
        h.engine.refresh(sessionID);
      };
      h.engine.requestSent('s1', {
        isPing: false,
        kind: 'primary',
        model: MODEL,
        requestedTtl: '5m',
      });
      await h.flush();
      expect(storage.reads).toBe(1);
      expect(h.engine.snapshot('s1')).toMatchObject({ modelSavings: null, savings: null });
      await h.flush();
      expect(storage.reads).toBe(2);
    });

    test('a real request after a charged ping starts a new stretch, in event order', async () => {
      const h = harness({ requestedTtl: '5m' });
      await h.request('s1', write5m);
      await h.request('s1', pureRead);
      expect(callsOf(h, 'stretchStarted')).toEqual([]);
      await h.advance(4 * MIN);
      await h.request('s1', pureRead);
      await h.request('s1', pureRead);
      expect(h.ledger.calls.map(([call]) => call)).toEqual(['pingCharged', 'stretchStarted']);
    });

    test('child sessions make no ledger calls and load no ledger', async () => {
      const h = harness({ child: true });
      await h.request('s1', write1h);
      await h.advance(60 * MIN);
      await h.request('s1', pureRead);
      expect(h.pings).toHaveLength(0);
      expect(h.ledger.calls).toEqual([]);
      expect(h.ledger.readoutCalls).toEqual([]);
      expect(h.engine.snapshot('s1').savings).toBeNull();
    });

    test('implicit sessions make no ledger calls and load no ledger', async () => {
      const h = harness();
      await h.request('s2', write1h, null);
      await h.advance(60 * MIN);
      await h.request('s2', pureRead, null);
      expect(h.pings).toHaveLength(0);
      expect(h.ledger.calls).toEqual([]);
      expect(h.ledger.readoutCalls).toEqual([]);
      expect(h.engine.snapshot('s2').savings).toBeNull();
    });
  });

  describe('snapshot', () => {
    const readout: SavingsReadout = {
      priced: true,
      pings: 2,
      rescues: 1,
      avoidedTokens: 80_000,
      netUsd: 0.12,
      returnRatio: 4,
      stretchUsd: 0.01,
    };

    test('showSavings follows the savings setting', async () => {
      const on = harness();
      await on.request('s1', write1h);
      expect(on.engine.snapshot('s1').showSavings).toBe(true);
      const off = harness({ settings: { savings: false } });
      await off.request('s1', write1h);
      expect(off.engine.snapshot('s1').showSavings).toBe(false);
    });

    test('with savings off the ledger is not read, and turning it on reads it again', async () => {
      const h = harness({ settings: { savings: false } });
      h.ledger.setReadout(readout);
      await h.request('s1', write1h);
      expect(h.engine.snapshot('s1').savings).toBeNull();
      expect(h.ledger.readoutCalls).toEqual([]);
      h.settings.savings = true;
      await h.engine.reevaluate('s1');
      expect(h.engine.snapshot('s1')).toMatchObject({ showSavings: true, savings: readout });
    });

    test('savings is the ledger readout of a managed session', async () => {
      const h = harness();
      await h.request('s1', write1h);
      expect(h.engine.snapshot('s1').savings).toBeNull();
      h.ledger.setReadout(readout);
      expect(h.engine.snapshot('s1').savings).toEqual(readout);
      expect(h.ledger.readoutCalls).toContain('s1');
    });

    test('refresh emits only when the readout changed', async () => {
      const h = harness();
      await h.request('s1', write1h);
      const before = h.changes.length;
      h.engine.refresh('s1');
      expect(h.changes).toHaveLength(before);
      h.ledger.setReadout(readout);
      h.engine.refresh('s1');
      expect(h.changes).toHaveLength(before + 1);
      expect(h.changes.at(-1)?.savings).toEqual(readout);
      h.engine.refresh('s1');
      expect(h.changes).toHaveLength(before + 1);
    });

    const otherModel: ModelRef = { ...MODEL, id: 'claude-opus-5-5' };

    test('modelSavings is the ledger readout of the current model', async () => {
      const h = harness();
      await h.request('s1', write1h);
      h.ledger.setModelReadout(readout);
      expect(h.engine.snapshot('s1').modelSavings).toEqual(readout);
      expect(h.ledger.modelReadoutCalls.at(-1)).toEqual(['s1', MODEL]);
      await h.request('s1', write1h, '1h', { model: otherModel });
      h.engine.snapshot('s1');
      expect(h.ledger.modelReadoutCalls.at(-1)).toEqual(['s1', otherModel]);
    });

    test.each(['title', 'generate'] as const)(
      'a %s request on another model does not move modelSavings',
      async (kind) => {
        const h = harness();
        await h.request('s1', write1h);
        await h.request('s1', write1h, '1h', { kind, model: otherModel });
        h.engine.snapshot('s1');
        expect(h.ledger.modelReadoutCalls.at(-1)).toEqual(['s1', MODEL]);
      }
    );

    test('a compaction on another model does not move modelSavings', async () => {
      const h = harness();
      await h.request('s1', write1h);
      await h.request('s1', write1h, '1h', { kind: 'compaction', model: otherModel });
      h.engine.snapshot('s1');
      expect(h.ledger.modelReadoutCalls.at(-1)).toEqual(['s1', MODEL]);
      await h.request('s1', write1h, '1h', { model: otherModel });
      h.engine.snapshot('s1');
      expect(h.ledger.modelReadoutCalls.at(-1)).toEqual(['s1', otherModel]);
    });

    test('a compaction before any primary turn uses its model', async () => {
      const h = harness();
      await h.request('s1', write1h, '1h', { kind: 'compaction', model: otherModel });
      h.engine.snapshot('s1');
      expect(h.ledger.modelReadoutCalls.at(-1)).toEqual(['s1', otherModel]);
    });

    test('with savings off the model readout is not read', async () => {
      const h = harness({ settings: { savings: false } });
      h.ledger.setModelReadout(readout);
      await h.request('s1', write1h);
      expect(h.engine.snapshot('s1').modelSavings).toBeNull();
      expect(h.ledger.modelReadoutCalls).toEqual([]);
    });

    test('an unmanaged model has neither readout', async () => {
      const h = harness();
      h.ledger.setReadout(readout);
      h.ledger.setModelReadout(readout);
      await h.request('s1', write1h);
      await h.request('s1', write1h, null, { model: otherModel });
      expect(h.engine.snapshot('s1')).toMatchObject({ savings: null, modelSavings: null });
    });

    test('child sessions have no model readout', async () => {
      const h = harness({ child: true });
      h.ledger.setModelReadout(readout);
      await h.request('s1', write1h);
      expect(h.engine.snapshot('s1').modelSavings).toBeNull();
      expect(h.ledger.modelReadoutCalls).toEqual([]);
    });

    test('refresh emits when only the model readout changed', async () => {
      const h = harness();
      await h.request('s1', write1h);
      const before = h.changes.length;
      h.ledger.setModelReadout(readout);
      h.engine.refresh('s1');
      expect(h.changes).toHaveLength(before + 1);
      expect(h.changes.at(-1)).toMatchObject({ savings: null, modelSavings: readout });
      h.engine.refresh('s1');
      expect(h.changes).toHaveLength(before + 1);
    });

    test('a throwing model readout leaves modelSavings null', async () => {
      const ledger = fakeLedger();
      ledger.setReadout(readout);
      const h = harness({
        savings: {
          ...ledger.deps,
          modelReadout: () => {
            throw new Error('ledger unavailable');
          },
        },
      });
      await h.request('s1', write1h);
      expect(h.engine.snapshot('s1')).toMatchObject({ savings: readout, modelSavings: null });
    });

    test('refresh of an unknown session does nothing', () => {
      const h = harness();
      h.engine.refresh('nope');
      expect(h.changes).toEqual([]);
      expect(h.ledger.readoutCalls).toEqual([]);
    });
  });
});

describe('keepalive engine: estimated lifetimes', () => {
  type H = ReturnType<typeof harness>;
  const SAVANT: ModelRef = { providerID: 'omniroute', id: 'subq-savant-1.5' };
  const KEPT_WARM: KeptWarm = { by: 'savant', wire: 'openai-chat' };
  const GPT: ModelRef = { providerID: 'omniroute', id: 'gpt-5.6' };
  const IMPLICIT: ModelRef = { providerID: 'omniroute', id: 'kimi-k3' };
  /** A first turn: the provider caches it but reports neither reads nor writes. */
  const uncached: CacheUsage = {
    inputTokens: 80_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    write5mTokens: undefined,
    write30mTokens: undefined,
    write12hTokens: undefined,
    write1hTokens: undefined,
  };
  const warm: CacheUsage = { ...uncached, inputTokens: 100, cacheReadTokens: 80_000 };
  const reported5m: CacheUsage = {
    ...uncached,
    inputTokens: 100,
    cacheWriteTokens: 79_900,
    write5mTokens: 79_900,
  };
  const priced = { ref: SAVANT, reportedModel: undefined };
  const callsOf = (h: H, name: string) => h.ledger.calls.filter(([call]) => call === name);
  const savant = async (h: H, usage: CacheUsage | undefined): Promise<void> =>
    h.request('s1', usage, '30m', { keptWarm: KEPT_WARM, model: SAVANT });
  const send = (h: H, requestedTtl: Ttl | null, model: ModelRef): void => {
    h.engine.requestSent('s1', { isPing: false, kind: 'primary', model, requestedTtl });
  };

  test('a first turn without cache activity counts as cached and is pinged at 25m', async () => {
    const h = harness({ requestedTtl: '30m' });
    await h.advance(MIN);
    await savant(h, uncached);
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '30m',
      ttlSource: 'estimated',
      expiresAt: MIN + TTL_MS['30m'],
      nextPingAt: MIN + 1_500_000,
      skipReason: null,
    });
    await h.advance(1_500_000);
    expect(h.pings).toEqual([{ sessionID: 's1', at: MIN + 1_500_000 }]);
    expect(h.engine.snapshot('s1')).toMatchObject({ lastPing: 'hit', ttlSource: 'estimated' });
  });

  test.each([
    ['detected 1h', write1h, '1h' as const],
    ['requested 5m', writeNoBreakdown, '5m' as const],
  ])('the first turn after a Claude session on a %s is estimated', async (_name, usage, ttl) => {
    const h = harness({ requestedTtl: '30m' });
    await h.request('s1', usage, ttl);
    await h.advance(MIN);
    h.engine.requestSent('s1', {
      keptWarm: KEPT_WARM,
      isPing: false,
      kind: 'primary',
      model: SAVANT,
      requestedTtl: '30m',
    });
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '30m', ttlSource: 'estimated' });
    await savant(h, uncached);
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '30m',
      ttlSource: 'estimated',
      nextPingAt: MIN + 1_500_000,
      skipReason: null,
    });
  });

  test('a first ping that reads nothing stops the pings until the next turn', async () => {
    const h = harness({ requestedTtl: '30m' });
    await savant(h, uncached);
    expect(h.engine.snapshot('s1').ttlSource).toBe('estimated');
    h.queue.push({ kind: 'respond', usage: uncached });
    await h.advance(25 * MIN);
    expect(h.engine.snapshot('s1')).toMatchObject({
      lastPing: 'miss',
      nextPingAt: null,
      skipReason: 'missed',
      ttlSource: 'estimated',
    });
    await h.advance(5 * 60 * MIN);
    expect(h.pings).toHaveLength(1);

    await savant(h, uncached);
    await h.advance(25 * MIN);
    expect(h.pings).toHaveLength(2);
    expect(h.engine.snapshot('s1')).toMatchObject({ lastPing: 'hit', skipReason: null });
  });

  test('switching between two estimated models takes the new lifetime', async () => {
    const h = harness();
    await savant(h, uncached);
    h.engine.requestSent('s1', {
      keptWarm: KEPT_WARM,
      isPing: false,
      kind: 'primary',
      model: IMPLICIT,
      requestedTtl: '5m',
    });
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '5m', ttlSource: 'estimated' });
  });

  test.each(['title', 'generate'] as const)(
    'a %s call between a turn and its response leaves the turn estimated',
    async (kind) => {
      const h = harness();
      const turn = { isPing: false, kind: 'primary', model: SAVANT } as const;
      h.engine.requestSent('s1', { ...turn, keptWarm: KEPT_WARM, requestedTtl: '30m' });
      h.engine.requestSent('s1', {
        isPing: false,
        kind,
        model: MODEL,
        requestedTtl: '5m',
      });
      await h.engine.responseObserved('s1', { ...turn, ok: true, usage: uncached });
      expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '30m', ttlSource: 'estimated' });
    }
  );

  test.each([
    ['a first turn', false],
    ['the first turn after Claude', true],
  ])('%s answered ok without usage arms no ping', async (_name, afterClaude) => {
    const h = harness({ requestedTtl: '30m' });
    if (afterClaude) await h.request('s1', write1h, '1h');
    const turn = { isPing: false, kind: 'primary', model: SAVANT } as const;
    h.engine.requestSent('s1', { ...turn, keptWarm: KEPT_WARM, requestedTtl: '30m' });
    await h.engine.responseObserved('s1', { ...turn, ok: true, usage: undefined });
    await h.flush();
    expect(h.engine.snapshot('s1')).toMatchObject({
      nextPingAt: null,
      skipReason: 'no-cache-seen',
    });
    await h.advance(60 * MIN);
    expect(h.pings).toHaveLength(0);
  });

  test('a TTL the response reports wins, and the estimate rules stop applying', async () => {
    const h = harness({ requestedTtl: '30m' });
    await savant(h, uncached);
    await savant(h, reported5m);
    expect(h.engine.snapshot('s1')).toMatchObject({
      ttl: '5m',
      ttlSource: 'detected',
      nextPingAt: 4 * MIN,
    });
    // A later turn that reports no write keeps the detected TTL.
    await savant(h, warm);
    expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '5m', ttlSource: 'detected' });
    await h.advance(4 * MIN);
    expect(callsOf(h, 'pingCharged')).toEqual([['pingCharged', 's1', priced, hit, '5m', true]]);
    await h.advance(2 * MIN);
    await savant(h, warm);
    expect(callsOf(h, 'stretchRescued')).toEqual([
      ['stretchRescued', 's1', priced, 80_000, '5m', 80_100],
    ]);
  });

  describe('a detected 30m under one model key', () => {
    const ALIAS: ModelRef = { providerID: 'omniroute', id: 'auto' };
    const reported30m: CacheUsage = {
      ...uncached,
      inputTokens: 100,
      cacheWriteTokens: 79_900,
      write30mTokens: 79_900,
    };
    const turn = async (h: H, keptWarm?: KeptWarm): Promise<void> => {
      await h.request('s1', reported30m, '30m', { keptWarm, model: ALIAS });
      expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '30m', ttlSource: 'detected' });
    };
    const sendAlias = (h: H, keptWarm?: KeptWarm): void => {
      h.engine.requestSent('s1', { isPing: false, keptWarm, model: ALIAS, requestedTtl: '30m' });
    };

    test('of a GPT turn gives way to the estimate of a kept-warm one', async () => {
      const h = harness();
      await turn(h);
      sendAlias(h, KEPT_WARM);
      expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '30m', ttlSource: 'estimated' });
    });

    test('of a kept-warm turn gives way to the one a GPT turn requests', async () => {
      const h = harness();
      await turn(h, KEPT_WARM);
      sendAlias(h);
      expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '30m', ttlSource: 'requested' });
    });

    test.each([
      ['kept-warm', KEPT_WARM],
      ['GPT', undefined],
    ])('stays on a second %s turn', async (_name, keptWarm) => {
      const h = harness();
      await turn(h, keptWarm);
      sendAlias(h, keptWarm);
      expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '30m', ttlSource: 'detected' });
    });
  });

  describe('switching away', () => {
    test.each([
      ['Claude', '5m' as const, MODEL],
      ['GPT on the same lifetime', '30m' as const, GPT],
    ])('to %s drops the estimate when the request is sent', async (_name, ttl, model) => {
      const h = harness();
      await savant(h, uncached);
      send(h, ttl, model);
      expect(h.engine.snapshot('s1')).toMatchObject({ ttl, ttlSource: 'requested' });
    });

    test('through an unmanaged model drops the estimate on the next managed turn', async () => {
      const h = harness();
      await savant(h, uncached);
      await h.request('s1', warm, null, { model: IMPLICIT });
      expect(h.engine.snapshot('s1')).toMatchObject({ nextPingAt: null, skipReason: 'implicit' });
      send(h, '30m', GPT);
      expect(h.engine.snapshot('s1')).toMatchObject({ ttl: '30m', ttlSource: 'requested' });
    });

    test('to a model that reports no cache activity arms no ping', async () => {
      const h = harness();
      await savant(h, uncached);
      await h.request('s1', uncached, '30m', { model: GPT });
      expect(h.engine.snapshot('s1')).toMatchObject({
        nextPingAt: null,
        skipReason: 'no-cache-seen',
      });
    });
  });

  describe('savings', () => {
    test('a ping is charged on the estimated basis', async () => {
      const h = harness({ requestedTtl: '30m' });
      await savant(h, uncached);
      await h.advance(25 * MIN);
      expect(callsOf(h, 'pingCharged')).toEqual([
        ['pingCharged', 's1', priced, hit, 'estimated', true],
      ]);
    });

    test('a ping answered after a switch keeps the basis it was sent on', async () => {
      const h = harness({ requestedTtl: '30m' });
      await savant(h, uncached);
      h.queue.push({ kind: 'hold' });
      await h.advance(25 * MIN);
      send(h, '30m', GPT);
      h.held.shift()?.();
      await h.flush();
      expect(callsOf(h, 'pingCharged').map((call) => call[4])).toEqual(['estimated']);
    });

    test.each([
      ['89m', 89 * MIN, false],
      ['the margin past 90m', 90 * MIN + SAVINGS_EXPIRY_MARGIN_MS, false],
      ['91m', 91 * MIN, true],
    ])('a warm return at %s', async (_name, at, rescued) => {
      const h = harness({ requestedTtl: '30m' });
      await savant(h, uncached);
      await h.advance(at);
      expect(h.engine.snapshot('s1')).toMatchObject({ lastPing: 'hit', pingsUsed: 3 });
      await savant(h, warm);
      expect(callsOf(h, 'stretchRescued')).toEqual(
        rescued ? [['stretchRescued', 's1', priced, 80_000, 'estimated', 80_100]] : []
      );
    });

    test.each([
      ['GPT, whose own 12h cache is still warm, is no rescue', GPT, '12h' as const, false],
      ['Claude is no rescue', MODEL, '1h' as const, false],
      ['Savant is a rescue', SAVANT, '30m' as const, true],
    ])(
      'a warm return after a GPT turn and 91m of Savant pings to %s',
      async (_name, model, ttl, rescued) => {
        const h = harness({ requestedTtl: '30m' });
        await h.request('s1', write12h, '12h', { model: GPT });
        await h.advance(MIN);
        await savant(h, uncached);
        await h.advance(91 * MIN);
        expect(h.engine.snapshot('s1')).toMatchObject({ lastPing: 'hit', pingsUsed: 3 });
        await h.request('s1', warm, ttl, {
          keptWarm: model === SAVANT ? KEPT_WARM : undefined,
          model,
        });
        expect(callsOf(h, 'stretchRescued')).toEqual(
          rescued ? [['stretchRescued', 's1', priced, 80_000, 'estimated', 80_100]] : []
        );
      }
    );

    test.each([
      ['Savant', '30m' as const, SAVANT, KEPT_WARM],
      ['an unmanaged model', null, IMPLICIT, undefined],
      ['GPT', '30m' as const, GPT, undefined],
    ])(
      'a warm return to %s after pings on Claude is no rescue',
      async (_name, ttl, model, keptWarm) => {
        const h = harness({ requestedTtl: '5m' });
        await h.request('s1', uncached, ttl, { keptWarm, model });
        await h.advance(MIN);
        await h.request('s1', write5m, '5m', { model: MODEL });
        await h.advance(20 * MIN);
        expect(h.engine.snapshot('s1')).toMatchObject({ lastPing: 'hit', pingsUsed: 5 });
        await h.request('s1', warm, ttl, { keptWarm, model });
        expect(callsOf(h, 'stretchRescued')).toEqual([]);
      }
    );

    test.each([
      ['Claude is no rescue', '5m' as const, MODEL, undefined, false],
      ['Savant is no rescue', '30m' as const, SAVANT, KEPT_WARM, false],
      ['GPT is a rescue', '30m' as const, GPT, undefined, true],
    ])('a warm return after pings on GPT to %s', async (_name, ttl, model, keptWarm, rescued) => {
      const h = harness({ requestedTtl: '30m' });
      await h.request('s1', writeNoBreakdown, '30m', { model: GPT });
      await h.advance(31 * MIN);
      expect(h.engine.snapshot('s1')).toMatchObject({ lastPing: 'hit', pingsUsed: 1 });
      await h.request('s1', warm, ttl, { keptWarm, model });
      const gpt = { ref: GPT, reportedModel: undefined };
      expect(callsOf(h, 'stretchRescued')).toEqual(
        rescued ? [['stretchRescued', 's1', gpt, 80_000, '30m', 80_100]] : []
      );
    });

    test('a second turn that reads the cache is still estimated and keeps the 90-minute rule', async () => {
      const h = harness({ requestedTtl: '30m' });
      await savant(h, uncached);
      await h.advance(MIN);
      await savant(h, warm);
      expect(h.engine.snapshot('s1')).toMatchObject({
        ttl: '30m',
        ttlSource: 'estimated',
        nextPingAt: MIN + 1_500_000,
      });
      await h.advance(89 * MIN);
      await savant(h, warm);
      expect(callsOf(h, 'stretchRescued')).toEqual([]);
      await h.advance(91 * MIN);
      await savant(h, warm);
      expect(callsOf(h, 'stretchRescued')).toEqual([
        ['stretchRescued', 's1', priced, 80_000, 'estimated', 80_100],
      ]);
    });
  });
});

describe('debug log', () => {
  const trace = useDebugTrace();

  test('a scheduled ping logs engine.schedule then engine.fire', async () => {
    const h = harness();
    await h.advance(MIN);
    await h.request('s1', write1h);
    await h.advance(50 * MIN);

    const events = trace.events();
    const fired = events.findIndex((event) => event.ev === 'engine.fire');
    expect(events[fired]).toMatchObject({
      contextBefore: 80_100,
      pingsUsed: 1,
      sessionID: 's1',
      ttl: '1h',
    });
    expect(
      events.slice(0, fired).findLast((event) => event.ev === 'engine.schedule')
    ).toMatchObject({
      inMs: 50 * MIN,
      nextPingAt: 51 * MIN,
      pingsUsed: 0,
      sessionID: 's1',
      skipReason: null,
      ttl: '1h',
      ttlSource: 'detected',
    });
    expect(
      events.slice(fired + 1).find((event) => event.ev === 'engine.pingObserved')
    ).toMatchObject({
      cacheRead: 80_100,
      hasInflight: true,
      hasUsage: true,
      ok: true,
      sessionID: 's1',
    });
    expect(
      events.slice(fired + 1).find((event) => event.ev === 'engine.ping.settled')
    ).toMatchObject({ sessionID: 's1', stillInflight: false });
  });

  test('a failed ping logs engine.failPing', async () => {
    const h = harness();
    await h.request('s1', write1h);
    h.queue.push({ kind: 'notok-then-reject' });
    await h.advance(50 * MIN);

    const events = trace.events();
    const failing = events.findIndex((event) => event.ev === 'engine.pingObserved.failing');
    expect(events[failing]).toMatchObject({ hasUsage: false, ok: false, sessionID: 's1' });
    expect(events[failing + 1]).toMatchObject({
      ev: 'engine.failPing',
      pingsUsed: 1,
      sessionID: 's1',
      ttl: '1h',
    });
  });

  test('a late ping response logs engine.pingObserved.noInflight', async () => {
    const h = harness();
    await h.request('s1', write1h);
    h.queue.push({ kind: 'hold' });
    await h.advance(50 * MIN);
    await h.request('s1', hit);
    h.held[0]();
    await h.flush();

    const observed = trace.events().filter((event) => event.ev.startsWith('engine.pingObserved'));
    expect(observed).toMatchObject([
      { ev: 'engine.pingObserved', hasInflight: false, sessionID: 's1' },
      { ev: 'engine.pingObserved.noInflight', sessionID: 's1' },
    ]);
  });
});
