import type { ResponseIdentity } from '../models/cache.ts';
import { dbg, dbgLabel } from '../utils/debug-log.ts';
import { isNonEmptyString } from '../utils/is-non-empty-string.ts';
import type { KeepaliveEngine, ResponseInfo } from './keepalive-engine.ts';

/** Tells the engine what a response reported, with the model its identity names, and traces it as `response.parsed`. */
async function reportResponse(
  engine: Pick<KeepaliveEngine, 'responseObserved'>,
  sessionID: string,
  info: Omit<ResponseInfo, 'reportedModel'>,
  identity?: ResponseIdentity
): Promise<void> {
  const { isPing, kind, ok, stopReason, unmanaged, usage } = info;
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
  await engine.responseObserved(sessionID, {
    ...info,
    reportedModel: isNonEmptyString(identity?.model) ? identity.model : undefined,
  });
}

export { reportResponse };
