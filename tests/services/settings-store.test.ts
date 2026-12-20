import { describe, expect, test } from 'bun:test';

import { BUILTIN_DEFAULTS } from '../../src/config/settings.ts';
import type { KV, ScannableKV } from '../../src/models/storage.ts';
import { LEDGER_KEY_PREFIX } from '../../src/services/ledger-store.ts';
import {
  SESSION_KEY_PREFIX,
  SettingsStore,
  sweepDeletedSessions,
} from '../../src/services/settings-store.ts';
import { memoryKv } from '../helpers/memory-kv.ts';

describe('SettingsStore', () => {
  test("modeFor() is the session's effective mode", async () => {
    const { kv } = memoryKv();
    const store = new SettingsStore(kv, { mode: '1h' });
    await store.setSession('ses_a', { mode: 'hybrid' });
    expect(await store.modeFor('ses_a')).toBe('hybrid');
    expect(await store.modeFor('ses_b')).toBe('1h');
  });

  test("modeFor() falls back to the global mode when the session's record cannot be read", async () => {
    const { kv } = memoryKv();
    const store = new SettingsStore(
      {
        ...kv,
        get: async () => {
          throw new Error('storage down');
        },
      },
      { mode: '1h' }
    );
    expect(await store.modeFor('ses_a')).toBe('1h');
  });

  test('hasSessionMode is false for a fresh session', async () => {
    const { kv } = memoryKv();
    const store = new SettingsStore(kv, { mode: '1h' });
    expect(await store.hasSessionMode('ses_a')).toBe(false);
  });

  test('hasSessionMode is true after setSession with a mode', async () => {
    const { kv } = memoryKv();
    const store = new SettingsStore(kv, {});
    await store.setSession('ses_a', { mode: 'hybrid' });
    expect(await store.hasSessionMode('ses_a')).toBe(true);
    expect(await store.hasSessionMode('ses_b')).toBe(false);
  });

  test('hasSessionMode is false after setSession without a mode', async () => {
    const { kv } = memoryKv();
    const store = new SettingsStore(kv, {});
    await store.setSession('ses_a', { keepalive: false });
    expect(await store.hasSessionMode('ses_a')).toBe(false);
  });

  test('hasSessionMode is false after resetSession', async () => {
    const { kv } = memoryKv();
    const store = new SettingsStore(kv, {});
    await store.setSession('ses_a', { mode: '1h' });
    await store.resetSession('ses_a');
    expect(await store.hasSessionMode('ses_a')).toBe(false);
  });

  test('hasSessionMode is false when storage throws', async () => {
    const { kv } = memoryKv();
    const store = new SettingsStore(
      {
        ...kv,
        get: async () => {
          throw new Error('storage down');
        },
      },
      {}
    );
    expect(await store.hasSessionMode('ses_a')).toBe(false);
  });

  test('global() layers options over built-in defaults', async () => {
    const { kv } = memoryKv();
    const store = new SettingsStore(kv, { mode: '1h', maxPings: 2 });
    await store.load();
    expect(store.global()).toEqual({ ...BUILTIN_DEFAULTS, mode: '1h', maxPings: 2 });
  });

  test('stored global overrides options', async () => {
    const { kv, data } = memoryKv();
    data.set('global', { mode: 'hybrid' });
    const store = new SettingsStore(kv, { mode: '1h' });
    await store.load();
    expect(store.global().mode).toBe('hybrid');
  });

  test('the legacy mode key seeds global mode', async () => {
    const { kv, data } = memoryKv();
    data.set('mode', 'hybrid');
    const store = new SettingsStore(kv, { mode: '1h' });
    await store.load();
    expect(store.global().mode).toBe('hybrid');
  });

  test('the legacy mode key is ignored when global already has a mode', async () => {
    const { kv, data } = memoryKv();
    data.set('mode', 'hybrid');
    data.set('global', { mode: '1h' });
    const store = new SettingsStore(kv, {});
    await store.load();
    expect(store.global().mode).toBe('1h');
  });

  test('an invalid legacy mode is ignored', async () => {
    const { kv, data } = memoryKv();
    data.set('mode', 'banana');
    const store = new SettingsStore(kv, {});
    await store.load();
    expect(store.global().mode).toBe('5m');
  });

  test('a session patch overrides only its own fields', async () => {
    const { kv } = memoryKv();
    const store = new SettingsStore(kv, { mode: 'hybrid', maxPings: 9 });
    await store.load();
    await store.setSession('ses_a', { mode: '1h' });
    expect(await store.effective('ses_a')).toEqual({
      ...BUILTIN_DEFAULTS,
      mode: '1h',
      maxPings: 9,
    });
    expect((await store.effective('ses_b')).mode).toBe('hybrid');
  });

  test('setSession merges into the existing patch and persists it', async () => {
    const { kv, data } = memoryKv();
    const store = new SettingsStore(kv, {});
    await store.load();
    await store.setSession('ses_a', { mode: '1h' });
    await store.setSession('ses_a', { keepalive: false });
    expect(data.get('session/ses_a')).toEqual({ mode: '1h', keepalive: false });
    expect(await store.sessionPatch('ses_a')).toEqual({ mode: '1h', keepalive: false });
  });

  test('sessionPatch reads storage once and then serves from memory', async () => {
    const { kv, data } = memoryKv();
    data.set('session/ses_a', { mode: '1h', maxPings: 500 });
    let reads = 0;
    const counting: KV = {
      ...kv,
      get: async (key) => {
        reads++;
        return kv.get(key);
      },
    };
    const store = new SettingsStore(counting, {});
    await store.load();
    const before = reads;
    expect(await store.sessionPatch('ses_a')).toEqual({ mode: '1h' });
    await store.sessionPatch('ses_a');
    expect(reads - before).toBe(1);
  });

  test('resetSession falls back to global and removes the key', async () => {
    const { kv, data } = memoryKv();
    const store = new SettingsStore(kv, {});
    await store.load();
    await store.setGlobal({ mode: 'hybrid' });
    await store.setSession('ses_a', { mode: '1h' });
    await store.resetSession('ses_a');
    expect(data.has('session/ses_a')).toBe(false);
    expect((await store.effective('ses_a')).mode).toBe('hybrid');
    expect(await store.sessionPatch('ses_a')).toEqual({});
  });

  test('setGlobal persists under the global key and merges', async () => {
    const { kv, data } = memoryKv();
    const store = new SettingsStore(kv, {});
    await store.load();
    await store.setGlobal({ mode: '1h' });
    await store.setGlobal({ maxPings: 3 });
    expect(data.get('global')).toEqual({ mode: '1h', maxPings: 3 });
    expect(store.global()).toEqual({ ...BUILTIN_DEFAULTS, mode: '1h', maxPings: 3 });
  });

  test('setGlobal merges into the stored record another instance wrote', async () => {
    const { kv, data } = memoryKv();
    const stale = new SettingsStore(kv, {});
    await stale.load();
    const other = new SettingsStore(kv, {});
    await other.load();
    await other.setGlobal({ websocket: false });
    await stale.setGlobal({ mode: '1h' });
    expect(data.get('global')).toEqual({ websocket: false, mode: '1h' });
    expect(stale.global()).toEqual({ ...BUILTIN_DEFAULTS, mode: '1h', websocket: false });
  });

  test('overlapping setGlobal calls on one store keep every field', async () => {
    const { kv, data } = memoryKv();
    const slow: KV = {
      ...kv,
      get: async (key) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return kv.get(key);
      },
      set: async (key, value) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        await kv.set(key, value);
      },
    };
    data.set('global', { mode: '5m' });
    const store = new SettingsStore(slow, {});
    await store.load();
    await Promise.all([store.setGlobal({ mode: '1h' }), store.setGlobal({ websocket: false })]);
    expect(data.get('global')).toEqual({ mode: '1h', websocket: false });
    expect(store.global()).toEqual({ ...BUILTIN_DEFAULTS, mode: '1h', websocket: false });
  });

  test('a failed setGlobal does not block the next one', async () => {
    const { kv, data } = memoryKv();
    let fail = true;
    const flaky: KV = {
      ...kv,
      set: async (key, value) => {
        if (fail) throw new Error('storage down');
        await kv.set(key, value);
      },
    };
    const store = new SettingsStore(flaky, {});
    await store.load();
    await expect(store.setGlobal({ mode: '1h' })).rejects.toThrow('storage down');
    fail = false;
    await store.setGlobal({ maxPings: 2 });
    expect(data.get('global')).toEqual({ maxPings: 2 });
  });

  test('setGlobal keeps a legacy stored mode another instance wrote', async () => {
    const { kv, data } = memoryKv();
    const store = new SettingsStore(kv, {});
    await store.load();
    data.set('mode', 'hybrid');
    await store.setGlobal({ maxPings: 2 });
    expect(data.get('global')).toEqual({ mode: 'hybrid', maxPings: 2 });
  });

  describe('websocket is global only', () => {
    test('setSession drops it before storing', async () => {
      const { kv, data } = memoryKv();
      const store = new SettingsStore(kv, {});
      await store.load();
      await store.setSession('ses_a', { websocket: false, mode: '1h' });
      expect(data.get('session/ses_a')).toEqual({ mode: '1h' });
      expect(await store.sessionPatch('ses_a')).toEqual({ mode: '1h' });
    });

    test('a stored session record carrying it loads without it', async () => {
      const { kv, data } = memoryKv();
      data.set('session/ses_a', { websocket: false });
      const store = new SettingsStore(kv, {});
      await store.load();
      expect(await store.sessionPatch('ses_a')).toEqual({});
      expect((await store.effective('ses_a')).websocket).toBe(true);
    });

    test('effective follows the global layer', async () => {
      const { kv } = memoryKv();
      const store = new SettingsStore(kv, {});
      await store.load();
      await store.setGlobal({ websocket: false });
      await store.setSession('ses_a', { websocket: true });
      expect((await store.effective('ses_a')).websocket).toBe(false);
    });
  });
});

