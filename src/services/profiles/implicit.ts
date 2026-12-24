import type { Ttl } from '../../models/cache.ts';
import type { CacheProfile } from '../../models/profile.ts';

/** Provider-managed caching: nothing to rewrite, nothing to keep warm. */
const implicitProfile: CacheProfile = {
  id: 'implicit',
  pings: false,
  rewrite: () => false,
  ttlForMode: () => null,
  wires: ['anthropic-messages', 'openai-chat', 'openai-responses'],
};

/** Provider-managed caching kept warm on an assumed lifetime: pinged, still never rewritten. */
const keptWarmProfile = (ttl: Ttl): CacheProfile => ({
  ...implicitProfile,
  estimated: true,
  pings: true,
  ttlForMode: () => ttl,
});

export { implicitProfile, keptWarmProfile };
