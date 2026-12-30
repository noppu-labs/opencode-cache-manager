import { describe, expect, test } from 'bun:test';

import type { KeepaliveSnapshot } from '../../src/models/keepalive.ts';
import type { SavingsReadout } from '../../src/models/savings.ts';
import { claudeAgentLines, sidebarLines, type SidebarLine } from '../../src/ui/sidebar-lines.ts';

const NOW = 1_000_000_000;
const MIN = 60_000;
const clock = (_ms: number) => 'HH:MM';

function snap(overrides: Partial<KeepaliveSnapshot> = {}): KeepaliveSnapshot {
  return {
    sessionID: 'ses_1',
    ttl: '5m',
    ttlSource: 'detected',
    lastRequestAt: NOW - MIN,
    expiresAt: NOW + 4 * MIN,
    nextPingAt: null,
    pingsUsed: 0,
    maxPings: 5,
    minContextTokens: 50_000,
    lastPing: null,
    skipReason: null,
    contextTokens: 80_000,
    lastCache: null,
    showSavings: true,
    savings: null,
    modelSavings: null,
    ...overrides,
  };
}

const lines = (s: KeepaliveSnapshot | undefined): SidebarLine[] => sidebarLines(s, NOW, clock);

const TITLE: SidebarLine = { text: 'Cache', tone: 'base', bold: true };
const WARM: SidebarLine[] = [
  { text: 'status', tone: 'base', bullet: 'success', right: 'warm' },
  { text: 'expires', tone: 'base', right: 'HH:MM (4m)' },
];
const TTL: SidebarLine = { text: 'ttl', tone: 'base', right: '5m (detected)' };
const HEADER: SidebarLine[] = [TITLE, ...WARM, TTL];
const noResponse = {
  ttl: null,
  ttlSource: null,
  expiresAt: null,
  skipReason: 'no-cache-seen',
} as const;

