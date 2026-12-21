import type { ResponseIdentity } from '../models/cache.ts';
import { dbg, dbgLabel } from '../utils/debug-log.ts';
import { isNonEmptyString } from '../utils/is-non-empty-string.ts';
import type { KeepaliveEngine, ResponseInfo } from './keepalive-engine.ts';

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
    write1h: usage?.write1hTokens ?? null,
    write5m: usage?.write5mTokens ?? null,
    write12h: usage?.write12hTokens ?? null,
    write30m: usage?.write30mTokens ?? null,
  });
  await engine.responseObserved(sessionID, {
    ...info,
    reportedModel: isNonEmptyString(identity?.model) ? identity.model : undefined,
  });
}

export { reportResponse };
