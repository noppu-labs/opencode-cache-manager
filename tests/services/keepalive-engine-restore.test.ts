import { describe, expect, test } from 'bun:test';

import { BUILTIN_DEFAULTS, type Settings } from '../../src/config/settings.ts';
import { EXPIRY_MARGIN_MS, PING_OFFSET_MS, TTL_MS } from '../../src/constants/keepalive.ts';
import { SAVINGS_EXPIRY_MARGIN_MS } from '../../src/constants/savings.ts';
import type { CacheUsage, ModelRef, Ttl } from '../../src/models/cache.ts';
import type { KeepaliveRecord, KeptWarm } from '../../src/models/keepalive.ts';
import { KeepaliveEngine } from '../../src/services/keepalive-engine.ts';
import { useDebugTrace } from '../helpers/debug-log.ts';

const MODEL: ModelRef = { id: 'claude-sonnet-5-5', providerID: 'anthropic' };
const CONTEXT = 80_000;
const write: CacheUsage = {
  cacheReadTokens: 0,
  cacheWriteTokens: CONTEXT,
  inputTokens: 100,
  outputTokens: 0,
  write1hTokens: 0,
  write5mTokens: CONTEXT,
  write30mTokens: undefined,
  write12hTokens: undefined,
};
const write12h: CacheUsage = {
  cacheReadTokens: 0,
  cacheWriteTokens: CONTEXT,
  inputTokens: 100,
  outputTokens: 0,
  write1hTokens: undefined,
  write5mTokens: undefined,
  write30mTokens: 0,
  write12hTokens: CONTEXT,
};
const writeNoBreakdown: CacheUsage = {
  ...write,
  write5mTokens: undefined,
  write1hTokens: undefined,
};
const hit: CacheUsage = {
  cacheReadTokens: CONTEXT,
  cacheWriteTokens: 0,
  inputTokens: 100,
  outputTokens: 0,
  write1hTokens: 0,
  write5mTokens: 0,
  write30mTokens: undefined,
  write12hTokens: undefined,
};

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** Storage and a clock that outlive any one engine, as they outlive a plugin reload. */
function world(settings: Partial<Settings> = {}) {
  let clock = 1_000_000;
  const records = new Map<string, KeepaliveRecord>();
  const rescues: unknown[][] = [];
  const modelReadouts: [string, ModelRef][] = [];
  let writes = 0;
  // The host sends a ping to the session's model.
  const sessionModels = new Map<string, ModelRef>();

  function boot() {
    const timers = new Map<number, { at: number; fn: () => void }>();
    let nextHandle = 1;
    const pings: number[] = [];
    const engine: KeepaliveEngine = new KeepaliveEngine({
      clearTimer: (handle) => {
        timers.delete(handle as number);
      },
      isChild: async () => false,
      now: () => clock,
      onChange: () => {},
      persist: {
        remove: (sessionID) => {
          writes++;
          records.delete(sessionID);
        },
        save: (sessionID, record) => {
          writes++;
          records.set(sessionID, record);
        },
      },
      ping: async (sessionID) => {
        pings.push(clock);
        engine.requestSent(sessionID, { isPing: true, requestedTtl: '5m' });
        await engine.responseObserved(sessionID, {
          isPing: true,
          kind: 'generate',
          model: sessionModels.get(sessionID) ?? MODEL,
          ok: true,
          usage: hit,
        });
      },
      savings: {
        modelReadout: (sessionID, ref) => {
          modelReadouts.push([sessionID, ref]);
          return null;
        },
        pingCharged: async () => {},
        readout: () => null,
        stretchRescued: async (...args: unknown[]) => {
          rescues.push(args);
        },
        stretchStarted: () => {},
      },
      setTimer: (fn, ms) => {
        const handle = nextHandle++;
        timers.set(handle, { at: clock + ms, fn });
        return handle;
      },
      settings: async () => ({ ...BUILTIN_DEFAULTS, ...settings }),
    });

    return {
      async advance(ms: number) {
        const target = clock + ms;
        for (;;) {
          const due = [...timers.entries()]
            .filter(([, timer]) => timer.at <= target)
            .toSorted((a, b) => a[1].at - b[1].at)[0];
          if (due === undefined) break;
          timers.delete(due[0]);
          clock = Math.max(clock, due[1].at);
          due[1].fn();
          await flush();
        }
        clock = target;
        await flush();
      },
      engine,
      pings,
      async request(
        sessionID: string,
        usage: CacheUsage = write,
        requestedTtl: Ttl = '5m',
        keptWarm?: KeptWarm,
        model: ModelRef = MODEL
      ) {
        sessionModels.set(sessionID, model);
        engine.requestSent(sessionID, {
          keptWarm,
          isPing: false,
          kind: 'primary',
          model,
          requestedTtl,
        });
        await flush();
        await engine.responseObserved(sessionID, {
          isPing: false,
          kind: 'primary',
          model,
          ok: true,
          usage,
        });
        await flush();
      },
      /** The plugin reloads: this engine goes away and a new one restores from storage. */
      async reload() {
        engine.dispose();
        const next = boot();
        for (const [sessionID, record] of records) await next.engine.restore(sessionID, record);
        await flush();
        return next;
      },
    };
  }

  return {
    boot,
    modelReadouts,
    records,
    rescues,
    get clock() {
      return clock;
    },
    get writes() {
      return writes;
    },
  };
}