describe('sidebarLines', () => {
  const WAITING: SidebarLine[] = [TITLE, { text: 'waiting for first response', tone: 'muted' }];

  test('waits without a snapshot, e.g. right after a restart', () => {
    expect(lines(undefined)).toEqual(WAITING);
  });

  test('waits before any request was sent', () => {
    expect(lines(snap({ ...noResponse, lastRequestAt: null, contextTokens: null }))).toEqual(
      WAITING
    );
  });

  test('renders nothing for child sessions', () => {
    expect(lines(snap({ skipReason: 'child' }))).toEqual([]);
  });

  test('renders nothing when a response arrived without cache activity', () => {
    expect(lines(snap({ ...noResponse, contextTokens: 1200 }))).toEqual([]);
  });

  test('shows the partial cache readout and why no ping is scheduled', () => {
    const result = lines(
      snap({
        skipReason: 'insufficient-cache',
        lastCache: { read: 7551, total: 21_882 },
      })
    );
    expect(result[0]).toEqual(TITLE);
    expect(result.find((line) => line.text === 'cached')?.right).toStartWith('34%');
    expect(result.find((line) => line.text === 'keepalive')?.right).toBe('off · too little cached');
    expect(result.some((line) => line.text === 'next ping')).toBe(false);
  });

  test('shows a waiting line while the first response is outstanding', () => {
    expect(lines(snap({ ...noResponse, contextTokens: null }))).toEqual(WAITING);
  });

  test('status row comes first, then the ttl row', () => {
    expect(lines(snap({ ttl: '1h', ttlSource: 'requested' })).slice(0, 4)).toEqual([
      TITLE,
      ...WARM,
      { text: 'ttl', tone: 'base', right: '1h (requested)' },
    ]);
  });

  test.each(['30m', '12h'] as const)(
    'the ttl row shows the OpenAI lifetime %s as requested',
    (ttl) => {
      expect(
        lines(snap({ ttl, ttlSource: 'requested' })).find((line) => line.text === 'ttl')
      ).toEqual({
        text: 'ttl',
        tone: 'base',
        right: `${ttl} (requested)`,
      });
    }
  );

  test('an expired cache shows an error status and the ttl row only', () => {
    expect(
      lines(snap({ expiresAt: NOW - 5 * MIN, skipReason: 'missed', nextPingAt: NOW + 1 }))
    ).toEqual([
      TITLE,
      { text: 'status', tone: 'base', bullet: 'error', right: 'expired' },
      { text: 'expired', tone: 'base', right: '5m ago' },
      TTL,
    ]);
    expect(lines(snap({ expiresAt: NOW }))[2]).toEqual({
      text: 'expired',
      tone: 'base',
      right: '0s ago',
    });
  });

  test('warm with a scheduled ping', () => {
    expect(lines(snap({ nextPingAt: NOW + 3 * MIN, pingsUsed: 0 }))).toEqual([
      ...HEADER,
      { text: 'next ping', tone: 'base', right: 'HH:MM (3m)' },
      { text: 'pings', tone: 'base', right: '0/5' },
    ]);
  });

  test('pings row ticks on a hit, and flags a miss or failure', () => {
    const base = { nextPingAt: NOW + MIN, pingsUsed: 2 };
    expect(lines(snap({ ...base, lastPing: 'hit' }))[5]).toEqual({
      text: 'pings',
      tone: 'base',
      right: '2/5 ✓ hit',
      rightTone: 'success',
    });
    expect(lines(snap({ ...base, lastPing: 'miss' }))[5]).toEqual({
      text: 'pings',
      tone: 'base',
      right: '2/5 ✗ miss',
      rightTone: 'error',
    });
    expect(lines(snap({ ...base, lastPing: 'failed' }))[5]).toEqual({
      text: 'pings',
      tone: 'base',
      right: '2/5 ✗ failed',
      rightTone: 'error',
    });
  });

  test('a failed ping with nothing scheduled still shows the pings row', () => {
    expect(lines(snap({ pingsUsed: 1, lastPing: 'failed' }))).toEqual([
      ...HEADER,
      { text: 'pings', tone: 'base', right: '1/5 ✗ failed', rightTone: 'error' },
    ]);
  });

  test('exhausted pings turn the status to a warning and show next ping none', () => {
    expect(lines(snap({ skipReason: 'exhausted', pingsUsed: 5, lastPing: 'hit' }))).toEqual([
      TITLE,
      { ...WARM[0], bullet: 'warning' },
      WARM[1],
      TTL,
      { text: 'next ping', tone: 'base', right: 'none' },
      { text: 'pings', tone: 'base', right: '5/5 ✓ hit', rightTone: 'success' },
    ]);
  });

  test('small context explains why keepalive is off', () => {
    expect(lines(snap({ skipReason: 'small-context', contextTokens: 31_000 }))).toEqual([
      ...HEADER,
      { text: 'keepalive', tone: 'base', right: 'off · 31k < 50k' },
    ]);
  });

  test('small context rounds thousands to the nearest k', () => {
    expect(
      lines(
        snap({ skipReason: 'small-context', contextTokens: 30_600, minContextTokens: 49_600 })
      )[4].right
    ).toBe('off · 31k < 50k');
  });

  test('disabled keepalive', () => {
    expect(lines(snap({ skipReason: 'disabled' }))).toEqual([
      ...HEADER,
      { text: 'keepalive', tone: 'base', right: 'off · disabled' },
    ]);
  });

  test('a missed ping stops keepalive', () => {
    expect(lines(snap({ skipReason: 'missed', pingsUsed: 1, lastPing: 'miss' }))).toEqual([
      ...HEADER,
      { text: 'keepalive', tone: 'base', right: 'stopped · last ping missed', rightTone: 'error' },
    ]);
  });

  test('a ping that can no longer land before expiry says so', () => {
    expect(lines(snap({ skipReason: 'too-late', pingsUsed: 2, lastPing: 'failed' }))).toEqual([
      ...HEADER,
      {
        right: 'stopped · no ping fits before expiry',
        rightTone: 'error',
        text: 'keepalive',
        tone: 'base',
      },
    ]);
  });

  test('a ping that would go to another model stops keepalive', () => {
    expect(lines(snap({ skipReason: 'other-model' }))).toEqual([
      ...HEADER,
      { right: 'stopped · model changed', text: 'keepalive', tone: 'base' },
    ]);
  });

  test('the model change is shown even when an earlier attempt of the ping failed', () => {
    const failed = snap({ skipReason: 'other-model', pingsUsed: 1, lastPing: 'failed' });
    expect(lines(failed)).toEqual(lines(snap({ skipReason: 'other-model' })));
  });

  test('a busy session is waiting rather than pinged', () => {
    expect(lines(snap({ skipReason: 'busy' }))).toEqual([
      ...HEADER,
      { text: 'keepalive', tone: 'base', right: 'waiting · session busy' },
    ]);
  });

  test('uses the injected clock for HH:MM', () => {
    const seen: number[] = [];
    sidebarLines(snap({ nextPingAt: NOW + 3 * MIN }), NOW, (ms) => {
      seen.push(ms);
      return '09:05';
    });
    expect(seen).toEqual([NOW + 4 * MIN, NOW + 3 * MIN]);
  });

  test('default clock renders local 24h HH:MM', () => {
    const out = sidebarLines(snap(), NOW);
    expect(out[2].right).toMatch(/^\d{2}:\d{2} \(4m\)$/u);
  });
});

