import type { ModelRef } from '../models/cache.ts';

export function modelKey(ref: ModelRef): string {
  return `${ref.providerID}/${ref.id}`;
}
