import type { CacheTtlMode, ModelRef } from '../models/cache.ts';
import type { KeptWarm, RequestKind } from '../models/keepalive.ts';
import type { CacheProfile } from '../models/profile.ts';
import type { RequestInfo } from './keepalive-engine.ts';

interface SentTurn {
  isPing: boolean;
  keptWarm?: KeptWarm;
  kind: RequestKind;
  ref: ModelRef;
}

/** What the engine is told of a turn that went out at `activeMode` through `profile`; `pingPrompt` is the caller's to add. */
function buildRequestInfo(
  activeMode: CacheTtlMode,
  profile: CacheProfile,
  { isPing, keptWarm, kind, ref }: SentTurn
): RequestInfo {
  const requestedTtl = profile.ttlForMode(activeMode);
  return {
    isPing,
    keptWarm,
    kind,
    model: ref,
    requestedTtl,
    split: activeMode === 'hybrid' && requestedTtl !== null && keptWarm === undefined,
  };
}

export type { SentTurn };
export { buildRequestInfo };