describe('sidebarLines: cached line', () => {
  const cache = { read: 14_000, total: 16_000 };
  const CACHED: SidebarLine = { text: 'cached', tone: 'base', right: '87% · 14k / 16k' };

  test('sits directly under status on a warm cache', () => {
    const out = lines(snap({ lastCache: cache }));
    expect(out.slice(0, 4)).toEqual([TITLE, WARM[0], CACHED, WARM[1]]);
  });

  test('sits directly under status on an expired cache', () => {
    const out = lines(snap({ lastCache: cache, expiresAt: NOW - MIN }));
    expect(out[1].right).toBe('expired');
    expect(out[2]).toEqual(CACHED);
  });

  test('follows the ttl row when no expiry is known yet', () => {
    expect(lines(snap({ lastCache: cache, expiresAt: null }))).toEqual([TITLE, TTL, CACHED]);
  });

  test('a near-total read never rounds up to 100%', () => {
    const out = lines(snap({ lastCache: { read: 9960, total: 10_000 } }));
    expect(out[2]?.right).toBe('99% · 10k / 10k');
  });

  test('a null lastCache adds no cached line', () => {
    expect(lines(snap()).some((l) => l.text === 'cached')).toBe(false);
  });

  test('shows a zero hit rate', () => {
    const out = lines(snap({ lastCache: { read: 0, total: 16_100 } }));
    expect(out[2]).toEqual({ text: 'cached', tone: 'base', right: '0% · 0 / 16.1k' });
  });

  test('formats the percentage and counts compactly', () => {
    const out = lines(snap({ lastCache: { read: 14_800, total: 16_100 } }));
    expect(out[2]).toEqual({ text: 'cached', tone: 'base', right: '91% · 14.8k / 16.1k' });
  });
});

describe('sidebarLines: implicit sessions', () => {
  const implicit = {
    ttl: null,
    ttlSource: null,
    expiresAt: null,
    nextPingAt: null,
    skipReason: 'implicit',
  } as const;
  const KEEPALIVE: SidebarLine = { text: 'keepalive', tone: 'base', right: 'n/a · implicit cache' };

  test('shows cached and an n/a keepalive row', () => {
    expect(lines(snap({ ...implicit, lastCache: { read: 14_000, total: 16_000 } }))).toEqual([
      TITLE,
      { text: 'cached', tone: 'base', right: '87% · 14k / 16k' },
      KEEPALIVE,
    ]);
  });

  test('shows only the n/a keepalive row after a request whose response reported no usage', () => {
    expect(lines(snap(implicit))).toEqual([TITLE, KEEPALIVE]);
  });

  test('waits for the first response while no request has been sent', () => {
    expect(lines(snap({ ...implicit, lastRequestAt: null }))).toEqual([
      TITLE,
      { text: 'waiting for first response', tone: 'muted' },
    ]);
  });

  test('renders nothing for a child session', () => {
    expect(lines(snap({ ...implicit, skipReason: 'child' }))).toEqual([]);
  });
});

