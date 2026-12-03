import type { ModelRef } from './cache.ts';
import type { RequestKind } from './keepalive.ts';

/*
 * Local shapes rather than the host's `SessionWebSocket*` types: those brand `sessionID` and the model
 * IDs, which `ModelRef` and the tests do not. Registering the hooks in `server.ts` checks that the host's
 * events are assignable to these.
 */

/** The fields of OpenCode's `experimental.ws.handshake` hook event this plugin reads or writes. */
interface WsHandshakeEvent {
  readonly sessionID: string;
  readonly model: ModelRef;
  readonly kind: RequestKind;
  url: string;
  headers: Record<string, string>;
}

/** The fields of OpenCode's `experimental.ws.send` hook event this plugin reads or writes. */
interface WsSendEvent {
  readonly sessionID: string;
  readonly model: ModelRef;
  readonly kind: RequestKind;
  frame: string;
}

/** The fields of OpenCode's `experimental.ws.receive` hook event this plugin reads; it never writes `frame`. */
type WsReceiveEvent = Readonly<WsSendEvent>;

export type { WsHandshakeEvent, WsReceiveEvent, WsSendEvent };
