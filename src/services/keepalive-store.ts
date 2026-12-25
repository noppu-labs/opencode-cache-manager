import { TTL_MS } from '../constants/keepalive.ts';
import { isTtl, KEEP_WARM_REASONS, WIRES } from '../models/cache.ts';
import { TTL_SOURCES, type KeepaliveRecord } from '../models/keepalive.ts';
import type { KV } from '../models/storage.ts';
import { isNonEmptyString } from '../utils/is-non-empty-string.ts';
import { isRecord } from '../utils/is-record.ts';

const KEEPALIVE_KEY_PREFIX = 'keepalive/';
const RECORD_VERSION = 1;

/** Plugin storage, with the values a scan returns alongside its keys. */
interface KeepaliveKV extends KV {
  scan: (input: {
    prefix: string;
    after?: string;
  }) => Promise<{ entries: readonly { key: string; value: unknown }[]; next?: string }>;
}

/** Who is storing and restoring records: the instance's directory and its OpenCode server process. */
interface KeepaliveOwner {
  directory: string;
  pid: number;
  isAlive: (pid: number) => boolean;
}

interface StoredRecord {
  directory: string;
  pid: number;
  record: KeepaliveRecord;
}

interface RestorableSession {
  sessionID: string;
  record: KeepaliveRecord;
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isCountOrNull = (value: unknown): boolean => value === null || isCount(value);
const isBoolean = (value: unknown): boolean => typeof value === 'boolean';

const isOneOf = (values: readonly string[], value: unknown): boolean =>
  values.some((known) => known === value);

const FIELD_CHECKS: Record<keyof KeepaliveRecord, (value: unknown) => boolean> = {
  contextTokens: isCountOrNull,
  firstPrimaryContext: isCountOrNull,
  keptWarm: (value) =>
    value === undefined ||
    (isRecord(value) && isOneOf(KEEP_WARM_REASONS, value.by) && isOneOf(WIRES, value.wire)),
  lastCache: (value) =>
    value === null || (isRecord(value) && isCount(value.read) && isCount(value.total)),
  lastPing: (value) => value === null || value === 'hit' || value === 'miss' || value === 'failed',
  lastRequestAt: isCount,
  model: (value) =>
    value === null ||
    (isRecord(value) && typeof value.id === 'string' && typeof value.providerID === 'string'),
  originalExpiry: isCountOrNull,
  pingsUsed: isCount,
  prefix1hTokens: isCountOrNull,
  requestedTtl: isTtl,
  split: isBoolean,
  stretchCharged: isBoolean,
  stretchHits: isCount,
  ttl: isTtl,
  ttlSource: (value) => value === null || isOneOf(TTL_SOURCES, value),
};
const isRecordField = (key: string): key is keyof KeepaliveRecord => key in FIELD_CHECKS;
const RECORD_FIELDS = Object.keys(FIELD_CHECKS).filter((key) => isRecordField(key));

function parseStored(stored: unknown): StoredRecord | undefined {
  if (!isRecord(stored) || stored.version !== RECORD_VERSION) return undefined;
  if (typeof stored.directory !== 'string' || !isCount(stored.pid)) return undefined;
  if (!RECORD_FIELDS.every((field) => FIELD_CHECKS[field](stored[field]))) return undefined;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- FIELD_CHECKS above validated every field of the record
  const record = Object.fromEntries(
    RECORD_FIELDS.filter((field) => stored[field] !== undefined).map((field) => [
      field,
      stored[field],
    ])
  ) as unknown as KeepaliveRecord;
  return { directory: stored.directory, pid: stored.pid, record };
}

const isExpired = ({ lastRequestAt, ttl }: KeepaliveRecord, now: number): boolean =>
  lastRequestAt + TTL_MS[ttl] <= now;

/**
 * Per-session keepalive records in plugin storage, so a schedule outlives a plugin reload.
 *
 * Every OpenCode process on the machine shares this storage and each runs its own timers, so a
 * record has exactly one owner: resuming another's session would ping it a second time. A record
 * names the process and directory that wrote it. A reload keeps the process, so its record is
 * still its own; a restart leaves a dead process behind, whose records its directory's next
 * instance claims; a record of any other running process is left alone.
 */
class KeepaliveStore {
  private readonly queues = new Map<string, Promise<void>>();

