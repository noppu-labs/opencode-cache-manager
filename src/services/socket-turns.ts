import { STALE_TURN_MS } from '../constants/keepalive.ts';
import { COMPACTION_TRIGGER_ITEM } from '../constants/openai.ts';
import type { CacheTtlMode } from '../models/cache.ts';
import type { RequestKind } from '../models/keepalive.ts';
import { isRecord } from '../utils/is-record.ts';
import { keepLatestBreakpoint } from './ping-alignment.ts';

/**
 * The full input of a socket chain as the plugin sent it, with a hole (`undefined`) for each of the
 * server's output items, and the response that ends it.
 */
interface ChainRecord {
  items: unknown[];
  responseID: string | undefined;
}

interface InFlightTurn {
  /** The chain's full input with this turn's items appended; undefined when the turn does not extend the record. */
  items: unknown[] | undefined;
  outputs: number;
  rewrote: boolean;
  sentAt: number;
}

/** Whether breakpoint injection on socket frames is off. Once set it stays set. */
interface BackOff {
  active: boolean;
}

const createBackOff = (): BackOff => ({ active: false });

/** The process's flag: every plugin instance shares it, and a plugin reload keeps it. */
const PROCESS_BACK_OFF = createBackOff();

/** Whether a socket turn of `kind` is tracked: the session's own turns, not title or generate calls. */
const tracksTurn = (kind: RequestKind): boolean => kind === 'primary' || kind === 'compaction';

/** A turn that asks for a compaction: the host keeps no continuation point after it. */
const triggersCompaction = (input: readonly unknown[]): boolean =>
  input.some((item) => isRecord(item) && item.type === COMPACTION_TRIGGER_ITEM);

interface SocketTurnsDeps {
  /** Defaults to a flag of this instance's own. */
  backOff?: BackOff;
  now?: () => number;
}

/**
 * Per-session, in-memory state of `openai` WebSocket turns: the handshake's mode for the next frame,
 * the turn in flight, and the alignment record that keeps `primaryMessages` current for HTTP pings.
 */
class SocketTurns {
  private readonly modes = new Map<string, CacheTtlMode | undefined>();
  private readonly records = new Map<string, ChainRecord>();
  private readonly inFlight = new Map<string, InFlightTurn>();
  private readonly backOffFlag: BackOff;
  private readonly now: () => number;

  public constructor({ backOff = createBackOff(), now = Date.now }: SocketTurnsDeps = {}) {
    this.backOffFlag = backOff;
    this.now = now;
  }

  public get backedOff(): boolean {
    return this.backOffFlag.active;
  }

  public handshake(sessionID: string, mode: CacheTtlMode | undefined): void {
    this.modes.set(sessionID, mode);
  }

  /** The mode of the session's last handshake, cleared as it is read. */
  public takeHandshakeMode(sessionID: string): CacheTtlMode | undefined {
    const mode = this.modes.get(sessionID);
    this.modes.delete(sessionID);
    return mode;
  }

  /**
   * Records a sent frame; returns the full input for `primaryMessages` (latest breakpoint only), or undefined
   * when not extended. With `keep` off the session holds no record, only the turn's in-flight flags.
   */
  public sent(
    sessionID: string,
    body: Record<string, unknown>,
    rewrote: boolean,
    keep = true
  ): unknown[] | undefined {
    this.sweepStale();
    if (!keep) this.records.delete(sessionID);
    const items = keep ? this.chainInput(sessionID, body) : undefined;
    this.inFlight.set(sessionID, { items, outputs: 0, rewrote, sentAt: this.now() });
    return items && keepLatestBreakpoint(items);
  }

  public itemDone(sessionID: string): void {
    const turn = this.inFlight.get(sessionID);
    if (turn) turn.outputs += 1;
  }

  /**
   * Ends the turn in flight; a turn that extends the record appends a hole per output item: `outputCount`
   * when the response lists its output, else the items counted as they were done.
   */
  public completed(sessionID: string, responseID: string | undefined, outputCount?: number): void {
    const turn = this.inFlight.get(sessionID);
    this.inFlight.delete(sessionID);
    if (turn?.items === undefined) return;
    const holes = Array.from({ length: outputCount ?? turn.outputs }, (): unknown => undefined);
    this.records.set(sessionID, { items: [...turn.items, ...holes], responseID });
  }

  /** Ends the turn in flight without extending the record; returns whether that turn carried a plugin rewrite. */
  public failed(sessionID: string): boolean {
    const rewrote = this.rewrote(sessionID);
    this.inFlight.delete(sessionID);
    return rewrote;
  }

  public rewrote(sessionID: string): boolean {
    return this.inFlight.get(sessionID)?.rewrote ?? false;
  }

  /** Turns breakpoint injection on socket frames off, for every instance sharing the flag. */
  public backOff(): void {
    this.backOffFlag.active = true;
  }

  /**
   * Forgets the session's alignment record, as `primaryMessages` is released. The turn in flight and a pending
   * handshake mode stay: a release can come from the snapshot of the very turn being sent.
   */
  public drop(sessionID: string): void {
    this.records.delete(sessionID);
    this.sweepStale();
  }

  /** Forgets every session; the back-off stays. */
  public clear(): void {
    this.modes.clear();
    this.records.clear();
    this.inFlight.clear();
  }

  /**
   * A copy of the chain's full input once this frame is sent: a full frame's own input, or a continuation
   * of the recorded response appended to the record. Undefined for a continuation of any other response,
   * and for a turn that asks for a compaction.
   */
  private chainInput(sessionID: string, body: Record<string, unknown>): unknown[] | undefined {
    const { input, previous_response_id: previous } = body;
    if (!Array.isArray(input) || triggersCompaction(input)) return undefined;
    const delta: unknown[] = structuredClone(input);
    if (typeof previous !== 'string') return delta;
    const record = this.records.get(sessionID);
    if (record?.responseID !== previous) return undefined;
    return [...record.items, ...delta];
  }

  /** Forgets turns in flight, in any session, for longer than `STALE_TURN_MS`. */
  private sweepStale(): void {
    const now = this.now();
    for (const [id, turn] of this.inFlight) {
      if (now - turn.sentAt > STALE_TURN_MS) this.inFlight.delete(id);
    }
  }
}

export type { BackOff, SocketTurnsDeps };
export { createBackOff, PROCESS_BACK_OFF, SocketTurns, tracksTurn };