describe('sidebarLines: savings rows', () => {
  const readout = (overrides: Partial<SavingsReadout> = {}): SavingsReadout => ({
    priced: true,
    pings: 2,
    rescues: 2,
    avoidedTokens: 282_000,
    netUsd: 0.42,
    returnRatio: 9,
    stretchUsd: 0.05,
    ...overrides,
  });
  const warm = (
    savings: SavingsReadout | null,
    overrides: Partial<KeepaliveSnapshot> = {}
  ): SidebarLine[] =>
    lines(snap({ pingsUsed: 2, lastPing: 'hit', nextPingAt: NOW + MIN, savings, ...overrides }));
  const rows = (ls: SidebarLine[]): string[] =>
    ls
      .filter((l) => ['pings', 'saved', 'this model', 'return'].includes(l.text))
      .map((l) => `${l.text} ${l.right}`);

  test('priced: suffix on pings, then saved and return', () => {
    expect(rows(warm(readout()))).toEqual([
      'pings 2/5 ✓ hit ($0.05)',
      'saved $0.42 · 2 rewrites',
      'return 9× ping cost',
    ]);
    expect(warm(readout()).at(-3)?.rightTone).toBe('success');
  });

  test('unpriced: no suffix, tokens instead of dollars', () => {
    const r = readout({ priced: false, netUsd: null, stretchUsd: null });
    expect(rows(warm(r))).toEqual([
      'pings 2/5 ✓ hit',
      'saved 2 rewrites · 282k',
      'return 9× ping cost',
    ]);
  });

  test('priced without a stretch cost has no suffix', () => {
    expect(rows(warm(readout({ stretchUsd: null })))[0]).toBe('pings 2/5 ✓ hit');
  });

  test('singular rewrite', () => {
    expect(rows(warm(readout({ rescues: 1 })))[1]).toBe('saved $0.42 · 1 rewrite');
  });

  test('a negative net below a cent', () => {
    expect(rows(warm(readout({ netUsd: -0.004, returnRatio: 0.5 })))[1]).toBe(
      'saved -<$0.01 · 2 rewrites'
    );
  });

  test('a negative net shows a signed dollar figure while rescues are counted', () => {
    expect(rows(warm(readout({ netUsd: -0.05, returnRatio: 0.5 })))[1]).toBe(
      'saved -$0.05 · 2 rewrites'
    );
  });

  test('no return row without a ratio', () => {
    expect(rows(warm(readout({ returnRatio: null })))).toHaveLength(2);
  });

  test('pings paid but nothing saved', () => {
    expect(rows(warm(readout({ rescues: 0, returnRatio: null, netUsd: -0.05 })))).toEqual([
      'pings 2/5 ✓ hit ($0.05)',
      'saved nothing yet',
    ]);
  });

  test('no rows before the first ping', () => {
    expect(
      rows(warm(readout({ pings: 0, rescues: 0, returnRatio: null, stretchUsd: null })))
    ).toEqual(['pings 2/5 ✓ hit']);
  });

  test('hidden when savings are off', () => {
    const off = warm(readout(), { showSavings: false });
    expect(rows(off)).toEqual(['pings 2/5 ✓ hit']);
    expect(off).toEqual(warm(null));
  });

  test('also on the pings-used-up layout', () => {
    const ls = warm(readout(), { nextPingAt: null, skipReason: 'exhausted', pingsUsed: 5 });
    expect(rows(ls).slice(1)).toEqual(['saved $0.42 · 2 rewrites', 'return 9× ping cost']);
  });

  test('after the ttl row on the expired layout', () => {
    const ls = lines(snap({ expiresAt: NOW - MIN, savings: readout() }));
    expect(ls.map((l) => l.text).slice(-3)).toEqual(['ttl', 'saved', 'return']);
  });

  test('the model row sits between saved and return', () => {
    const ls = warm(readout({ rescues: 3 }), {
      modelSavings: readout({ netUsd: 0.1, rescues: 1 }),
    });
    expect(rows(ls)).toEqual([
      'pings 2/5 ✓ hit ($0.05)',
      'saved $0.42 · 3 rewrites',
      'this model $0.10 · 1 rewrite',
      'return 9× ping cost',
    ]);
    expect(ls.find((l) => l.text === 'this model')?.tone).toBe('base');
  });

  test('no model row without a model readout', () => {
    expect(rows(warm(readout(), { modelSavings: null }))).toEqual([
      'pings 2/5 ✓ hit ($0.05)',
      'saved $0.42 · 2 rewrites',
      'return 9× ping cost',
    ]);
  });

  test('a snapshot without modelSavings has no this-model row', () => {
    const old = snap({ savings: readout() });
    Reflect.deleteProperty(old, 'modelSavings');
    expect(
      lines(old)
        .map((l) => l.text)
        .slice(-4)
    ).toEqual(['ttl', 'pings', 'saved', 'return']);
  });

  test('nothing saved on this model yet', () => {
    const modelSavings = readout({
      pings: 0,
      rescues: 0,
      priced: false,
      netUsd: null,
      returnRatio: null,
      stretchUsd: null,
    });
    expect(rows(warm(readout(), { modelSavings }))[2]).toBe('this model nothing yet');
  });

  test('a priced model beside an unpriced session', () => {
    const session = readout({ priced: false, netUsd: null, stretchUsd: null });
    const modelSavings = readout({ netUsd: 0.1, rescues: 1 });
    expect(rows(warm(session, { modelSavings })).slice(1, 3)).toEqual([
      'saved 2 rewrites · 282k',
      'this model $0.10 · 1 rewrite',
    ]);
  });

  test('no model row while the session has saved nothing', () => {
    const session = readout({ rescues: 0, returnRatio: null, netUsd: -0.05 });
    expect(rows(warm(session, { modelSavings: readout() })).slice(1)).toEqual([
      'saved nothing yet',
    ]);
  });

  test('hidden with the other rows when savings are off', () => {
    const off = warm(readout(), { showSavings: false, modelSavings: readout() });
    expect(rows(off)).toEqual(['pings 2/5 ✓ hit']);
  });

  test('on the expired layout too', () => {
    const ls = lines(snap({ expiresAt: NOW - MIN, savings: readout(), modelSavings: readout() }));
    expect(ls.map((l) => l.text).slice(-4)).toEqual(['ttl', 'saved', 'this model', 'return']);
  });

  test('never on the implicit layout', () => {
    expect(rows(lines(snap({ skipReason: 'implicit', savings: readout() })))).toEqual([]);
  });

  test.each([
    ['missed', 'stopped · last ping missed'],
    ['busy', 'waiting · session busy'],
    ['disabled', 'off · disabled'],
    ['small-context', 'off · 30k < 50k'],
    ['too-late', 'stopped · no ping fits before expiry'],
    ['other-model', 'stopped · model changed'],
  ] as const)('%s keepalive row is followed by the savings rows', (skipReason, right) => {
    const ls = warm(readout(), { skipReason, contextTokens: 30_000 });
    expect(ls.find((l) => l.text === 'keepalive')?.right).toBe(right);
    expect(rows(ls)).toEqual(['saved $0.42 · 2 rewrites', 'return 9× ping cost']);
    expect(ls.at(-3)?.text).toBe('keepalive');
  });
});

