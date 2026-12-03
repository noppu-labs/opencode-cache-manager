import type { PluginOptions } from '../config/settings.ts';
import { SOCKET_CREATE_EVENT } from '../constants/openai.ts';
import type { CacheTtlMode, ModelRef } from '../models/cache.ts';
import type { RequestKind } from '../models/keepalive.ts';
import { classifySocketTurn } from '../services/classify.ts';
import type { KeepaliveEngine } from '../services/keepalive-engine.ts';
import { keepsMessages } from '../services/ping-alignment.ts';
import type { ProfileStore } from '../services/profile-store.ts';
import { profileFor } from '../services/profiles/index.ts';
import { buildRequestInfo } from '../services/request-info.ts';
import type { SettingsStore } from '../services/settings-store.ts';
import { rewriteSocketFrame } from '../services/socket-frame.ts';
import type { SocketTurns } from '../services/socket-turns.ts';
import { dbg } from '../utils/debug-log.ts';
import { isRecord } from '../utils/is-record.ts';

/** The fields of OpenCode's `experimental.ws.send` hook event this plugin reads or writes. */
interface WsSendEvent {
  readonly sessionID: string;
  readonly model: ModelRef;
  readonly kind: RequestKind;
  frame: string;
}

interface WsSendHookDeps {
  store: SettingsStore;
  engine: KeepaliveEngine;
  options: PluginOptions;
  profiles: Pick<ProfileStore, 'get'>;
  turns: SocketTurns;
  /** Latest primary request messages per session, shared with the request hook, which aligns pings with them. */
  primaryMessages: Map<string, unknown[]>;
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
 * `experimental.ws.send`: the socket counterpart of `http.request` for the native `openai` provider. A
 * `response.create` frame of a GPT-5.6+ session turn gets the breakpoints of its mode (the handshake's
 * `x-cache-ttl`, else the session setting) unless socket rewrites backed off; every turn is reported to the
 * engine, and a primary turn's full input, as sent, is kept for its pings.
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
      const sessionTurn = managed && (kind === 'primary' || kind === 'compaction');
      const rewritten = sessionTurn && !turns.backedOff && rewriteFrame(evt, body, mode);
      dbg('ws.send', {
        backedOff: turns.backedOff,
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
      const items = sessionTurn ? turns.sent(sessionID, body, rewritten) : undefined;
      if (items && keepsMessages(kind, engine.snapshot(sessionID))) {
        primaryMessages.set(sessionID, items);
      }
      engine.requestSent(
        sessionID,
        buildRequestInfo(mode, profileFor(managed ? 'openai' : 'implicit'), {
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

export type { WsSendEvent, WsSendHookDeps };
export { createWsSendHook };
