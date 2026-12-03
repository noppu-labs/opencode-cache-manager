import { SENTINEL_HEADER } from '../constants/anthropic.ts';
import type { ModelRef } from '../models/cache.ts';
import type { RequestKind } from '../models/keepalive.ts';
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
 * `experimental.ws.handshake`: removes the `x-cache-ttl` sentinel before the socket opens. The mode is not applied on
 * socket turns; the HTTP hooks never see them.
 */
function createWsHandshakeHook() {
  // oxlint-disable-next-line typescript/require-await -- the host awaits a promise; the work is synchronous
  return async (evt: WsHandshakeEvent): Promise<void> => {
    try {
      let stripped = false;
      for (const key of Object.keys(evt.headers)) {
        if (key.toLowerCase() !== SENTINEL_HEADER) continue;
        // oxlint-disable-next-line typescript/no-dynamic-delete -- header names are only known at runtime
        delete evt.headers[key];
        stripped = true;
      }
      dbg('ws.handshake', {
        kind: evt.kind,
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
