import { describe, expect, test } from 'bun:test';

import { TTL_MS } from '../../src/constants/keepalive.ts';
import type { KeepaliveRecord } from '../../src/models/keepalive.ts';
import {
  KEEPALIVE_KEY_PREFIX,
  KeepaliveStore,
  type KeepaliveOwner,
} from '../../src/services/keepalive-store.ts';

const NOW = 1_000_000_000;

const record: KeepaliveRecord = {
  contextTokens: 80_000,
  firstPrimaryContext: null,
  lastCache: { read: 79_000, total: 80_000 },
  lastPing: 'hit',
  lastRequestAt: NOW - 60_000,
  model: { id: 'claude-sonnet-5-5', providerID: 'anthropic' },
  originalExpiry: NOW + 100_000,
  pingsUsed: 2,
  prefix1hTokens: null,
  requestedTtl: '5m',
  split: false,
  stretchCharged: true,
  stretchHits: 2,
  ttl: '5m',
  ttlSource: 'detected',
};

function storage(pageSize = 100) {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async (key: string) => data.get(key),
    remove: async (key: string) => {
      data.delete(key);
    },
    scan: async ({ prefix, after }: { prefix: string; after?: string }) => {
      const keys = [...data.keys()].filter((key) => key.startsWith(prefix)).toSorted();
      const start = after === undefined ? 0 : keys.indexOf(after) + 1;
      const page = keys.slice(start, start + pageSize);
      const next = start + pageSize < keys.length ? page.at(-1) : undefined;
      return {
        entries: page.map((key) => ({ key, value: data.get(key) })),
        ...(next === undefined ? {} : { next }),
      };
    },
    set: async (key: string, value: unknown) => {
      data.set(key, value);
    },
  };
}

const MY_PID = 100;
const OTHER_PID = 200;

