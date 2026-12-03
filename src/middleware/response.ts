import type { PluginOptions } from '../config/settings.ts';
import { REJECTED_REQUEST_STATUSES } from '../constants/anthropic.ts';
import type { ModelRef, ResponseParsers, Wire } from '../models/cache.ts';
import type { RequestKind } from '../models/keepalive.ts';
import {
  isAnthropicProvider,
  keepsWarm,
  observedWireFor,
  requestWire,
} from '../services/classify.ts';
import type { KeepaliveEngine } from '../services/keepalive-engine.ts';
import { skippedPingReason } from '../services/ping-answer.ts';
import type { PingTracker } from '../services/ping-tracker.ts';
import type { ProfileStore } from '../services/profile-store.ts';
import { observeResponseUsage } from '../services/response-observer.ts';
import { OPENAI_PARSERS } from '../services/usage-openai.ts';
import { RESPONSES_PARSERS } from '../services/usage-responses.ts';
import { ANTHROPIC_PARSERS } from '../services/usage.ts';
import { dbg, dbgLabel, dbgUrl } from '../utils/debug-log.ts';
import { isNonEmptyString } from '../utils/is-non-empty-string.ts';

/** The fields of OpenCode's `http.response` hook event this plugin reads or writes. */
interface HttpResponseEvent {
  readonly sessionID: string;
  readonly model: ModelRef;
  readonly kind: RequestKind;
  readonly request: Request;
  response: Response;
}

interface ResponseHookDeps {
  /** Requests an earlier plugin answered, filled by the request hook. */
  answeredElsewhere: WeakSet<Request>;
  engine: KeepaliveEngine;
  pings: PingTracker;
  options: PluginOptions;
  profiles: Pick<ProfileStore, 'learnFromResponse' | 'forget' | 'get'>;
}

const PARSERS_BY_WIRE: Record<Wire, ResponseParsers> = {
  'anthropic-messages': ANTHROPIC_PARSERS,
  'openai-chat': OPENAI_PARSERS,
  'openai-responses': RESPONSES_PARSERS,
};

/**
 * `http.response`: reads usage and the stop reason in the background, reports them to the engine and learns the
 * profile from the model a response reports. A Messages request a non-Anthropic provider rejects (400 or 422) drops
 * the learned entry, so a stale `anthropic` cannot keep sending a rewrite the upstream rejects.
 *
 * A response to a request an earlier plugin answered passes through untouched: it says nothing about the provider or
 * its cache. For a ping the engine hears nothing, so the ping counts as failed once its call settles and is retried
 * within `maxPings`; that plugin answers each retry too, at no cost.
 */
function createResponseHook({
  answeredElsewhere,
  engine,
  pings,
  options,
  profiles,
}: ResponseHookDeps) {
  // oxlint-disable-next-line typescript/require-await -- observation runs in the background; the host only needs a promise that never rejects
  return async (evt: HttpResponseEvent): Promise<void> => {
    try {
      if (answeredElsewhere.has(evt.request)) {
        dbg('response.answeredElsewhere', { kind: evt.kind, sessionID: evt.sessionID });
        return;
      }
      // A ping the request hook answered never reached the provider: report the skip, read nothing, learn nothing.
      // The in-memory record still identifies it when another plugin rebuilt the response without the marker header.
      const { kind, sessionID } = evt;
      const isPing = pings.isPing(kind, sessionID);
      const recorded = isPing ? pings.takeAnswered(evt.request) : undefined;
      const skipped = isPing ? (skippedPingReason(evt.response) ?? recorded) : undefined;
      if (skipped) {
        dbg('response.pingSkipped', { reason: skipped, sessionID });
        engine.pingSkipped(sessionID, skipped);
        return;
      }
      const ref: ModelRef = { id: evt.model.id, providerID: evt.model.providerID };
      const sentWire = requestWire(evt.request);
      const wire = observedWireFor(
        sentWire,
        isAnthropicProvider(ref.providerID),
        options.openaiCompatible
      );
      dbg('response.hook', {
        kind: evt.kind,
        model: ref.id,
        provider: ref.providerID,
        requestWire: sentWire ?? null,
        sessionID: evt.sessionID,
        status: evt.response.status,
        url: dbgUrl(evt.request.url),
        wire: wire ?? null,
      });
      if (!wire) return;

      const { ok } = evt.response;
      dbg('response.classified', {
        ct: evt.response.headers.get('content-type'),
        isPing,
        kind,
        ok,
        sessionID,
      });
      const parsers = PARSERS_BY_WIRE[wire];
      const observed = observeResponseUsage(evt.response, parsers);
      evt.response = observed.response;

      const learns = wire !== 'anthropic-messages' || !isAnthropicProvider(ref.providerID);
      if (
        learns &&
        wire === 'anthropic-messages' &&
        REJECTED_REQUEST_STATUSES.includes(evt.response.status)
      ) {
        void profiles.forget(ref).catch(() => {});
      }
      // Learning settles before the engine hears of the response, so a flip to a non-pinging profile cannot leave a ping armed.
      const unmanagedCheck = learns
        ? observed.identity
            .then(async (identity) => {
              await profiles.learnFromResponse(ref, identity);
              const sessionTurn =
                wire === 'anthropic-messages' &&
                !isPing &&
                (kind === 'primary' || kind === 'compaction');
              if (
                !sessionTurn ||
                !(isNonEmptyString(identity?.model) || isNonEmptyString(identity?.provider))
              ) {
                return false;
              }
              return !(await keepsWarm(evt.request, ref, {
                learned: (model) => profiles.get(model),
                patterns: options.cacheProfiles,
              }));
            })
            .catch(() => false)
        : Promise.resolve(false);

      const reported = Promise.all([
        observed.usage,
        observed.stopReason,
        unmanagedCheck,
        observed.identity,
      ])
        .then(async ([usage, stopReason, unmanaged, identity]) => {
          dbg('response.parsed', {
            cacheRead: usage?.cacheReadTokens ?? null,
            cacheWrite: usage?.cacheWriteTokens ?? null,
            hasUsage: usage !== undefined,
            inputTokens: usage?.inputTokens ?? null,
            isPing,
            kind,
            ok,
            reportedModel: identity?.model === undefined ? null : dbgLabel(identity.model),
            sessionID,
            stopReason: stopReason === undefined ? null : dbgLabel(stopReason),
            unmanaged,
          });
          return engine.responseObserved(sessionID, {
            isPing,
            kind,
            model: ref,
            ok,
            reportedModel: isNonEmptyString(identity?.model) ? identity.model : undefined,
            stopReason,
            unmanaged,
            usage,
          });
        })
        .catch(() => {});
      if (isPing) pings.responded(sessionID, reported);
    } catch {
      // Observation must never fail the host's response; it passes through unchanged.
    }
  };
}

export type { HttpResponseEvent, ResponseHookDeps };
export { createResponseHook };
