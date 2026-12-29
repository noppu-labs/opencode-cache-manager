import type {
  KeepaliveSnapshot,
  PrimaryMessages,
  RequestKind,
  SkipReason,
} from '../models/keepalive.ts';
import { isRecord } from '../utils/is-record.ts';
import { latestBreakpoint, stripBreakpoints } from './openai-breakpoints.ts';

/** Copy of a message with `cache_control` removed from it and from its content parts. */
function withoutCacheControl(message: unknown): unknown {
  if (!isRecord(message)) return message;
  const { cache_control: _message, ...rest } = message;
  if (Array.isArray(rest.content)) {
    rest.content = rest.content.map((part: unknown) => {
      if (!isRecord(part)) return part;
      const { cache_control: _part, ...kept } = part;
      return kept;
    });
  }
  return rest;
}

/**
 * Makes a ping's history match the primary request's so the cached prefix is
 * hit: every message but the ping's last is replaced by the primary's message
 * at the same index, `cache_control` included. Messages that do not come from
 * the primary (the ping's last, ping entries beyond the primary's length, and
 * those where the primary has a hole, `undefined`, for a socket turn's output
 * item) have their `cache_control` removed so the ping adds no breakpoints
 * and does not pay to cache itself. Returns a new array; the inputs are not
 * mutated.
 */
function alignPingMessages(pingMessages: unknown[], primaryMessages: unknown[]): unknown[] {
  const shared = Math.max(0, Math.min(pingMessages.length - 1, primaryMessages.length));
  return pingMessages.map((message, index) => {
    const primary = index < shared ? primaryMessages[index] : undefined;
    return primary === undefined ? withoutCacheControl(message) : primary;
  });
}

/** A deep copy of Responses `input` items with every `prompt_cache_breakpoint` but the last removed. */
function keepLatestBreakpoint(items: readonly unknown[]): unknown[] {
  const body = { input: items.map((item) => structuredClone(item)) };
  stripBreakpoints(body, latestBreakpoint(body));
  return body.input;
}

/** The array a ping is aligned on: chat and Messages `messages`, or Responses `input`. */
type MessagesKey = 'messages' | 'input';

/** Parses a request body's `messages` array, or its Responses `input` array; undefined when neither is present or the body is not JSON. */
async function readMessages(
  request: Request
): Promise<{ body: Record<string, unknown>; key: MessagesKey; messages: unknown[] } | undefined> {
  try {
    const body: unknown = JSON.parse(await request.clone().text());
    if (!isRecord(body)) return undefined;
    if (Array.isArray(body.messages)) return { body, key: 'messages', messages: body.messages };
    if (Array.isArray(body.input)) return { body, key: 'input', messages: body.input };
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * The stored messages, unless one of the ping and the turn is on a kept-warm model and the other is not: a kept-warm
 * ping would carry the cache fields of a turn rewritten for Claude or GPT. Model IDs cannot tell the two apart, since
 * an alias learned as Claude keeps its ID when a response names a kept-warm model.
 */
function messagesToAlign(
  primary: PrimaryMessages | undefined,
  keptWarm: boolean
): unknown[] | undefined {
  return primary?.keptWarm === keptWarm ? primary.messages : undefined;
}

/** The ping request with its history replaced by the stored primary messages, or unchanged. */
async function alignPingRequest(
  request: Request,
  primary: unknown[] | undefined
): Promise<Request> {
  const parsed = primary && (await readMessages(request));
  if (!primary || !parsed) return request;
  const body = JSON.stringify({
    ...parsed.body,
    [parsed.key]: alignPingMessages(parsed.messages, primary),
  });
  const headers = new Headers(request.headers);
  headers.delete('content-length');
  return new Request(request.url, {
    body,
    headers,
    method: request.method,
    signal: request.signal,
  });
}

const DROPS_MESSAGES = new Set<SkipReason>([
  'child',
  'implicit',
  'missed',
  'exhausted',
  'disabled',
  'other-model',
]);

/** True once no ping can use the session's stored primary messages any more. */
function releasesMessages(snapshot: KeepaliveSnapshot, now: number): boolean {
  const expired = snapshot.expiresAt !== null && snapshot.expiresAt <= now;
  return expired || (snapshot.skipReason !== null && DROPS_MESSAGES.has(snapshot.skipReason));
}

/** Whether a turn's messages are kept for the session's pings: primary turns of sessions that are not children. */
function keepsMessages(
  kind: RequestKind,
  snapshot: Pick<KeepaliveSnapshot, 'skipReason'>
): boolean {
  return kind === 'primary' && snapshot.skipReason !== 'child';
}

export type { MessagesKey };
export {
  alignPingMessages,
  keepLatestBreakpoint,
  keepsMessages,
  messagesToAlign,
  readMessages,
  alignPingRequest,
  releasesMessages,
};