const notFound = (extra: Record<string, unknown> = {}) =>
  Object.assign(new Error('Session not found'), extra);

function pagedStorage(pages: string[][]) {
  const removed: string[] = [];
  const calls: { prefix: string; after?: string }[] = [];
  const storage: ScannableKV = {
    scan: async (input) => {
      calls.push(input);
      const index = input.after === undefined ? 0 : Number(input.after);
      const next = index + 1 < pages.length ? String(index + 1) : undefined;
      return {
        entries: pages[index].map((key) => ({ key })),
        ...(next === undefined ? {} : { next }),
      };
    },
    remove: async (key) => {
      removed.push(key);
    },
  };
  return { storage, removed, calls };
}

describe('sweepDeletedSessions', () => {
  test('removes sessions whose lookup throws a _tag SessionNotFound error', async () => {
    const { kv, data } = memoryKv();
    data.set('session/ses_gone', { mode: '1h' });
    data.set('session/ses_live', { mode: '1h' });
    await sweepDeletedSessions(kv, async (id) => {
      if (id === 'ses_gone') throw notFound({ _tag: 'SessionNotFoundError' });
      return { id };
    });
    expect(data.has('session/ses_gone')).toBe(false);
    expect(data.has('session/ses_live')).toBe(true);
  });

  test('removes sessions whose lookup throws a SessionNotFound error by name', async () => {
    const { kv, data } = memoryKv();
    data.set('session/ses_gone', { mode: '1h' });
    await sweepDeletedSessions(kv, async () => {
      throw notFound({ name: 'SessionNotFoundError' });
    });
    expect(data.has('session/ses_gone')).toBe(false);
  });

  test('passes the session id without the key prefix to the lookup', async () => {
    const { kv, data } = memoryKv();
    data.set('session/ses_a', {});
    data.set('session/ses_b', {});
    const looked: string[] = [];
    await sweepDeletedSessions(kv, async (id) => {
      looked.push(id);
    });
    expect(looked.toSorted()).toEqual(['ses_a', 'ses_b']);
  });

  test('keeps stored settings when the lookup fails for another reason', async () => {
    const { kv, data } = memoryKv();
    data.set('session/ses_a', { mode: '1h' });
    await sweepDeletedSessions(kv, async () => {
      throw new Error('network down');
    });
    expect(data.has('session/ses_a')).toBe(true);
  });

  test('keeps stored settings when the error is not an object', async () => {
    const { kv, data } = memoryKv();
    data.set('session/ses_a', { mode: '1h' });
    await sweepDeletedSessions(kv, async () => {
      // oxlint-disable-next-line eslint/no-throw-literal, typescript/only-throw-error -- the case under test is a thrown non-object value
      throw 'SessionNotFound';
    });
    expect(data.has('session/ses_a')).toBe(true);
  });

  test('keeps stored settings when the lookup succeeds', async () => {
    const { kv, data } = memoryKv();
    data.set('session/ses_a', { mode: '1h' });
    await sweepDeletedSessions(kv, async (id) => ({ id }));
    expect(data.has('session/ses_a')).toBe(true);
  });

  test('ignores keys outside the session prefix', async () => {
    const { kv, data } = memoryKv();
    data.set('global', { mode: '5m' });
    data.set('mode', '1h');
    data.set('session/ses_gone', {});
    const looked: string[] = [];
    await sweepDeletedSessions(kv, async (id) => {
      looked.push(id);
      throw notFound({ _tag: 'SessionNotFoundError' });
    });
    expect(looked).toEqual(['ses_gone']);
    expect(data.has('global')).toBe(true);
    expect(data.has('mode')).toBe(true);
  });

  test('scans with the session prefix', async () => {
    const { storage, calls } = pagedStorage([[]]);
    await sweepDeletedSessions(storage, async () => ({}));
    expect(calls).toEqual([{ prefix: 'session/' }]);
  });

  test('sweeps the keys under a given prefix', async () => {
    const { kv, data } = memoryKv();
    data.set('ledger/ses_gone', {});
    data.set('ledger/ses_live', {});
    data.set('session/ses_gone', {});
    await sweepDeletedSessions(
      kv,
      async (id) => {
        if (id === 'ses_gone') throw notFound({ _tag: 'SessionNotFoundError' });
        return { id };
      },
      [LEDGER_KEY_PREFIX]
    );
    expect(data.has('ledger/ses_gone')).toBe(false);
    expect(data.has('ledger/ses_live')).toBe(true);
    expect(data.has('session/ses_gone')).toBe(true);
  });

  test('one pass over several prefixes looks each session up once', async () => {
    const { kv, data } = memoryKv();
    data.set('session/ses_gone', {});
    data.set('ledger/ses_gone', {});
    data.set('session/ses_live', {});
    data.set('ledger/ses_live', {});
    data.set('ledger/ses_ledger_only', {});
    const looked: string[] = [];
    await sweepDeletedSessions(
      kv,
      async (id) => {
        looked.push(id);
        if (id !== 'ses_live') throw notFound({ _tag: 'SessionNotFoundError' });
        return { id };
      },
      [SESSION_KEY_PREFIX, LEDGER_KEY_PREFIX]
    );
    expect(looked.toSorted()).toEqual(['ses_gone', 'ses_ledger_only', 'ses_live']);
    expect([...data.keys()].toSorted()).toEqual(['ledger/ses_live', 'session/ses_live']);
  });

  test('follows pagination until there is no next cursor', async () => {
    const { storage, removed, calls } = pagedStorage([
      ['session/ses_1', 'session/ses_2'],
      ['session/ses_3'],
      ['session/ses_4'],
    ]);
    await sweepDeletedSessions(storage, async () => {
      throw notFound({ _tag: 'SessionNotFoundError' });
    });
    expect(removed).toEqual(['session/ses_1', 'session/ses_2', 'session/ses_3', 'session/ses_4']);
    expect(calls).toEqual([
      { prefix: 'session/' },
      { prefix: 'session/', after: '1' },
      { prefix: 'session/', after: '2' },
    ]);
  });

  test('rejects when the scan rejects', async () => {
    const storage: ScannableKV = {
      scan: async () => {
        throw new Error('scan unsupported');
      },
      remove: async () => {},
    };
    await expect(sweepDeletedSessions(storage, async () => ({}))).rejects.toThrow(
      'scan unsupported'
    );
  });
});
