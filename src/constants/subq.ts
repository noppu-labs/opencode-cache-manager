import type { Ttl } from '../models/cache.ts';

/** SubQ's Savant model names, alone or after a `/`; they cache prompts automatically. */
const SAVANT_MODEL = /(?:^|\/)subq-savant-/iu;

/** Assumed cache lifetime of a Savant model; SubQ publishes none. */
const SAVANT_KEEP_WARM: Ttl = '30m';

export { SAVANT_MODEL, SAVANT_KEEP_WARM };
