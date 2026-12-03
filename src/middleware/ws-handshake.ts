import type { PluginOptions } from '../config/settings.ts';
import { SENTINEL_HEADER } from '../constants/anthropic.ts';
import type { CacheTtlMode, ModelRef } from '../models/cache.ts';
import type { RequestKind } from '../models/keepalive.ts';
import { sentinelMode } from '../services/cache-ttl.ts';
import type { SocketTurns } from '../services/socket-turns.ts';
import { dbg } from '../utils/debug-log.ts';

/** The fields of OpenCode's `experimental.ws.handshake` hook event this plugin reads or writes. */
interface WsHandshakeEvent {
  readonly sessionID: string;
  readonly model: ModelRef;
  readonly kind: RequestKind;
  url: string;
  headers: Record<string, string>;
}

/**
 * `experimental.ws.handshake`: removes the `x-cache-ttl` sentinel before the socket opens and keeps the mode it names
 * for the session's next frame. The host runs it once per model call, before the send.
 */
function createWsHandshakeHook({ options, turns }: { options: PluginOptions; turns: SocketTurns }) {
  // oxlint-disable-next-line typescript/require-await -- the host awaits a promise; the work is synchronous
  return async (evt: WsHandshakeEvent): Promise<void> => {
    try {
      let stripped = false;
      let mode: CacheTtlMode | undefined;
      for (const key of Object.keys(evt.headers)) {
        if (key.toLowerCase() !== SENTINEL_HEADER) continue;
        mode ??= sentinelMode(evt.headers[key]);
        // oxlint-disable-next-line typescript/no-dynamic-delete -- header names are only known at runtime
        delete evt.headers[key];
        stripped = true;
      }
      // The send hook ignores every frame then, so nothing would take the mode.
      if (options.openaiCompatible) turns.handshake(evt.sessionID, mode);
      dbg('ws.handshake', {
        kind: evt.kind,
        mode: mode ?? null,
        model: evt.model.id,
        provider: evt.model.providerID,
        sessionID: evt.sessionID,
        stripped,
      });
    } catch {
      // Header handling must never fail the host's turn.
    }
  };
}

export type { WsHandshakeEvent };
export { createWsHandshakeHook };