describe('claudeAgentLines', () => {
  const STATUS: SidebarLine = {
    text: 'status',
    tone: 'base',
    bullet: 'muted',
    right: 'managed by Claude Code',
  };
  const AGENT_TTL: SidebarLine = { text: 'ttl', tone: 'base', right: '1h (detected)' };

  test('before a response there are only the status and ttl rows', () => {
    expect(claudeAgentLines(null)).toEqual([TITLE, STATUS, AGENT_TTL]);
  });

  test('the cached row sits between them, as in a managed session', () => {
    expect(claudeAgentLines({ read: 92_000, total: 100_000 })).toEqual([
      TITLE,
      STATUS,
      { text: 'cached', tone: 'base', right: '92% · 92k / 100k' },
      AGENT_TTL,
    ]);
  });
});

describe('sidebarLines: estimated lifetimes', () => {
  const estimated = { ttl: '30m', ttlSource: 'estimated' } as const;
  const PINGS: SidebarLine = { text: 'pings', tone: 'base', right: '0/5' };
  const ESTIMATED_TTL: SidebarLine = { text: 'ttl', tone: 'base', right: '30m (estimated)' };
  const MAYBE_EXPIRED: SidebarLine = {
    text: 'status',
    tone: 'base',
    bullet: 'warning',
    right: 'may have expired',
  };

  test('marks the expiry of a warm cache as approximate', () => {
    expect(lines(snap(estimated))).toEqual([
      TITLE,
      WARM[0],
      { text: 'expires', tone: 'base', right: '~HH:MM (4m)' },
      ESTIMATED_TTL,
      PINGS,
    ]);
  });

  test('past the estimate only says the cache may have expired', () => {
    const savings: SavingsReadout = {
      priced: true,
      pings: 2,
      rescues: 2,
      avoidedTokens: 282_000,
      netUsd: 0.42,
      returnRatio: 9,
      stretchUsd: 0.05,
    };
    expect(
      lines(
        snap({
          ...estimated,
          expiresAt: NOW - 5 * MIN,
          skipReason: 'missed',
          nextPingAt: NOW + 1,
          lastCache: { read: 14_000, total: 16_000 },
          savings,
        })
      )
    ).toEqual([
      TITLE,
      MAYBE_EXPIRED,
      { text: 'cached', tone: 'base', right: '87% · 14k / 16k' },
      ESTIMATED_TTL,
      { text: 'saved', tone: 'base', right: '$0.42 · 2 rewrites' },
      { text: 'return', tone: 'base', right: '9× ping cost' },
    ]);
  });

  test('may have expired from the estimated instant on, with no cached row when unknown', () => {
    expect(lines(snap({ ...estimated, expiresAt: NOW }))).toEqual([
      TITLE,
      MAYBE_EXPIRED,
      ESTIMATED_TTL,
    ]);
  });

  test('a requested lifetime keeps the exact expiry and the expired rows', () => {
    const requested = { ttl: '1h', ttlSource: 'requested' } as const;
    const ttl: SidebarLine = { text: 'ttl', tone: 'base', right: '1h (requested)' };
    expect(lines(snap(requested))).toEqual([TITLE, ...WARM, ttl, PINGS]);
    expect(lines(snap({ ...requested, expiresAt: NOW - MIN }))).toEqual([
      TITLE,
      { text: 'status', tone: 'base', bullet: 'error', right: 'expired' },
      { text: 'expired', tone: 'base', right: '1m ago' },
      ttl,
    ]);
  });

  test.each([NOW + 4 * MIN, NOW - MIN])(
    'an unmanaged model keeps the implicit rows over a leftover estimate (expiry %i)',
    (expiresAt) => {
      expect(lines(snap({ ...estimated, expiresAt, skipReason: 'implicit' }))).toEqual([
        TITLE,
        { text: 'keepalive', tone: 'base', right: 'n/a · implicit cache' },
      ]);
    }
  );
});
