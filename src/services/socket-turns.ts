import { TTL_MS } from '../constants/keepalive.ts';
import type { CacheTtlMode } from '../models/cache.ts';
import { keepLatestBreakpoint } from './ping-alignment.ts';

/**
 * The full input of a socket chain as the plugin sent it, with a hole (`undefined`) for each of the
 * server's output items, and the response that ends it.
 */
interface ChainRecord {
  items: unknown[];
  responseID: string | undefined;
}

/** A sent turn awaiting its response. */
interface InFlightTurn {
  /** The chain's full input with this turn's items appended; undefined when the turn does not extend the record. */
  items: unknown[] | undefined;
  outputs: number;
  rewrote: boolean;
  sentAt: number;
}

/** A turn with no terminal event (aborted, socket dropped) is forgotten once in flight this long. */
const STALE_TURN_MS = TTL_MS['1h'];

/** Whether breakpoint injection on socket frames is off. Once set it stays set. */
interface BackOff {
  active: boolean;
}

const createBackOff = (): BackOff => ({ active: false });

/** The process's flag: every plugin instance shares it, and a plugin reload keeps it. */
const PROCESS_BACK_OFF = createBackOff();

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

  /** Whether breakpoint injection on socket frames is off. */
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

  /** Records a sent frame; returns the full input for `primaryMessages` (latest breakpoint only), or undefined when not extended. */
  public sent(
    sessionID: string,
    body: Record<string, unknown>,
    rewrote: boolean
  ): unknown[] | undefined {
    const items = this.chainInput(sessionID, body);
    this.inFlight.set(sessionID, { items, outputs: 0, rewrote, sentAt: this.now() });
    return items && keepLatestBreakpoint(items);
  }

  /** Counts one of the server's output items of the turn in flight. */
  public itemDone(sessionID: string): void {
    const turn = this.inFlight.get(sessionID);
    if (turn) turn.outputs += 1;
  }

  /** Ends the turn in flight; a turn that extends the record appends a hole per output item. */
  public completed(sessionID: string, responseID: string | undefined): void {
    const turn = this.inFlight.get(sessionID);
    this.inFlight.delete(sessionID);
    if (turn?.items === undefined) return;
    const holes = Array.from({ length: turn.outputs }, (): unknown => undefined);
    this.records.set(sessionID, { items: [...turn.items, ...holes], responseID });
  }

  /** Ends the turn in flight without extending the record; returns whether that turn carried a plugin rewrite. */
  public failed(sessionID: string): boolean {
    const rewrote = this.rewrote(sessionID);
    this.inFlight.delete(sessionID);
    return rewrote;
  }

  /** Whether the in-flight turn of the session carried a plugin rewrite. */
  public rewrote(sessionID: string): boolean {
    return this.inFlight.get(sessionID)?.rewrote ?? false;
  }

  /** Turns breakpoint injection on socket frames off, for every instance sharing the flag. */
  public backOff(): void {
    this.backOffFlag.active = true;
  }

  /**
   * Forgets the session's alignment record, as `primaryMessages` is released. The turn in flight and a pending
   * handshake mode stay: a release can come from the snapshot of the very turn being sent. Turns in flight for
   * longer than `STALE_TURN_MS`, in any session, are forgotten.
   */
  public drop(sessionID: string): void {
    this.records.delete(sessionID);
    const now = this.now();
    for (const [id, turn] of this.inFlight) {
      if (now - turn.sentAt > STALE_TURN_MS) this.inFlight.delete(id);
    }
  }

  /** Forgets every session; the back-off stays. */
  public clear(): void {
    this.modes.clear();
    this.records.clear();
    this.inFlight.clear();
  }

  /**
   * A copy of the chain's full input once this frame is sent: a full frame's own input, or a continuation
   * of the recorded response appended to the record. Undefined for a continuation of any other response.
   */
  private chainInput(sessionID: string, body: Record<string, unknown>): unknown[] | undefined {
    const { input, previous_response_id: previous } = body;
    if (!Array.isArray(input)) return undefined;
    const delta: unknown[] = structuredClone(input);
    if (typeof previous !== 'string') return delta;
    const record = this.records.get(sessionID);
    if (record?.responseID !== previous) return undefined;
    return [...record.items, ...delta];
  }
}

export type { BackOff, SocketTurnsDeps };
export { createBackOff, PROCESS_BACK_OFF, SocketTurns };
