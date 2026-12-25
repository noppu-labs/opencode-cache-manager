import type { ModelRef, ProfileMatch, ProfilePattern } from '../models/cache.ts';

/** Profile and any keep-warm lifetime of the first pattern matching `"<providerID>/<id>"`, or `undefined`. */
export function matchProfilePatterns(
  patterns: readonly ProfilePattern[],
  ref: ModelRef
): ProfileMatch | undefined {
  const found = patterns.find((pattern) => pattern.matches(ref));
  if (found === undefined) return undefined;
  const { matches: _, ...match } = found;
  return match;
}
