import type { CacheTtlMode, ModelRef } from '../models/cache.ts';
import type { RequestKind } from '../models/keepalive.ts';
import type { CacheProfile } from '../models/profile.ts';
import type { RequestInfo } from './keepalive-engine.ts';

/** What the engine is told of a turn that went out at `activeMode` through `profile`; `pingPrompt` is the caller's to add. */
function buildRequestInfo(
  activeMode: CacheTtlMode,
  profile: CacheProfile,
  { isPing, kind, ref }: { isPing: boolean; kind: RequestKind; ref: ModelRef }
): RequestInfo {
  const requestedTtl = profile.ttlForMode(activeMode);
  return {
    estimated: profile.estimated,
    isPing,
    kind,
    model: ref,
    requestedTtl,
    split: activeMode === 'hybrid' && requestedTtl !== null && profile.estimated !== true,
  };
}

export { buildRequestInfo };
