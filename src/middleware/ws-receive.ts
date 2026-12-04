import type { PluginOptions } from '../config/settings.ts';
import {
  RESPONSE_COMPLETED_EVENT,
  RESPONSE_INCOMPLETE_EVENT,
  SOCKET_ERROR_EVENT,
  SOCKET_FAILED_EVENT,
  SOCKET_ITEM_DONE_EVENT,
} from '../constants/openai.ts';
import type { ModelRef, ObservedResponse } from '../models/cache.ts';
import type { WsReceiveEvent } from '../models/socket.ts';
import type { KeepaliveEngine } from '../services/keepalive-engine.ts';
import type { ProfileStore } from '../services/profile-store.ts';
import { reportResponse } from '../services/response-report.ts';
import { isBreakpointRejection } from '../services/socket-frame.ts';
import { type SocketTurns, tracksTurn } from '../services/socket-turns.ts';
import { observeResponsesEvent } from '../services/usage-responses.ts';
import { dbg } from '../utils/debug-log.ts';
import { isRecord } from '../utils/is-record.ts';

interface WsReceiveHookDeps {
  engine: KeepaliveEngine;
  options: PluginOptions;
  profiles: Pick<ProfileStore, 'learnFromResponse'>;
  turns: SocketTurns;
}

const ERROR_EVENTS: ReadonlySet<unknown> = new Set([SOCKET_ERROR_EVENT, SOCKET_FAILED_EVENT]);

/** The quoted `type` values of the events this hook reads; a frame naming none of them is not parsed. */
const HANDLED_EVENT_MARKERS = [
  SOCKET_ITEM_DONE_EVENT,
  RESPONSE_COMPLETED_EVENT,
  RESPONSE_INCOMPLETE_EVENT,
  SOCKET_ERROR_EVENT,
  SOCKET_FAILED_EVENT,
].map((type) => JSON.stringify(type));

function parseEvent(frame: string): Record<string, unknown> | undefined {
  // Text deltas make up most frames; skipping their parse keeps the hook cheap.
  if (!HANDLED_EVENT_MARKERS.some((marker) => frame.includes(marker))) return undefined;
  try {
    const event: unknown = JSON.parse(frame);
    return isRecord(event) ? event : undefined;
  } catch {
    return undefined;
  }
}

function responseID(event: Record<string, unknown>): string | undefined {
  const { response } = event;
  return isRecord(response) && typeof response.id === 'string' ? response.id : undefined;
}

/** How many output items the response lists; undefined when it lists none, as the host then replays the done items. */
function outputCount(event: Record<string, unknown>): number | undefined {
  const { response } = event;
  if (!isRecord(response) || !Array.isArray(response.output)) return undefined;
  return response.output.length > 0 ? response.output.length : undefined;
}

/**
 * `experimental.ws.receive`: the socket counterpart of `http.response`. Counts a turn's output items, reports a
 * completed or failed response to the engine and learns the profile from the model a response names. A rejection of
 * the breakpoints on a turn the plugin rewrote turns socket rewrites off for the rest of the process.
 */
function createWsReceiveHook({ engine, options, profiles, turns }: WsReceiveHookDeps) {
  /** Learning settles before the engine hears of the response, as on HTTP. */
  const completed = (evt: WsReceiveEvent, ref: ModelRef, observed: ObservedResponse): void => {
    const { kind, sessionID } = evt;
    void profiles
      .learnFromResponse(ref, observed.identity)
      .catch(() => {})
      .then(async () =>
        reportResponse(
          engine,
          sessionID,
          {
            isPing: false,
            kind,
            model: ref,
            ok: true,
            stopReason: observed.stopReason,
            unmanaged: false,
            usage: observed.usage,
          },
          observed.identity
        )
      )
      .catch(() => {});
  };

  const failed = (evt: WsReceiveEvent, ref: ModelRef, event: Record<string, unknown>): boolean => {
    const rewrote = tracksTurn(evt.kind) && turns.failed(evt.sessionID);
    const backOff = rewrote && !turns.backedOff && isBreakpointRejection(event);
    if (backOff) {
      turns.backOff();
      // oxlint-disable-next-line no-console -- server plugins have no log API; the host's docs use console, which lands in its log
      console.warn(
        '[opencode-cache-manager] OpenAI rejected the cache breakpoint on a WebSocket turn; socket turns go out unchanged until OpenCode restarts.'
      );
    }
    void reportResponse(engine, evt.sessionID, {
      isPing: false,
      kind: evt.kind,
      model: ref,
      ok: false,
      unmanaged: false,
      usage: undefined,
    }).catch(() => {});
    return backOff;
  };

  // oxlint-disable-next-line typescript/require-await -- observation runs in the background; the host only needs a promise that never rejects
  return async (evt: WsReceiveEvent): Promise<void> => {
    if (!options.openaiCompatible) return;
    try {
      const event = parseEvent(evt.frame);
      if (event === undefined) return;
      const { kind, sessionID } = evt;
      // Title and generate calls share the session's ID but not its turn in flight.
      const tracked = tracksTurn(kind);
      if (event.type === SOCKET_ITEM_DONE_EVENT) {
        if (tracked) turns.itemDone(sessionID);
        return;
      }
      const ref: ModelRef = { id: evt.model.id, providerID: evt.model.providerID };
      const observed = observeResponsesEvent(event);
      let backOff = false;
      if (observed !== undefined) {
        if (tracked) turns.completed(sessionID, responseID(event), outputCount(event));
        completed(evt, ref, observed);
      } else if (ERROR_EVENTS.has(event.type)) {
        backOff = failed(evt, ref, event);
      } else {
        return;
      }
      dbg('ws.receive', {
        backOff,
        event: event.type,
        kind,
        model: ref.id,
        provider: ref.providerID,
        responseID: responseID(event) ?? null,
        sessionID,
      });
    } catch {
      // Observation must never fail the host's turn; the frame passes through unchanged.
    }
  };
}

export type { WsReceiveHookDeps };
export { createWsReceiveHook };
