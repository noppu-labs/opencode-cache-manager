import type { CacheProfileId, Ttl } from '../../models/cache.ts';
import type { CacheProfile } from '../../models/profile.ts';
import { anthropicProfile } from './anthropic.ts';
import { implicitProfile, keptWarmProfile } from './implicit.ts';
import { openaiProfile } from './openai.ts';

/** Every cache profile by ID. */
const PROFILES: Record<CacheProfileId, CacheProfile> = {
  anthropic: anthropicProfile,
  implicit: implicitProfile,
  openai: openaiProfile,
};

/** The profile for an ID; a keep-warm lifetime only applies to `implicit`. */
export function profileFor(id: CacheProfileId, keepWarm?: Ttl): CacheProfile {
  return id === 'implicit' && keepWarm !== undefined ? keptWarmProfile(keepWarm) : PROFILES[id];
}