/** This process, in `directory`, with the given other processes still running. */
const owner = (directory = '/repo', pid = MY_PID, alive: number[] = [MY_PID]): KeepaliveOwner => ({
  directory,
  isAlive: (candidate) => alive.includes(candidate),
  pid,
});

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('KeepaliveStore', () => {
  test('a saved record comes back for the directory that saved it', async () => {
    const kv = storage();
    new KeepaliveStore(kv, owner()).save('s1', record);
    await settle();

    const restored = await new KeepaliveStore(kv, owner()).restorable(NOW);

    expect(restored).toEqual([{ record, sessionID: 's1' }]);
  });

  test('a kept-warm record comes back with why it is one', async () => {
    const kv = storage();
    const estimated: KeepaliveRecord = {
      ...record,
      requestedTtl: '30m',
      keptWarm: { by: 'savant', wire: 'openai-chat' },
      ttl: '30m',
      ttlSource: 'estimated',
    };
    new KeepaliveStore(kv, owner()).save('s1', estimated);
    await settle();

    expect(await new KeepaliveStore(kv, owner()).restorable(NOW)).toEqual([
      { record: estimated, sessionID: 's1' },
    ]);
  });

  test('a record written by 0.12.2 still loads', async () => {
    const kv = storage();
    // Spelled out rather than built from `record`, so a field added to the type cannot slip in here.
    const fields = {
      contextTokens: 80_000,
      firstPrimaryContext: 20_000,
      lastCache: { read: 79_000, total: 80_000 },
      lastPing: 'hit',
      lastRequestAt: NOW - 60_000,
      model: { id: 'gpt-5.6', providerID: 'openai' },
      originalExpiry: NOW + 100_000,
      pingsUsed: 2,
      prefix1hTokens: null,
      requestedTtl: '30m',
      split: true,
      stretchCharged: true,
      stretchHits: 2,
      ttl: '30m',
      ttlSource: 'requested',
    } satisfies KeepaliveRecord;
    kv.data.set(`${KEEPALIVE_KEY_PREFIX}s1`, {
      ...fields,
      directory: '/repo',
      pid: MY_PID,
      version: 1,
    });

    const restored = await new KeepaliveStore(kv, owner()).restorable(NOW);

    expect(restored).toStrictEqual([{ record: fields, sessionID: 's1' }]);
  });

  test('another directory does not restore it, and leaves it stored', async () => {
    const kv = storage();
    new KeepaliveStore(kv, owner()).save('s1', record);
    await settle();

    expect(await new KeepaliveStore(kv, owner('/other')).restorable(NOW)).toEqual([]);
    expect(kv.data.has(`${KEEPALIVE_KEY_PREFIX}s1`)).toBe(true);
  });

  test('a reload in the same process resumes it', async () => {
    const kv = storage();
    new KeepaliveStore(kv, owner()).save('s1', record);
    await settle();

    expect(await new KeepaliveStore(kv, owner()).restorable(NOW)).toHaveLength(1);
  });

  test('another running process in the same directory leaves it alone', async () => {
    const kv = storage();
    new KeepaliveStore(kv, owner('/repo', OTHER_PID)).save('s1', record);
    await settle();

    const mine = new KeepaliveStore(kv, owner('/repo', MY_PID, [MY_PID, OTHER_PID]));

    expect(await mine.restorable(NOW)).toEqual([]);
    expect(kv.data.get(`${KEEPALIVE_KEY_PREFIX}s1`)).toMatchObject({ pid: OTHER_PID });
  });

  test('a process that has gone is succeeded by this one, which claims the record', async () => {
    const kv = storage();
    new KeepaliveStore(kv, owner('/repo', OTHER_PID)).save('s1', record);
    await settle();

    const restored = await new KeepaliveStore(kv, owner('/repo', MY_PID, [MY_PID])).restorable(NOW);

    expect(restored).toEqual([{ record, sessionID: 's1' }]);
    expect(kv.data.get(`${KEEPALIVE_KEY_PREFIX}s1`)).toMatchObject({ pid: MY_PID });
  });

  test('a claimed record is not claimed a second time by the process after it', async () => {
    const kv = storage();
    new KeepaliveStore(kv, owner('/repo', OTHER_PID)).save('s1', record);
    await settle();

    await new KeepaliveStore(kv, owner('/repo', MY_PID, [MY_PID])).restorable(NOW);
    const third = new KeepaliveStore(kv, owner('/repo', 300, [MY_PID, 300]));

    expect(await third.restorable(NOW)).toEqual([]);
  });

  test('a gone process in another directory stays stored for its own directory', async () => {
    const kv = storage();
    new KeepaliveStore(kv, owner('/repo', OTHER_PID)).save('s1', record);
    await settle();

    expect(await new KeepaliveStore(kv, owner('/other', MY_PID, [MY_PID])).restorable(NOW)).toEqual(
      []
    );
    expect(kv.data.get(`${KEEPALIVE_KEY_PREFIX}s1`)).toMatchObject({ pid: OTHER_PID });
  });

  test('a record whose cache has expired is dropped, whichever directory owns it', async () => {
    const kv = storage();
    const store = new KeepaliveStore(kv, owner());
    store.save('s1', { ...record, lastRequestAt: NOW - TTL_MS['5m'] });
    await settle();

    expect(await new KeepaliveStore(kv, owner('/other')).restorable(NOW)).toEqual([]);
    expect(kv.data.size).toBe(0);
  });

  test('a record still inside its TTL is kept', async () => {
    const kv = storage();
    new KeepaliveStore(kv, owner()).save('s1', {
      ...record,
      lastRequestAt: NOW - TTL_MS['5m'] + 1,
    });
    await settle();

    expect(await new KeepaliveStore(kv, owner()).restorable(NOW)).toHaveLength(1);
  });

  test.each([
    ['not an object', 'garbage'],
    ['an unknown version', { version: 99 }],
    ['a missing field', { directory: '/repo', pid: MY_PID, version: 1 }],
    ['a missing owner', { ...record, directory: '/repo', version: 1 }],
    [
      'a TTL naming an inherited property',
      { ...record, directory: '/repo', pid: MY_PID, ttl: 'constructor', version: 1 },
    ],
    [
      'an unknown TTL source',
      { ...record, directory: '/repo', pid: MY_PID, ttlSource: 'guessed', version: 1 },
    ],
    ['an unknown TTL', { ...record, directory: '/repo', pid: MY_PID, ttl: '9h', version: 1 }],
    [
      'a non-numeric request time',
      { ...record, directory: '/repo', pid: MY_PID, lastRequestAt: 'x', version: 1 },
    ],
  ])('%s is dropped rather than restored', async (_name, stored) => {
    const kv = storage();
    kv.data.set(`${KEEPALIVE_KEY_PREFIX}s1`, stored);

    expect(await new KeepaliveStore(kv, owner()).restorable(NOW)).toEqual([]);
    expect(kv.data.size).toBe(0);
  });

  test.each([
    ['a boolean', true],
    ['null', null],
    ['no wire', { by: 'entry' }],
    ['an unknown wire', { by: 'entry', wire: 'gopher' }],
    ['an unknown reason', { by: 'magic', wire: 'openai-chat' }],
  ])('a malformed keptWarm, %s, drops the record', async (_name, keptWarm) => {
    const kv = storage();
    kv.data.set(`${KEEPALIVE_KEY_PREFIX}s1`, {
      ...record,
      directory: '/repo',
      keptWarm,
      pid: MY_PID,
      version: 1,
    });

    expect(await new KeepaliveStore(kv, owner()).restorable(NOW)).toEqual([]);
    expect(kv.data.size).toBe(0);
  });

  test('reads every page of a long scan', async () => {
    const kv = storage(2);
    const store = new KeepaliveStore(kv, owner());
    for (const id of ['a', 'b', 'c', 'd', 'e']) store.save(id, record);
    await settle();

    const restored = await new KeepaliveStore(kv, owner()).restorable(NOW);

    expect(restored.map((entry) => entry.sessionID)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  test('a storage failure restores nothing and does not reject', async () => {
    const kv = storage();
    kv.scan = async () => {
      throw new Error('storage down');
    };

    expect(await new KeepaliveStore(kv, owner()).restorable(NOW)).toEqual([]);
  });

  test('a save then a remove leaves nothing, even when the save is the slower write', async () => {
    const kv = storage();
    const { set } = kv;
    kv.set = async (key, value) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await set(key, value);
    };
    const store = new KeepaliveStore(kv, owner());

    store.save('s1', record);
    store.remove('s1');
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(kv.data.size).toBe(0);
  });

  test('a failed write neither throws nor blocks the next one', async () => {
    const kv = storage();
    const { set } = kv;
    let fail = true;
    kv.set = async (key, value) => {
      if (fail) {
        fail = false;
        throw new Error('disk full');
      }
      await set(key, value);
    };
    const store = new KeepaliveStore(kv, owner());

    store.save('s1', record);
    store.save('s1', { ...record, pingsUsed: 3 });
    await settle();

    const [entry] = await new KeepaliveStore(kv, owner()).restorable(NOW);
    expect(entry?.record.pingsUsed).toBe(3);
  });
});

describe('KeepaliveStore.restorable under the current config', () => {
  const stored = (directory: string, pid: number, from = record) => ({
    ...from,
    directory,
    pid,
    version: 1,
  });
  const KEY = `${KEEPALIVE_KEY_PREFIX}mine`;

  test("removes its own record that may not resume, without asking about others'", async () => {
    const kv = storage();
    kv.data.set(KEY, stored('/repo', MY_PID));
    kv.data.set(`${KEEPALIVE_KEY_PREFIX}elsewhere`, stored('/elsewhere', MY_PID));
    kv.data.set(`${KEEPALIVE_KEY_PREFIX}running`, stored('/repo', OTHER_PID));
    const store = new KeepaliveStore(kv, owner('/repo', MY_PID, [MY_PID, OTHER_PID]));
    const asked: KeepaliveRecord[] = [];

    const restored = await store.restorable(NOW, (candidate) => {
      asked.push(candidate);
      return null;
    });

    expect(restored).toEqual([]);
    expect(asked).toEqual([record]);
    expect([...kv.data.keys()].toSorted()).toEqual([
      `${KEEPALIVE_KEY_PREFIX}elsewhere`,
      `${KEEPALIVE_KEY_PREFIX}running`,
    ]);
  });

  test('an unchanged record is not written again', async () => {
    const kv = storage();
    const value = stored('/repo', MY_PID);
    kv.data.set(KEY, value);

    const restored = await new KeepaliveStore(kv, owner()).restorable(
      NOW,
      (candidate) => candidate
    );

    expect(restored).toEqual([{ record, sessionID: 'mine' }]);
    expect(kv.data.get(KEY)).toBe(value);
  });

  test.each([
    ['its own', MY_PID],
    ['a gone process', OTHER_PID],
  ])('an adjusted record of %s is handed back and stored', async (_name, pid) => {
    const kv = storage();
    kv.data.set(KEY, stored('/repo', pid));
    const adjusted: KeepaliveRecord = { ...record, ttl: '1h' };

    const restored = await new KeepaliveStore(kv, owner()).restorable(NOW, () => adjusted);

    expect(restored).toEqual([{ record: adjusted, sessionID: 'mine' }]);
    expect(kv.data.get(KEY)).toEqual(stored('/repo', MY_PID, adjusted));
  });

  test('a failed write of an adjusted record costs neither it nor the records after it', async () => {
    const kv = storage();
    for (const id of ['a', 'b', 'c']) {
      kv.data.set(`${KEEPALIVE_KEY_PREFIX}${id}`, stored('/repo', MY_PID));
    }
    const { set } = kv;
    kv.set = async (key, value) => {
      if (key.endsWith('/b')) throw new Error('disk full');
      await set(key, value);
    };
    const adjusted: KeepaliveRecord = { ...record, ttl: '1h' };

    const restored = await new KeepaliveStore(kv, owner()).restorable(NOW, () => adjusted);

    expect(restored).toEqual(['a', 'b', 'c'].map((sessionID) => ({ record: adjusted, sessionID })));
  });

  test('a failed remove of a rejected record costs neither the records after it nor its rejection', async () => {
    const kv = storage();
    for (const id of ['a', 'b', 'c']) {
      kv.data.set(`${KEEPALIVE_KEY_PREFIX}${id}`, stored('/repo', MY_PID));
    }
    const rejected: KeepaliveRecord = { ...record, model: { id: 'kimi-k3', providerID: 'omni' } };
    kv.data.set(`${KEEPALIVE_KEY_PREFIX}b`, stored('/repo', MY_PID, rejected));
    kv.remove = async () => {
      throw new Error('disk full');
    };

    const restored = await new KeepaliveStore(kv, owner()).restorable(NOW, (candidate) =>
      candidate.model?.id === 'kimi-k3' ? null : candidate
    );

    expect(restored).toEqual(['a', 'c'].map((sessionID) => ({ record, sessionID })));
  });

  test("a gone process's record that cannot be claimed is not restored", async () => {
    const kv = storage();
    kv.data.set(KEY, stored('/repo', OTHER_PID));
    kv.set = async () => {
      throw new Error('disk full');
    };

    expect(await new KeepaliveStore(kv, owner()).restorable(NOW)).toEqual([]);
    expect(kv.data.get(KEY)).toMatchObject({ pid: OTHER_PID });
  });

  test.each([
    ['adjusted', { ...record, ttl: '1h' }],
    ['dropped', null],
  ] as const)(
    'a save made during the scan survives the older record being %s',
    async (_name, to) => {
      const kv = storage();
      kv.data.set(KEY, stored('/repo', MY_PID));
      const store = new KeepaliveStore(kv, owner());
      const newer: KeepaliveRecord = { ...record, lastRequestAt: NOW };
      const { scan } = kv;
      kv.scan = async (input) => {
        const page = await scan(input);
        store.save('mine', newer);
        await settle();
        return page;
      };

      await store.restorable(NOW, () => to);
      await settle();

      expect(kv.data.get(KEY)).toEqual(stored('/repo', MY_PID, newer));
    }
  );

  test('a save made while an adjusted record is being written lands after it', async () => {
    const kv = storage();
    kv.data.set(KEY, stored('/repo', MY_PID));
    const store = new KeepaliveStore(kv, owner());
    const newer: KeepaliveRecord = { ...record, lastRequestAt: NOW };
    const { set } = kv;
    kv.set = async (key, value) => {
      kv.set = set;
      store.save('mine', newer);
      await settle();
      await set(key, value);
    };

    await store.restorable(NOW, (candidate) => ({ ...candidate, ttl: '1h' }));
    await settle();

    expect(kv.data.get(KEY)).toEqual(stored('/repo', MY_PID, newer));
  });

  test('a session on a longer lifetime outlasts its first one across a second restart', async () => {
    const kv = storage();
    kv.data.set(KEY, stored('/repo', MY_PID));
    const lengthen = (candidate: KeepaliveRecord): KeepaliveRecord => ({ ...candidate, ttl: '1h' });
    await new KeepaliveStore(kv, owner()).restorable(NOW, lengthen);

    const later = NOW + TTL_MS['5m'];

    expect(await new KeepaliveStore(kv, owner()).restorable(later, lengthen)).toHaveLength(1);
  });

  test('a record whose shorter lifetime has already passed is removed', async () => {
    const kv = storage();
    const lastRequestAt = NOW - TTL_MS['5m'];
    kv.data.set(KEY, stored('/repo', MY_PID, { ...record, lastRequestAt, ttl: '1h' }));

    const restored = await new KeepaliveStore(kv, owner()).restorable(NOW, (candidate) => ({
      ...candidate,
      ttl: '5m',
    }));

    expect(restored).toEqual([]);
    expect(kv.data.size).toBe(0);
  });

  test('a record already past its stored lifetime is removed without asking for a longer one', async () => {
    const kv = storage();
    const lastRequestAt = NOW - TTL_MS['5m'];
    kv.data.set(KEY, stored('/repo', MY_PID, { ...record, lastRequestAt }));

    const restored = await new KeepaliveStore(kv, owner()).restorable(NOW, (candidate) => ({
      ...candidate,
      ttl: '1h',
    }));

    expect(restored).toEqual([]);
    expect(kv.data.size).toBe(0);
  });
});
