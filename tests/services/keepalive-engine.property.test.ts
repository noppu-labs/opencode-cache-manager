import { expect, test } from 'bun:test';

import * as fc from 'fast-check';

import { BUILTIN_DEFAULTS } from '../../src/config/settings.ts';
import { TTL_MS } from '../../src/constants/keepalive.ts';
import type { CacheUsage } from '../../src/models/cache.ts';
import type { KeepaliveSnapshot } from '../../src/models/keepalive.ts';
import { KeepaliveEngine } from '../../src/services/keepalive-engine.ts';

const SESSION = 'ses_a';
const CONTEXT = 80_000;

const usageOf = (read: number, write: number): CacheUsage => ({
  cacheReadTokens: read,
  cacheWriteTokens: write,
  inputTokens: 0,
  outputTokens: 0,
  write12hTokens: undefined,
  write1hTokens: write,
  write30mTokens: undefined,
  write5mTokens: 0,
});
const WRITE = usageOf(0, CONTEXT);
const HIT = usageOf(CONTEXT, 0);

type Outcome = NonNullable<KeepaliveSnapshot['lastPing']>;

/** An engine on a fake clock whose pings end as `outcomes` says, in order, then hit. */
function fakeHost(maxPings: number, outcomes: readonly Outcome[]) {
  let clock = 0;
  let timer: { at: number; fn: () => void } | undefined;
  const pings: Outcome[] = [];
  const engine = new KeepaliveEngine({
    clearTimer: () => {
      timer = undefined;
    },
    isChild: async () => false,
    now: () => clock,
    onChange: () => {},
    ping: async () => {
      const outcome = outcomes[pings.length] ?? 'hit';
      pings.push(outcome);
      engine.requestSent(SESSION, { isPing: true, pingPrompt: true, requestedTtl: '1h' });
      if (outcome === 'failed') throw new Error('network');
      await engine.responseObserved(SESSION, {
        isPing: true,
        kind: 'generate',
        ok: true,
        usage: outcome === 'hit' ? HIT : WRITE,
      });
    },
    setTimer: (fn, ms) => {
      timer = { at: clock + ms, fn };
      return timer;
    },
    settings: async () => ({ ...BUILTIN_DEFAULTS, maxPings }),
  });
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  return {
    advance: async (ms: number) => {
      const target = clock + ms;
      while (timer !== undefined && timer.at <= target) {
        const due = timer;
        timer = undefined;
        clock = Math.max(clock, due.at);
        due.fn();
        await flush();
      }
      clock = target;
    },
    engine,
    flush,
    pings,
  };
}

const step = fc.record({
  kind: fc.constantFrom('title' as const, 'generate' as const),
  ok: fc.boolean(),
  wait: fc.integer({ max: TTL_MS['1h'], min: 0 }),
});

test('no sequence of title and generate requests gives an idle session more pings', async () => {
  await fc.assert(
    fc.property(
      fc.integer({ max: 4, min: 1 }),
      fc.array(fc.constantFrom<Outcome>('hit', 'miss', 'failed'), { maxLength: 6 }),
      fc.array(step, { maxLength: 15 }),
      async (maxPings, outcomes, steps) => {
        const host = fakeHost(maxPings, outcomes);
        host.engine.requestSent(SESSION, { isPing: false, kind: 'primary', requestedTtl: '1h' });
        await host.engine.responseObserved(SESSION, {
          isPing: false,
          kind: 'primary',
          ok: true,
          usage: WRITE,
        });

        let used = 0;
        for (const { kind, ok, wait } of steps) {
          await host.advance(wait);
          host.engine.requestSent(SESSION, { isPing: false, kind, requestedTtl: '1h' });
          await host.flush();
          await host.engine.responseObserved(SESSION, {
            isPing: false,
            kind,
            ok,
            usage: ok ? HIT : undefined,
          });
          const { pingsUsed } = host.engine.snapshot(SESSION);
          expect(pingsUsed).toBeGreaterThanOrEqual(used);
          used = pingsUsed;
        }

        expect(host.pings.length).toBeLessThanOrEqual(maxPings);
        // Nothing follows a miss.
        const missed = host.pings.indexOf('miss');
        expect(missed === -1 || missed === host.pings.length - 1).toBe(true);
      }
    )
  );
});
