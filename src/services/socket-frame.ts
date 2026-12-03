import {
  CACHE_FIELD_REJECTION,
  SOCKET_ERROR_EVENT,
  SOCKET_FAILED_EVENT,
} from '../constants/openai.ts';
import type { CacheTtlMode } from '../models/cache.ts';
import { isRecord } from '../utils/is-record.ts';
import { openaiProfile } from './profiles/openai.ts';

/**
 * Rewrites a `response.create` frame of a GPT-5.6+ socket turn in place. A continuation frame
 * (`previous_response_id`) carries only the new items, so `hybrid`, whose breakpoint sits on the
 * system prompt, has nothing to mark there. Returns true if anything changed.
 */
function rewriteSocketFrame(body: Record<string, unknown>, mode: CacheTtlMode): boolean {
  if (typeof body.previous_response_id === 'string' && mode === 'hybrid') return false;
  return openaiProfile.rewrite(body, {
    inject: false,
    isPing: false,
    kind: 'primary',
    mode,
    wire: 'openai-responses',
  });
}

/** The error message of an `error` frame or a `response.failed` event, if any. */
function errorMessage(event: Record<string, unknown>): unknown {
  if (event.type === SOCKET_ERROR_EVENT) {
    return isRecord(event.error) ? event.error.message : undefined;
  }
  if (event.type === SOCKET_FAILED_EVENT && isRecord(event.response)) {
    const { error } = event.response;
    return isRecord(error) ? error.message : undefined;
  }
  return undefined;
}

/** True for a socket event that rejects a turn over the cache fields this plugin adds. */
function isBreakpointRejection(event: unknown): boolean {
  if (!isRecord(event)) return false;
  const message = errorMessage(event);
  return typeof message === 'string' && CACHE_FIELD_REJECTION.test(message);
}

export { rewriteSocketFrame, isBreakpointRejection };
