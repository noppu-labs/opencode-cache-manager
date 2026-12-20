import {
  mergeSettings,
  sanitizePatch,
  withoutGlobalOnly,
  type Settings,
  type SettingsPatch,
} from '../config/settings.ts';
import { type CacheTtlMode, isCacheTtlMode } from '../models/cache.ts';
import type { KV, ScannableKV } from '../models/storage.ts';
import { isNonEmptyString } from '../utils/is-non-empty-string.ts';

const GLOBAL_KEY = 'global';
const LEGACY_MODE_KEY = 'mode';
const SESSION_KEY_PREFIX = 'session/';
const sessionKey = (sessionID: string): string => `${SESSION_KEY_PREFIX}${sessionID}`;

/**
 * Layered settings: built-in defaults < plugin options < stored global < stored per-session.
 * The session layer never holds the global-only fields.
 */
class SettingsStore {
  private storedGlobal: SettingsPatch = {};
  private readonly sessions = new Map<string, SettingsPatch>();
  /** The last `setGlobal`, settled; the next one waits for it, so overlapping calls cannot lose a field. */
  private globalWrite: Promise<unknown> = Promise.resolve();

  public constructor(
    private readonly kv: KV,
    private readonly optionsPatch: SettingsPatch
  ) {}

  public async load(): Promise<void> {
    this.storedGlobal = sanitizePatch(await this.kv.get(GLOBAL_KEY));
    if (this.storedGlobal.mode === undefined) {
      const legacy = await this.kv.get(LEGACY_MODE_KEY);
      if (isCacheTtlMode(legacy)) this.storedGlobal = { ...this.storedGlobal, mode: legacy };
    }
  }

  public global(): Settings {
    return mergeSettings(this.optionsPatch, this.storedGlobal);
  }

  public async sessionPatch(sessionID: string): Promise<SettingsPatch> {
    let patch = this.sessions.get(sessionID);
    if (patch === undefined) {
      patch = withoutGlobalOnly(sanitizePatch(await this.kv.get(sessionKey(sessionID))));
      this.sessions.set(sessionID, patch);
    }
    return patch;
  }

  public async effective(sessionID: string): Promise<Settings> {
    return mergeSettings(this.optionsPatch, this.storedGlobal, await this.sessionPatch(sessionID));
  }

  /** The session's effective mode, or the global one when its stored record cannot be read. */
  public async modeFor(sessionID: string): Promise<CacheTtlMode> {
    try {
      const { mode } = await this.effective(sessionID);
      return mode;
    } catch {
      return this.global().mode;
    }
  }

  /** Whether the session chose its own mode; false when its stored record cannot be read. */
  public async hasSessionMode(sessionID: string): Promise<boolean> {
    try {
      const { mode } = await this.sessionPatch(sessionID);
      return mode !== undefined;
    } catch {
      return false;
    }
  }

  /** Merges into the stored record, re-read first: another plugin instance may have written it. */
  public async setGlobal(patch: SettingsPatch): Promise<void> {
    const write = this.globalWrite.then(async () => {
      await this.load();
      this.storedGlobal = { ...this.storedGlobal, ...patch };
      await this.kv.set(GLOBAL_KEY, this.storedGlobal);
    });
    this.globalWrite = write.catch(() => {});
    return write;
  }

  public async setSession(sessionID: string, patch: SettingsPatch): Promise<void> {
    const merged = { ...(await this.sessionPatch(sessionID)), ...withoutGlobalOnly(patch) };
    this.sessions.set(sessionID, merged);
    await this.kv.set(sessionKey(sessionID), merged);
  }

  public async resetSession(sessionID: string): Promise<void> {
    this.sessions.set(sessionID, {});
    await this.kv.remove(sessionKey(sessionID));
  }
}

function isSessionNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { _tag, name } = error as { _tag?: unknown; name?: unknown };
  return [_tag, name].some((tag) => typeof tag === 'string' && /SessionNotFound/u.test(tag));
}

/** Every key stored under `prefix`, across scan pages. */
async function scanKeys(storage: ScannableKV, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let after: string | undefined;
  do {
    const page = await storage.scan({
      prefix,
      ...(isNonEmptyString(after) ? { after } : {}),
    });
    keys.push(...page.entries.map((entry) => entry.key));
    after = page.next;
  } while (isNonEmptyString(after));
  return keys;
}

/**
 * Drops stored entries under each of `prefixes` for sessions that were deleted while the
 * plugin was not running, looking each session up once however many prefixes it has keys under.
 */
async function sweepDeletedSessions(
  storage: ScannableKV,
  getSession: (sessionID: string) => Promise<unknown>,
  prefixes: readonly string[] = [SESSION_KEY_PREFIX]
): Promise<void> {
  const keysBySession = new Map<string, string[]>();
  for (const prefix of prefixes) {
    for (const key of await scanKeys(storage, prefix)) {
      const sessionID = key.startsWith(prefix) ? key.slice(prefix.length) : key;
      keysBySession.set(sessionID, [...(keysBySession.get(sessionID) ?? []), key]);
    }
  }
  for (const [sessionID, keys] of keysBySession) {
    try {
      await getSession(sessionID);
    } catch (error) {
      if (!isSessionNotFound(error)) continue;
      for (const key of keys) await storage.remove(key);
    }
  }
}

export { SESSION_KEY_PREFIX, SettingsStore, sweepDeletedSessions };