describe('keepalive engine: surviving a plugin reload', () => {
  test('an armed ping still fires at its original time', async () => {
    const w = world();
    const first = w.boot();
    await first.request('s1');
    const due = first.engine.snapshot('s1').nextPingAt;
    await first.advance(60_000);

    const second = await first.reload();

    expect(second.engine.snapshot('s1').nextPingAt).toBe(due);
    await second.advance(PING_OFFSET_MS['5m'] - 60_000);
    expect(second.pings).toEqual([due!]);
    expect(first.pings).toEqual([]);
  });

  test('a partially cached turn removes an armed record, so a reload cannot resume pings', async () => {
    const w = world({ minContextTokens: 1000 });
    const first = w.boot();
    await first.request('s1');
    expect(w.records.has('s1')).toBe(true);
    await first.request('s1', {
      ...hit,
      inputTokens: 14_331,
      cacheReadTokens: 7551,
      cacheWriteReported: true,
    });
    expect(first.engine.snapshot('s1')).toMatchObject({
      nextPingAt: null,
      skipReason: 'insufficient-cache',
    });
    expect(w.records.has('s1')).toBe(false);
    const next = await first.reload();
    await next.advance(PING_OFFSET_MS['5m']);
    expect(next.pings).toEqual([]);
  });

  test('after a restart the model readout is asked for the restored model', async () => {
    const w = world();
    const first = w.boot();
    await first.request('s1');
    const record = w.records.get('s1')!;
    expect(record.model).toEqual(MODEL);
    first.engine.dispose();
    w.modelReadouts.length = 0;

    const second = w.boot();
    await second.engine.restore('s1', record);

    expect(w.modelReadouts.at(-1)).toEqual(['s1', MODEL]);
  });

  test('the restored session reads as it did before the reload', async () => {
    const w = world();
    const first = w.boot();
    await first.request('s1');
    await first.advance(PING_OFFSET_MS['5m']);
    const before = first.engine.snapshot('s1');

    const second = await first.reload();

    expect(second.engine.snapshot('s1')).toMatchObject({
      contextTokens: before.contextTokens,
      expiresAt: before.expiresAt,
      lastPing: 'hit',
      lastRequestAt: before.lastRequestAt,
      nextPingAt: before.nextPingAt,
      pingsUsed: 1,
      skipReason: null,
      ttl: '5m',
      ttlSource: 'detected',
    });
  });

  test('an unmanaged ping of a resumed session removes its record, so no later start resumes it', async () => {
    const w = world();
    const first = w.boot();
    await first.request('s1');
    const second = await first.reload();
    expect(w.records.has('s1')).toBe(true);

    second.engine.pingSkipped('s1', 'unmanaged');

    expect(second.engine.snapshot('s1')).toMatchObject({
      nextPingAt: null,
      skipReason: 'implicit',
    });
    expect(w.records.has('s1')).toBe(false);
    await second.advance(TTL_MS['1h']);
    expect(second.pings).toEqual([]);
  });

  test('a ping on another model removes the record, so no later start resumes the session', async () => {
    const w = world();
    const first = w.boot();
    await first.request('s1');
    const second = await first.reload();
    expect(w.records.has('s1')).toBe(true);

    second.engine.pingSkipped('s1', 'other-model');

    expect(second.engine.snapshot('s1')).toMatchObject({
      nextPingAt: null,
      skipReason: 'other-model',
    });
    expect(w.records.has('s1')).toBe(false);
  });

  test('a ping that fell due during the reload goes out straight away', async () => {
    const w = world();
    const first = w.boot();
    await first.request('s1');
    const due = first.engine.snapshot('s1').nextPingAt!;
    first.engine.dispose();
    await first.advance(PING_OFFSET_MS['5m'] + 1000);

    const second = w.boot();
    await second.engine.restore('s1', w.records.get('s1')!);
    await second.advance(0);

    expect(second.pings).toEqual([due + 1000]);
  });

  test('past the expiry cutoff it says so and sends nothing', async () => {
    const w = world();
    const first = w.boot();
    await first.request('s1');
    first.engine.dispose();
    await first.advance(TTL_MS['5m'] - EXPIRY_MARGIN_MS + 1);

    const second = w.boot();
    await second.engine.restore('s1', w.records.get('s1')!);
    await second.advance(60_000);

    expect(second.pings).toEqual([]);
    expect(second.engine.snapshot('s1').skipReason).toBe('too-late');
  });

  test('pings already used still count against the limit', async () => {
    const w = world({ maxPings: 2 });
    const first = w.boot();
    await first.request('s1');
    await first.advance(PING_OFFSET_MS['5m']);

    const second = await first.reload();
    await second.advance(PING_OFFSET_MS['5m']);
    await second.advance(PING_OFFSET_MS['5m']);

    expect(first.pings).toHaveLength(1);
    expect(second.pings).toHaveLength(1);
    expect(second.engine.snapshot('s1').skipReason).toBe('exhausted');
  });

  test('a session that turned keepalive off in the meantime is not pinged', async () => {
    const w = world();
    const first = w.boot();
    await first.request('s1');
    const record = w.records.get('s1')!;
    first.engine.dispose();

    const off = world({ keepalive: false }).boot();
    await off.engine.restore('s1', record);
    await off.advance(PING_OFFSET_MS['5m']);

    expect(off.pings).toEqual([]);
    expect(off.engine.snapshot('s1').skipReason).toBe('disabled');
  });

  test('a real request during the restore wins over the stored record', async () => {
    const w = world();
    const first = w.boot();
    await first.request('s1');
    const stale = w.records.get('s1')!;
    first.engine.dispose();
    await first.advance(60_000);

    const second = w.boot();
    await second.request('s1');
    const live = second.engine.snapshot('s1');
    await second.engine.restore('s1', stale);

    expect(second.engine.snapshot('s1').lastRequestAt).toBe(live.lastRequestAt);
  });

  test('a restored detected 12h gives way to a Claude 5m request', async () => {
    const w = world();
    const first = w.boot();
    await first.request('s1', write12h, '12h');
    expect(first.engine.snapshot('s1')).toMatchObject({ ttl: '12h', ttlSource: 'detected' });
    const second = await first.reload();
    expect(second.engine.snapshot('s1')).toMatchObject({ ttl: '12h', ttlSource: 'detected' });
    await second.advance(60_000);
    await second.request('s1', writeNoBreakdown, '5m');
    expect(second.engine.snapshot('s1')).toMatchObject({
      ttl: '5m',
      ttlSource: 'requested',
      nextPingAt: w.clock + PING_OFFSET_MS['5m'],
    });
  });

  test('a failed first turn on another model after a reload arms no ping', async () => {
    const w = world();
    const first = w.boot();
    await first.request('s1');
    const second = await first.reload();
    await second.advance(60_000);
    const other: ModelRef = { id: 'anthropic/claude-sonnet-5-5', providerID: 'openrouter' };
    second.engine.requestSent('s1', {
      isPing: false,
      kind: 'primary',
      model: other,
      requestedTtl: '5m',
    });
    await flush();
    await second.engine.responseObserved('s1', {
      isPing: false,
      kind: 'primary',
      model: other,
      ok: false,
      usage: undefined,
    });
    await flush();
    expect(second.engine.snapshot('s1')).toMatchObject({
      nextPingAt: null,
      skipReason: 'no-cache-seen',
    });
    expect(w.records.has('s1')).toBe(false);
  });

  describe('kept warm', () => {
    const KEPT_WARM: KeptWarm = { by: 'entry', wire: 'anthropic-messages' };
    const uncached: CacheUsage = {
      ...writeNoBreakdown,
      cacheWriteTokens: 0,
      inputTokens: CONTEXT,
    };
    const warm: CacheUsage = { ...writeNoBreakdown, cacheReadTokens: CONTEXT, cacheWriteTokens: 0 };

    /** Two turns, then a reload before the first ping. */
    async function reloaded() {
      const w = world();
      const first = w.boot();
      await first.request('s1', uncached, '30m', KEPT_WARM);
      await first.request('s1', warm, '30m', KEPT_WARM);
      const sentAt = w.clock;
      await first.advance(60_000);
      return { second: await first.reload(), sentAt, w };
    }

    test('the session resumes as estimated and pings on schedule', async () => {
      const { second, sentAt } = await reloaded();
      const nextPingAt = sentAt + PING_OFFSET_MS['30m'];
      expect(second.engine.snapshot('s1')).toMatchObject({
        nextPingAt,
        ttl: '30m',
        ttlSource: 'estimated',
      });
      await second.advance(PING_OFFSET_MS['30m'] - 60_000);
      expect(second.pings).toEqual([nextPingAt]);
    });

    test.each([
      [89, 0],
      [91, 1],
    ])('a warm return after %i minutes gives %i rescues', async (minutes, count) => {
      const { second, w } = await reloaded();
      await second.advance((minutes - 1) * 60_000);
      await second.request('s1', warm, '30m', KEPT_WARM);
      expect(w.rescues.map((args) => args[3])).toEqual(
        Array.from({ length: count }, () => 'estimated')
      );
    });

    test('a warm return to another model after 91 minutes is no rescue', async () => {
      const { second, w } = await reloaded();
      await second.advance(90 * 60_000);
      expect(second.engine.snapshot('s1').lastPing).toBe('hit');
      await second.request('s1', warm, '12h', undefined, {
        id: 'gpt-5.6',
        providerID: 'omniroute',
      });
      expect(w.rescues).toEqual([]);
    });

    test('a turn answered after the reload, but sent before it, stays estimated', async () => {
      const { second } = await reloaded();
      await second.engine.responseObserved('s1', {
        isPing: false,
        kind: 'primary',
        model: MODEL,
        ok: true,
        usage: warm,
      });
      expect(second.engine.snapshot('s1')).toMatchObject({ ttl: '30m', ttlSource: 'estimated' });
    });

    test.each([
      ['an estimated', uncached, 'estimated'],
      ['a detected', write, 'detected'],
    ] as const)('the record says why on %s TTL', async (_name, usage, ttlSource) => {
      const w = world();
      await w.boot().request('s1', usage, '30m', KEPT_WARM);
      expect(w.records.get('s1')).toMatchObject({ keptWarm: KEPT_WARM, ttlSource });
    });

    test('the record of a later Claude turn no longer says so', async () => {
      const w = world();
      const first = w.boot();
      await first.request('s1', uncached, '30m', KEPT_WARM);
      await first.request('s1');
      expect(w.records.has('s1')).toBe(true);
      expect('keptWarm' in w.records.get('s1')!).toBe(false);
    });

    test('a session on a detected TTL is still kept warm after the reload', async () => {
      const w = world();
      const first = w.boot();
      await first.request('s1', write, '30m', KEPT_WARM);
      const second = await first.reload();
      expect(w.writes).toBe(1);
      // Only a kept-warm session counts a response with no cache activity as cached.
      await second.engine.responseObserved('s1', {
        isPing: false,
        kind: 'primary',
        model: { id: 'kimi-k3', providerID: 'omniroute' },
        ok: true,
        usage: uncached,
      });
      expect(second.engine.snapshot('s1').skipReason).toBeNull();
      expect(w.records.get('s1')?.keptWarm).toEqual(KEPT_WARM);
    });

    test('a reported TTL survives the reload and the next turn', async () => {
      const w = world();
      const first = w.boot();
      await first.request('s1', write, '30m', KEPT_WARM);
      const second = await first.reload();
      await second.request('s1', warm, '30m', KEPT_WARM);
      expect(second.engine.snapshot('s1')).toMatchObject({ ttl: '5m', ttlSource: 'detected' });
    });
  });

  test('a disposed engine restores nothing', async () => {
    const w = world();
    const first = w.boot();
    await first.request('s1');
    const record = w.records.get('s1')!;
    first.engine.dispose();

    const second = w.boot();
    second.engine.dispose();
    await second.engine.restore('s1', record);
    await second.advance(PING_OFFSET_MS['5m']);

    expect(second.pings).toEqual([]);
  });

  test('a rescue is still counted when the stretch crossed a reload', async () => {
    const w = world();
    const first = w.boot();
    await first.request('s1');
    await first.advance(PING_OFFSET_MS['5m']);
    const second = await first.reload();
    await second.advance(TTL_MS['5m'] + SAVINGS_EXPIRY_MARGIN_MS + 1000 - PING_OFFSET_MS['5m']);

    await second.request('s1', hit);

    expect(w.rescues).toHaveLength(1);
  });

  describe('a warm return past the original expiry, when the stretch crossed a reload', () => {
    const GPT: ModelRef = { id: 'gpt-5.6', providerID: 'omniroute' };

    /** Pings on `pinged` before a reload that rewrites the record with `change`, then a return on `model`. */
    async function returnAfterReload(
      ttl: '5m' | '30m',
      pinged: ModelRef,
      model: ModelRef,
      change: Partial<KeepaliveRecord> = {}
    ) {
      const w = world();
      const first = w.boot();
      await first.request('s1', writeNoBreakdown, ttl, undefined, pinged);
      await first.advance(PING_OFFSET_MS[ttl]);
      expect(first.engine.snapshot('s1').lastPing).toBe('hit');
      w.records.set('s1', { ...w.records.get('s1')!, ...change });
      const second = await first.reload();
      await second.advance(TTL_MS[ttl] + SAVINGS_EXPIRY_MARGIN_MS + 1000 - PING_OFFSET_MS[ttl]);
      await second.request('s1', hit, ttl, undefined, model);
      return w.rescues.map((args) => args[1]);
    }

    test.each([
      ['Claude', '5m' as const, MODEL],
      ['GPT', '30m' as const, GPT],
    ])('to the pinged %s model is a rescue', async (_name, ttl, model) => {
      expect(await returnAfterReload(ttl, model, model)).toEqual([
        { ref: model, reportedModel: undefined },
      ]);
    });

    test.each([
      ['Claude to another Claude model', '5m' as const, MODEL, { ...MODEL, id: 'claude-opus-5-5' }],
      ['GPT to Claude', '30m' as const, GPT, MODEL],
    ])('from %s is no rescue', async (_name, ttl, pinged, model) => {
      expect(await returnAfterReload(ttl, pinged, model)).toEqual([]);
    });

    test('is a rescue when the record does not name the pinged model', async () => {
      expect(await returnAfterReload('5m', MODEL, GPT, { model: null })).toEqual([
        { ref: GPT, reportedModel: undefined },
      ]);
    });
  });
});

