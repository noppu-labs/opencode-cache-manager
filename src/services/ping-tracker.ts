import type { PingSkip } from '../models/keepalive.ts';
import { dbg, dbgError } from '../utils/debug-log.ts';

/** Tracks keepalive pings in flight so the HTTP hooks can tell a ping from a real `generate` call. */
export class PingTracker {
  /** Pending `send()` calls per session. */
  private readonly inFlight = new Map<string, number>();
  /**
   * Resolves once the ping's response has been reported to the engine; the
   * engine counts a ping as failed if `send()` settles before that.
   */
  private readonly responses = new Map<string, Promise<void>>();
  /** Pings the request hook answered locally, kept until the response hook reads them or the ping settles. */
  private readonly skips = new Map<string, PingSkip>();

  public isPing(kind: string, sessionID: string): boolean {
    return kind === 'generate' && (this.inFlight.get(sessionID) ?? 0) > 0;
  }

  /** Runs `generate` as a ping and settles once its response has been reported. */
  public async send(sessionID: string, generate: () => Promise<unknown>): Promise<void> {
    this.inFlight.set(sessionID, (this.inFlight.get(sessionID) ?? 0) + 1);
    dbg('pingTracker.send.start', { sessionID });
    try {
      await generate();
      dbg('pingTracker.generate.settled', {
        hasReported: this.responses.get(sessionID) !== undefined,
        sessionID,
      });
      await this.responses.get(sessionID);
      dbg('pingTracker.reported.settled', { sessionID });
    } catch (error) {
      dbg('pingTracker.send.threw', { err: dbgError(error), sessionID });
      throw error;
    } finally {
      const left = (this.inFlight.get(sessionID) ?? 1) - 1;
      if (left > 0) {
        this.inFlight.set(sessionID, left);
      } else {
        this.inFlight.delete(sessionID);
        this.responses.delete(sessionID);
        this.skips.delete(sessionID);
      }
    }
  }

  /** Records the promise that settles once a ping's response has been reported. */
  public responded(sessionID: string, reported: Promise<void>): void {
    dbg('pingTracker.responded', { sessionID });
    this.responses.set(sessionID, reported);
  }

  /** Records a ping the request hook answered locally, so the response hook knows it even without the marker header. */
  public answered(sessionID: string, reason: PingSkip): void {
    if (this.inFlight.has(sessionID)) this.skips.set(sessionID, reason);
  }

  /** The skip recorded for the session's pending ping, removed as it is read. */
  public takeAnswered(sessionID: string): PingSkip | undefined {
    const reason = this.skips.get(sessionID);
    this.skips.delete(sessionID);
    return reason;
  }
}
