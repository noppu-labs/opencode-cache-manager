import type { CacheTtlMode, Ttl } from '../models/cache.ts';

/** Path suffix of an OpenAI Chat Completions request. */
const CHAT_COMPLETIONS_SUFFIX = '/chat/completions';

/** Path suffix of an OpenAI Responses request. */
const RESPONSES_SUFFIX = '/responses';

/** Model IDs that accept `prompt_cache_breakpoint`: GPT-5.6 and later (never the `gpt-35` Azure name). Older `gpt-*` models answer 400. */
const OPENAI_CACHE_MODEL = /(?:^|\/)gpt-(?:5\.(?:[6-9]|\d{2,})|[6-9]|[1-9]\d(?<!35))(?!\d)/iu;

/** The TTL keepalive tracks per setting: 12h for `1h`; `hybrid` follows its automatic 30m tail, like Claude follows its 5m tail. */
const OPENAI_TTL_FOR_MODE: Record<CacheTtlMode, Ttl> = {
  '1h': '12h',
  '5m': '30m',
  'hybrid': '30m',
};

/** TTLs only the openai profile requests; a session on one of them is an OpenAI session. */
const OPENAI_TTLS: ReadonlySet<Ttl> = new Set(Object.values(OPENAI_TTL_FOR_MODE));

/** Model IDs treated as Claude-family: `anthropic/…`, `~anthropic/…` or any `claude` name. */
const CLAUDE_MODEL = /(?:^|\/)~?anthropic\/|claude/iu;

/** Resolved upstream `provider` values that identify Anthropic. */
const ANTHROPIC_UPSTREAM = /anthropic|claude/iu;

/** An error message naming a cache field this plugin sends; OpenAI's error frames leave `code` and `param` null, so only the message says which field failed. */
const CACHE_FIELD_REJECTION = /prompt_cache_(?:breakpoint|options)/u;

/** The client frame that starts a WebSocket turn. */
const SOCKET_CREATE_EVENT = 'response.create';

/** The WebSocket event that closes one of a response's output items. */
const SOCKET_ITEM_DONE_EVENT = 'response.output_item.done';

/** Responses stream and WebSocket events that end a response with its usage. */
const RESPONSE_COMPLETED_EVENT = 'response.completed';
const RESPONSE_INCOMPLETE_EVENT = 'response.incomplete';

/** WebSocket events that carry a request error: a bare `error` frame, or a `response.failed` with `response.error`. */
const SOCKET_ERROR_EVENT = 'error';
const SOCKET_FAILED_EVENT = 'response.failed';

/** The input item that asks for a compaction; the host starts the next socket turn with a full frame. */
const COMPACTION_TRIGGER_ITEM = 'compaction_trigger';

/** Chat Completions `finish_reason` values renamed to their Messages `stop_reason` equivalent. */
const FINISH_REASON_MAP: Readonly<Record<string, string>> = { tool_calls: 'tool_use' };

export {
  CHAT_COMPLETIONS_SUFFIX,
  RESPONSES_SUFFIX,
  OPENAI_CACHE_MODEL,
  OPENAI_TTL_FOR_MODE,
  OPENAI_TTLS,
  CLAUDE_MODEL,
  ANTHROPIC_UPSTREAM,
  FINISH_REASON_MAP,
  CACHE_FIELD_REJECTION,
  SOCKET_CREATE_EVENT,
  SOCKET_ITEM_DONE_EVENT,
  RESPONSE_COMPLETED_EVENT,
  RESPONSE_INCOMPLETE_EVENT,
  SOCKET_ERROR_EVENT,
  SOCKET_FAILED_EVENT,
  COMPACTION_TRIGGER_ITEM,
};