describe('keepalive engine: what it stores', () => {
  test('nothing before a ping is armed', async () => {
    const w = world();
    const engine = w.boot();
    engine.engine.requestSent('s1', { isPing: false, kind: 'primary', requestedTtl: '5m' });
    await flush();

    expect(w.records.size).toBe(0);
    expect(w.writes).toBe(0);
  });

  test('a record once a ping is armed', async () => {
    const w = world();
    await w.boot().request('s1');

    expect(w.records.get('s1')).toMatchObject({
      contextTokens: CONTEXT + 100,
      model: MODEL,
      pingsUsed: 0,
      requestedTtl: '5m',
      ttl: '5m',
    });
  });

  test('the record goes when keepalive stops for the session', async () => {
    const w = world({ maxPings: 1 });
    const engine = w.boot();
    await engine.request('s1');
    expect(w.records.has('s1')).toBe(true);

    await engine.advance(PING_OFFSET_MS['5m']);

    expect(engine.engine.snapshot('s1').skipReason).toBe('exhausted');
    expect(w.records.has('s1')).toBe(false);
  });

  test('a small session is never stored', async () => {
    const w = world({ minContextTokens: CONTEXT * 2 });
    await w.boot().request('s1');

    expect(w.records.size).toBe(0);
  });

  test('restoring writes nothing when nothing changed', async () => {
    const w = world();
    const first = w.boot();
    await first.request('s1');
    const before = w.writes;

    await first.reload();

    expect(w.writes).toBe(before);
  });

  test('a store that throws does not stop the schedule', async () => {
    const pings: string[] = [];
    let timer: (() => void) | undefined;
    const engine: KeepaliveEngine = new KeepaliveEngine({
      clearTimer: () => {},
      isChild: async () => false,
      now: () => 0,
      onChange: () => {},
      persist: {
        remove: () => {
          throw new Error('storage down');
        },
        save: () => {
          throw new Error('storage down');
        },
      },
      ping: async (sessionID) => {
        pings.push(sessionID);
      },
      setTimer: (fn) => {
        timer = fn;
        return 1;
      },
      settings: async () => BUILTIN_DEFAULTS,
    });

    engine.requestSent('s1', { isPing: false, kind: 'primary', requestedTtl: '5m' });
    await flush();
    await engine.responseObserved('s1', { isPing: false, kind: 'primary', ok: true, usage: write });
    await flush();
    timer?.();

    expect(pings).toEqual(['s1']);
  });
});

describe('debug log', () => {
  const trace = useDebugTrace();

  test('engine.restore logs the record and what the engine already knew', async () => {
    const w = world();
    const first = w.boot();
    await first.request('s1');
    const record = w.records.get('s1')!;
    const second = w.boot();

    await second.engine.restore('s1', record);
    await second.engine.restore('s1', record);
    second.engine.dispose();
    await second.engine.restore('s2', record);

    const { lastRequestAt, pingsUsed } = record;
    expect(trace.events().filter(({ ev }) => ev === 'engine.restore')).toMatchObject([
      { disposed: false, known: false, lastRequestAt, pingsUsed, sessionID: 's1' },
      { disposed: false, known: true, lastRequestAt, pingsUsed, sessionID: 's1' },
      { disposed: true, known: false, lastRequestAt, pingsUsed, sessionID: 's2' },
    ]);
  });
});