  public constructor(
    private readonly kv: KeepaliveKV,
    private readonly owner: KeepaliveOwner
  ) {}

  public save(sessionID: string, record: KeepaliveRecord): void {
    void this.enqueue(sessionID, async () =>
      this.kv.set(`${KEEPALIVE_KEY_PREFIX}${sessionID}`, this.stored(record))
    ).catch(() => {});
  }

  public remove(sessionID: string): void {
    void this.enqueue(sessionID, async () =>
      this.kv.remove(`${KEEPALIVE_KEY_PREFIX}${sessionID}`)
    ).catch(() => {});
  }

  /**
   * This directory's records whose cache may still be alive, each as `resume` returns it; an adjusted one is stored
   * again. Drops malformed and expired ones, and its own for which `resume` gives null or an expired one. Leaves out a
   * session this store has already written or removed, whose live state is newer. Never rejects.
   */
  public async restorable(
    now: number,
    resume: (record: KeepaliveRecord) => KeepaliveRecord | null = (record) => record
  ): Promise<RestorableSession[]> {
    const restorable: RestorableSession[] = [];
    try {
      let after: string | undefined;
      do {
        const page = await this.kv.scan({
          prefix: KEEPALIVE_KEY_PREFIX,
          ...(isNonEmptyString(after) ? { after } : {}),
        });
        for (const { key, value } of page.entries) {
          const sessionID = key.slice(KEEPALIVE_KEY_PREFIX.length);
          const record = this.queues.has(sessionID)
            ? null
            : await this.claim({ key, sessionID, value }, now, resume);
          if (record) restorable.push({ record, sessionID });
        }
        after = page.next;
      } while (isNonEmptyString(after));
    } catch {
      // Whatever was read still restores; the rest waits for the session's next request.
    }
    return restorable;
  }

  /**
   * True when the record is this process's to resume: its own, or its directory's from a process that has gone. No other
   * unexpired record is passed to `resume` or rewritten, since another directory or process may be configured
   * differently.
   */
  private mayClaim({ directory, pid }: StoredRecord): boolean {
    return (
      directory === this.owner.directory && (pid === this.owner.pid || !this.owner.isAlive(pid))
    );
  }

  /** The record to resume from one stored entry, stored under this process if that changes it; null when there is none. */
  private async claim(
    { key, sessionID, value }: { key: string; sessionID: string; value: unknown },
    now: number,
    resume: (record: KeepaliveRecord) => KeepaliveRecord | null
  ): Promise<KeepaliveRecord | null> {
    const parsed = parseStored(value);
    if (!parsed || isExpired(parsed.record, now)) {
      await this.kv.remove(key);
      return null;
    }
    if (!this.mayClaim(parsed)) return null;
    const record = resume(parsed.record);
    if (record === null || isExpired(record, now)) {
      // A record that stays stored is only asked about again at the next start; the ones after it still restore.
      await this.kv.remove(key).catch(() => {});
      return null;
    }
    const isOwn = parsed.pid === this.owner.pid;
    if (isOwn && record === parsed.record) return record;
    try {
      await this.enqueue(sessionID, async () => this.kv.set(key, this.stored(record)));
    } catch (error) {
      // Resuming a gone process's record unclaimed could have another process ping the session too.
      if (!isOwn) throw error;
    }
    return record;
  }

  private stored(record: KeepaliveRecord): Record<string, unknown> {
    return {
      ...record,
      directory: this.owner.directory,
      pid: this.owner.pid,
      version: RECORD_VERSION,
    };
  }

  /**
   * Writes for one session run in order, so a slow save cannot land after the remove that followed it. Rejects when the
   * write fails, without holding up the next one.
   */
  private async enqueue(sessionID: string, write: () => Promise<void>): Promise<void> {
    const written = (this.queues.get(sessionID) ?? Promise.resolve()).then(write);
    this.queues.set(
      sessionID,
      written.catch(() => {})
    );
    return written;
  }
}

export type { KeepaliveKV, KeepaliveOwner, RestorableSession };
export { KEEPALIVE_KEY_PREFIX, KeepaliveStore };
