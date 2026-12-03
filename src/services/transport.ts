import type { ProviderRecord } from '@opencode/plugin/promise/provider';

import { OPENAI_CACHE_MODEL } from '../constants/openai.ts';
import type { ProfilePattern } from '../models/cache.ts';
import { matchProfilePatterns } from './model-patterns.ts';

/** The fields of a host provider record that decide whether its transport is forced. */
interface TransportProvider {
  id: string;
  transport: string | undefined;
  modelIDs: readonly string[];
}

function toTransportProviders(records: readonly ProviderRecord[]): TransportProvider[] {
  return records.map((record) => ({
    id: record.provider.id,
    modelIDs: [...record.models.keys()],
    transport: record.provider.settings?.transport,
  }));
}

/** IDs of the providers on the WebSocket transport with a model the `openai` profile manages. */
function providersToForceHttp(
  providers: readonly TransportProvider[],
  patterns: readonly ProfilePattern[]
): string[] {
  const managed = (providerID: string, id: string): boolean =>
    (matchProfilePatterns(patterns, { id, providerID }) ??
      (OPENAI_CACHE_MODEL.test(id) ? 'openai' : undefined)) === 'openai';
  return providers
    .filter(
      ({ id, modelIDs, transport }) =>
        transport === 'websocket' && modelIDs.some((modelID) => managed(id, modelID))
    )
    .map(({ id }) => id);
}

export { providersToForceHttp, toTransportProviders };
export type { TransportProvider };
