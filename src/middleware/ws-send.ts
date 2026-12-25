import type { PluginOptions } from '../config/settings.ts';
import { SOCKET_CREATE_EVENT } from '../constants/openai.ts';
import type { CacheTtlMode, ModelRef } from '../models/cache.ts';
import type { KeepaliveSnapshot, PrimaryMessages } from '../models/keepalive.ts';
import type { WsSendEvent } from '../models/socket.ts';
import { classifySocketTurn } from '../services/classify.ts';
import type { KeepaliveEngine } from '../services/keepalive-engine.ts';
import { keepsMessages } from '../services/ping-alignment.ts';
import type { ProfileStore } from '../services/profile-store.ts';
import { profileFor } from '../services/profiles/index.ts';
import { buildRequestInfo } from '../services/request-info.ts';
import type { SettingsStore } from '../services/settings-store.ts';
import { rewriteSocketFrame } from '../services/socket-frame.ts';
import { type SocketTurns, tracksTurn } from '../services/socket-turns.ts';
import { dbg } from '../utils/debug-log.ts';
import { isRecord } from '../utils/is-record.ts';

interface WsSendHookDeps {
  store: SettingsStore;
  engine: Pick<KeepaliveEngine, 'requestSent'> & {
    snapshot: (sessionID: string) => Pick<KeepaliveSnapshot, 'skipReason'>;
  };
  options: PluginOptions;
  profiles: Pick<ProfileStore, 'get'>;
  turns: SocketTurns;
  /** Latest primary request messages per session, shared with the request hook, which aligns pings with them. */
  primaryMessages: Map<string, PrimaryMessages>;
}

/** The parsed frame when it is a `response.create`, the only frame that starts a turn. */
function parseCreateFrame(frame: string): Record<string, unknown> | undefined {
  try {
    const body: unknown = JSON.parse(frame);
    return isRecord(body) && body.type === SOCKET_CREATE_EVENT ? body : undefined;
  } catch {
    return undefined;
  }
}

/** Adds the breakpoints of `mode` to a frame; on failure the frame is sent as the host built it. */
function rewriteFrame(
  evt: WsSendEvent,
  body: Record<string, unknown>,
  mode: CacheTtlMode
): boolean {
  try {
    if (!rewriteSocketFrame(body, mode)) return false;
    evt.frame = JSON.stringify(body);
    return true;
  } catch (error) {
    // oxlint-disable-next-line no-console -- server plugins have no log API; the host's docs use console, which lands in its log
    console.warn('[opencode-cache-manager] cache rewrite failed, frame sent unchanged:', error);
    return false;
  }
}

/**
 * The mode a session turn went out at. An unchanged frame gets OpenAI's automatic cache (`5m`), except a
 * `hybrid` continuation, whose chain still carries the breakpoint of its full frame.
 */
function appliedMode(
  mode: CacheTtlMode,
  body: Record<string, unknown>,
  { backedOff, rewritten }: { backedOff: boolean; rewritten: boolean }
): CacheTtlMode {
  if (rewritten) return mode;
  const hybridContinuation = mode === 'hybrid' && typeof body.previous_response_id === 'string';
  return hybridContinuation && !backedOff ? mode : '5m';
}

/**
 * `experimental.ws.send`: the socket counterpart of `http.request` for the native `openai` provider. A
 * `response.create` frame of a GPT-5.6+ session turn gets the breakpoints of its mode (the handshake's
 * `x-cache-ttl`, else the session setting) unless socket rewrites backed off; every turn is reported to the
 * engine at the mode it went out at, and a primary turn's full input, as sent, is kept for its pings.
 */
function createWsSendHook({
  store,
  engine,
  options,
  profiles,
  turns,
  primaryMessages,
}: WsSendHookDeps) {
  return async (evt: WsSendEvent): Promise<void> => {
    if (!options.openaiCompatible) return;
    try {
      const body = parseCreateFrame(evt.frame);
      if (body === undefined) return;
      const { kind, sessionID } = evt;
      const ref: ModelRef = { id: evt.model.id, providerID: evt.model.providerID };
      const mode = turns.takeHandshakeMode(sessionID) ?? (await store.modeFor(sessionID));
      const profileId = classifySocketTurn(
        ref,
        { learned: (model) => profiles.get(model), patterns: options.cacheProfiles },
        typeof body.model === 'string' ? body.model : undefined
      );
      const managed = profileId === 'openai';
      const sessionTurn = managed && tracksTurn(kind);
      const { backedOff } = turns;
      const rewritten = sessionTurn && !backedOff && rewriteFrame(evt, body, mode);
      dbg('ws.send', {
        backedOff,
        continuation: typeof body.previous_response_id === 'string',
        kind,
        mode,
        model: ref.id,
        profile: profileId,
        provider: ref.providerID,
        rewritten,
        sessionID,
      });

      if (kind === 'compaction') primaryMessages.delete(sessionID);
      if (sessionTurn) {
        const keep = keepsMessages(kind, engine.snapshot(sessionID));
        const items = turns.sent(sessionID, body, rewritten, keep);
        // A socket turn is never kept warm. One that cannot extend the chain leaves pings no current prefix to align with.
        if (items) primaryMessages.set(sessionID, { keptWarm: false, messages: items });
        else primaryMessages.delete(sessionID);
      }
      const reported = sessionTurn ? appliedMode(mode, body, { backedOff, rewritten }) : mode;
      engine.requestSent(
        sessionID,
        buildRequestInfo(reported, profileFor(managed ? 'openai' : 'implicit'), {
          isPing: false,
          kind,
          ref,
        })
      );
    } catch {
      // Bookkeeping must never fail the host's turn; a frame that was rewritten stays rewritten.
    }
  };
}

export type { WsSendHookDeps };
export { createWsSendHook };
