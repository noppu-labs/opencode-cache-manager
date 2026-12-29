# Supported providers and endpoints

## Endpoints

The plugin handles three wire formats: the Anthropic Messages API (`POST …/messages`), OpenAI Chat Completions (`POST …/chat/completions`) and the OpenAI Responses API (`POST …/responses`, used by OpenCode's native `openai` provider). On every wire it needs to know which cache profile a model belongs to, except for the two Anthropic provider IDs (`anthropic`, `omniroute-anthropic`), which are always Claude:

|                                                         | Claude (`anthropic`)                                   | GPT-5.6+ (`openai`)                                                                                           | Everything else (`implicit`) |
| ------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| Cache control it rewrites                               | `cache_control` breakpoints                            | `prompt_cache_breakpoint` on text parts                                                                       | none                         |
| TTL by mode                                             | 5m / 1h / hybrid                                       | 30m (automatic) / 12h / 12h breakpoint on the prefix with the automatic 30m tail                              | none                         |
| Breakpoint injection when OpenCode sent none            | yes (your prompts and compaction, not pings or titles) | only the 12h breakpoint for `1h` / `hybrid`                                                                   | no                           |
| One-off calls (titles and other one-off generate calls) | unchanged                                              | sent with `prompt_cache_options: { mode: "explicit" }` and no breakpoints, so they write nothing to the cache | unchanged                    |
| `x-cache-ttl` sentinel header stripped                  | yes                                                    | yes                                                                                                           | yes                          |
| Cache usage observed (sidebar `cached` row)             | yes                                                    | yes                                                                                                           | yes                          |
| Keepalive pings                                         | yes (5m, 1h; hybrid follows its 5m tail)               | yes (30m, 12h; hybrid follows its 30m tail)                                                                   | only when kept warm          |

The Claude column applies on the Anthropic Messages and Chat Completions wires, for any provider ID once the model is classified as Claude; a Claude model on the Responses API is only observed, like an implicit one. Claude models cache only where a request marks a breakpoint. OpenCode's `openrouter` provider marks them for `anthropic/*` models, but its `openai-compatible` provider marks none, so the plugin adds the same three (the last tool, the system prompt, the last message) when the request has no `cache_control` at all. Other models, such as DeepSeek's, cache on the provider's side with no breakpoints to rewrite. The plugin only reads the usage in their responses, and pings the ones it [keeps warm](../README.md#keeping-automatically-cached-models-warm): SubQ Savant by default, others through `cacheProfiles`.

### What the plugin sends to GPT-5.6+

| Mode                                    | Chat Completions                                                                                                                      | Responses                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `5m`                                    | nothing (automatic 30m cache)                                                                                                         | nothing (automatic 30m cache)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `1h`                                    | `prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" }` on the last text part of the last user, system, developer or tool message | the same breakpoint on the last `input_text` part of a user, system or developer message, or of a trailing tool output (`function_call_output`, whose string `output` is turned into an `input_text` part first), walking back past tool calls and assistant output                                                                                                                                                                                                                                                                    |
| `hybrid`                                | the 12h breakpoint on the last text part of the leading system messages; the tail keeps the automatic 30m cache                       | the 12h breakpoint on the last `input_text` part of the leading developer or system messages. OpenCode 2.3.2 and later send the system prompt as a leading developer message, after an `additional_tools` item when the model declares tools in place. When `input` doesn't start with one (older OpenCode, which sends `instructions`, a plain string that can't carry a breakpoint), the breakpoint goes on the first `input` item instead, so the prefix up to it (`instructions`, tools, the first message) is the same every turn |
| titles and other one-off generate calls | `prompt_cache_options: { mode: "explicit" }`, no breakpoints                                                                          | the same                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

The plugin never sends a request-level `prompt_cache_options.ttl`. It is ignored on Chat Completions and OpenRouter rejects it with a 400 on Responses unless `mode` is `"explicit"`, and explicit mode on a normal turn would disable the automatic cache for the message tail. The 12h lifetime is always a `ttl` on the breakpoint itself. Pings are never changed beyond aligning their messages with the session's last request.

OpenAI's usage reports how many tokens were read and written, and on the Responses API and on Chat Completions through a proxy that passes it on, how many were written at each TTL. The sidebar shows `ttl 30m (detected)` or `ttl 12h (detected)` once a response has carried that breakdown, and `(requested)` until then.

Older models such as `gpt-5` answer 400 to `prompt_cache_options` and `prompt_cache_breakpoint`, so the plugin never sends them. A model counts as GPT-5.6+ only when its name matches (`gpt-5.6` and up, `gpt-6` and up) or when you map it yourself with `"openai"` in `cacheProfiles`.

On the Messages wire, requests to the `anthropic` and `omniroute-anthropic` providers are always Claude and skip the list below. Any other provider ID on any wire goes through it. Examples of Anthropic-compatible endpoints under another provider ID:

| Endpoint, model                                                                                                        | Profile                                                               | Result                                                                      |
| ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Claude model on a proxy's `/messages` (name contains `claude`, or starts with `anthropic/`)                            | `anthropic`                                                           | The session's TTL mode and the beta header are applied, and keepalive pings |
| DeepSeek, Kimi, MiniMax or GLM on their `/messages` endpoint, or OpenRouter `/api/v1/messages` with a non-Claude model | `implicit`                                                            | Nothing is rewritten, and no pings are sent without a `keepWarm` entry      |
| A Claude alias without "claude" in its name (`auto/fast`)                                                              | `implicit` until a response or a `cacheProfiles` entry says otherwise | Learned from the `model` the latest response reported                       |

A request's profile comes from the first of these that applies:

1. Your `cacheProfiles` patterns (see [Settings](../README.md#settings)): `"anthropic"`, `"openai"`, `"implicit"` or `{ "keepWarm": … }`. An `"openai"` entry on the Messages wire (`/messages`) and an `"anthropic"` entry on the Responses API leave the model only observed, since those profiles don't apply there.
2. Its name: the OpenCode model ID or the `model` in the request body contains `claude`, or has an `anthropic/` prefix (as in `openrouter/anthropic/…`) for Claude; matches the GPT-5.6+ pattern above for OpenAI (on the OpenAI wires).
3. A SubQ Savant name, on Chat Completions only: `subq-savant-…`, alone or after a `/`, in the OpenCode model ID or the request's `model`. The model is `implicit` and [kept warm](#subq-savant).
4. What the latest response said it ran on, for Claude only: the response's `model` or `provider` field names Anthropic or Claude (on the Messages wire, the `model` the response reports). This is how an alias such as `auto/opus-5` gets picked up. The result applies from the next request and is remembered across restarts, so a Claude alias is unmanaged for its first turn only.
   - A router alias that switches models runs one turn behind: one last seen as Claude is treated as Claude, whatever `model` its request names, until a response names the new model.
   - If you repoint it so that its requests name `subq-savant-…` on Chat Completions, turns get Claude's cache fields until a response names the new model, and Savant's keep-warm lifetime after that. Pings after that response don't carry those fields. An alias your router resolves to Savant, with no Savant name in the request, is not kept warm: give it a `keepWarm` entry.
   - On the Messages wire a request the alias rejects (status 400 or 422) drops the learned entry; rate-limit and server errors keep it.
   - A response naming a GPT-5.6+ model never makes an alias `openai`: a router alias can send its next turn to an older model, which answers the OpenAI cache fields with a 400. Map an alias that always lands on GPT-5.6+ yourself with `"openai"` in `cacheProfiles`, for example `"auto/coding": "openai"`.
5. Otherwise it is `implicit`: observed only.

A `-1h` variant on an implicit model, kept warm or not, has its `x-cache-ttl` header stripped and nothing else changed.

On Chat Completions, Claude requests in `1h` and `hybrid` carry the same `anthropic-beta: extended-cache-ttl-2025-04-11` header as on the Anthropic wire. OpenRouter adds it itself, but some proxies need it before they honour the 1h TTL. GPT requests never get that header. For Claude the sidebar labels the TTL `(detected)` when the proxy passes Claude's `cache_creation` breakdown through (OmniRoute does), and `(requested)` otherwise (OpenRouter sends none). For GPT it shows `(detected)` when the proxy passes the TTL breakdown through (OmniRoute and OpenRouter do), and `(requested)` otherwise.

### Native `openai` provider and the WebSocket

OpenCode's built-in `openai` provider sends your prompts and compaction over a WebSocket by default (`"transport": "websocket"`). The plugin works on that default transport: each socket turn gets the session's mode and the same 12h breakpoints as on HTTP, its usage shows in the sidebar, and the session is kept warm. On socket turns a model with a `keepWarm` entry is only observed, so it isn't pinged and a GPT-5.6+ model loses its breakpoints there; set `"transport": "http"` on the provider to keep the model warm. The Savant default covers Chat Completions only, so it doesn't apply to socket turns either. A `-1h` variant's `x-cache-ttl` header is removed from the handshake and its mode applied. Titles and keepalive pings go over HTTP either way, and pings are aligned with the socket turns. Nothing needs to change in the provider config.

A socket turn after the first one usually continues the previous response (`previous_response_id`) and sends only the new items. In `hybrid` such a frame gets no breakpoint, since the 12h prefix breakpoint is already in the chain from the first frame. In `1h` its last input text gets the 12h breakpoint.

Checked against OpenAI on OpenCode 2.4.4 with `gpt-5.6-luna` (December 2026):

- `hybrid`: the first frame, with the 12h breakpoint on the system prompt, wrote 8,160 tokens to the cache, 8,127 of them for 12h. The HTTP keepalive ping read 8,160 from cache, and so did the next socket turn.
- `1h`: five socket turns, each with a breakpoint on its last input, ran without errors. Each read everything before it (8,139 rising to 8,199 cached tokens) and wrote 12h for its own new items only. The ping read 8,219 of 8,241 tokens from cache.
- A ping without the copied breakpoint still read 8,146 tokens, so the cache written over the socket is shared with HTTP.

`gpt-6-luna` behaved the same way.

The WebSocket setting is the way back to HTTP if socket support misbehaves. Turn it off in the picker's Global section, with `/cache-manager websocket off`, or with `"websocket": false` in the plugin options. The plugin then sets `"transport": "http"` on every provider that uses the WebSocket and has a model the `openai` profile manages (a GPT-5.6+ name, unless a `cacheProfiles` entry maps it elsewhere, or an `"openai"` entry in `cacheProfiles`), from the next turn and without a restart. With `openaiCompatible` off the setting has no effect. Other providers, such as xAI's, keep their socket. Turning it back on returns those providers to the socket.

Known limitations:

- The setting is global. A change from the TUI goes to the plugin instance of the current session's directory. OpenCode instances in other directories pick it up on their next reload or restart. This holds for every global setting changed from the TUI.
- An agent whose own `request.settings` set `"transport": "websocket"` keeps the socket when the setting is off.
- If OpenAI rejects a socket frame over the cache breakpoint, that one turn fails. The plugin then stops adding breakpoints to socket frames until OpenCode restarts, even if the plugin reloads; usage, the sidebar and keepalive keep working.
- The setting matches a provider's models by their key in the provider's model list, not by the upstream model ID. An alias key such as `fast` mapped to `gpt-5.6` doesn't switch its provider to HTTP unless a `cacheProfiles` entry maps the alias to `"openai"`.
- A mode change in the middle of a chain applies from the next frame and doesn't open a new socket, so that frame is still a continuation. Switching to `hybrid` adds no prefix breakpoint until the next full frame, which comes with the next socket (at the latest after OpenAI's 60-minute connection limit). Switching to `5m` leaves the earlier 12h breakpoints in the chain, which costs nothing more.
- Once a session's cache has expired, keepalive is turned off, a ping misses, a ping was about to go to a model the plugin doesn't keep warm or to one other than that of the latest turn, the pings run out, or the session turns out to be a subagent's, later continuation turns on the same socket are no longer tracked for pings, so pings go out without the copied breakpoint until the next full frame. As the probe above shows, such pings still read the cache.

### OmniRoute and other proxies

OmniRoute forwards `prompt_cache_options` and, in its newer builds, `prompt_cache_breakpoint`. In a 2026-12-21 probe the 12h breakpoint reached OpenAI through OmniRoute's Chat Completions endpoint: the response reported its writes at `ttl_12h_tokens`. Older builds drop the breakpoint; the fix is OmniRoute PR #18255 (issue #18254). The `/v1/responses` endpoint ignored the breakpoint in the same probe and cached everything at 30m. Either way keepalive follows the TTL the response reports, so a route that ignores the breakpoint shows `ttl 30m (detected)` and pings every 25 minutes, and no `5m` workaround is needed as long as the response reports the breakdown. A build that drops the breakpoint and reports no breakdown shows `ttl 12h (requested)` in `1h`, and its 10-hour pings miss the 30m cache, so use `5m` for GPT there. Caching turned off on one-off calls works through `prompt_cache_options`.

Example provider configs with `-1h` variants:

- [examples/opencode.anthropic.jsonc](examples/opencode.anthropic.jsonc): Claude through an Anthropic Messages endpoint
- [examples/opencode.openrouter.jsonc](examples/opencode.openrouter.jsonc): Claude and a non-Claude model through OpenCode's built-in `openrouter` provider
- [examples/opencode.openai-compatible.jsonc](examples/opencode.openai-compatible.jsonc): a generic OpenAI-compatible proxy
- [examples/opencode.openai.jsonc](examples/opencode.openai.jsonc): GPT-5.6+ through OpenCode's native `openai` provider (Responses)

## SubQ Savant

SubQ's Savant models cache prompts automatically, by prefix, keyed by `prompt_cache_key` or an `x-session-id` header, which OpenCode sends. There is no breakpoint or lifetime to set, so the plugin changes nothing in the request body. On Chat Completions it keeps Savant warm by default on an estimated 30-minute lifetime: a ping every 25 minutes, up to the session's ping limit. The [README](../README.md#keeping-automatically-cached-models-warm) has the behaviour and the opt-out. On the Responses and Messages wires, which were not tested, Savant is pinged only with a `keepWarm` entry. With `openaiCompatible` off it is not pinged on either OpenAI wire.

SubQ publishes no cache lifetime. Responses report cache reads but not writes. SubQ's price list has input, cached input and output prices but no write price. The plugin takes that to mean writes cost the same as input; this is inferred, not measured. Measured on 24 December 2026 with `subq-savant-1.5`, a small sample from one account:

| Untouched prompt | Still cached                                              |
| ---------------- | --------------------------------------------------------- |
| 16k tokens       | every check up to 60 minutes; none from 90 minutes        |
| 800k tokens      | 1 of 2 at 45 minutes, 3 of 3 at 60 minutes, 0 of 3 at 100 |

In those measurements, sent straight to SubQ, every ping hit: 26 of 26 on the 16k prompt (every 25 or 50 minutes) and 15 of 15 on the 800k prompt (every 20 minutes).

On 25 December 2026, 20 new sessions with a 60k prompt got one ping each after 25 idle minutes, 10 straight to SubQ and 10 through a proxy. One ping missed in each group, so 18 of 20 hit. Two OpenCode sessions through the proxy, on a 68k prompt, had one ping each after 25 minutes: one hit and one missed.

So 3 of 22 pings on prompts of 60k to 68k missed, with and without a proxy. Each miss read almost nothing from cache and cost the full input price. It did store the prompt again: the next request, seconds or minutes later, read nearly all of it from cache. The cause is not known. Untouched 16k prompts were still cached after 60 minutes, so age alone doesn't explain it, and pinging more often may not prevent it.

## Claude Agent

The `claude-agent` provider runs the `claude` CLI as a subprocess, so its requests skip OpenCode's HTTP layer and the plugin's hooks never fire. The plugin can't rewrite these requests, change their TTL or ping them, and `/cache-manager` has no effect on them.

The sidebar reads the session's model and token counts from OpenCode instead. Those counts have no TTL split, so the `ttl` row is a fixed `1h (detected)`: it comes from the CLI's own usage, which reported only 1h cache writes when this was checked, and isn't read per session. If the CLI changes its TTL, the row won't follow.

## How each provider caches

Providers change their caching often. This table reflects their documentation as of October 2026 (the SubQ row as of December 2026); check the sources below for the current rules. A model marked "Observed only" that caches automatically can be kept warm with a `keepWarm` entry.

| Provider                                               | How it caches                                                                                                                                              | Cache lifetime                                                                            | Cache writes cost                                                    | This plugin                                                                                                                 |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Anthropic (Claude)                                     | Explicit `cache_control` breakpoints (up to 4), or one top-level `cache_control`                                                                           | 5m or 1h, chosen per breakpoint                                                           | 1.25x input (5m), 2x input (1h)                                      | Managed: TTL, breakpoints, keepalive                                                                                        |
| OpenAI, GPT-5.6 and later                              | Automatic by default. Optional explicit `prompt_cache_breakpoint` on text blocks (with its own `ttl`), and `prompt_cache_options: { mode }` on the request | At least 30m (default) or 12h                                                             | 1.25x input (30m), 2.5x input (12h), also when caching is automatic  | Managed: 12h breakpoints, caching off for one-off calls, keepalive                                                          |
| OpenAI, before GPT-5.6                                 | Automatic. `prompt_cache_key` helps route related requests to the same cache                                                                               | `prompt_cache_retention`: `in_memory` (about 5 to 10 minutes idle, up to 1 hour) or `24h` | Free                                                                 | Observed only                                                                                                               |
| Alibaba (Qwen, and some DeepSeek models on OpenRouter) | Explicit `cache_control` breakpoints, same syntax as Anthropic                                                                                             | 5m                                                                                        | 1.25x input                                                          | Observed only. Can be opted in with `cacheProfiles` (`"anthropic"`), but the plugin then also applies Claude's TTL handling |
| Google Gemini 2.5 and later                            | Automatic. On OpenRouter, a `cache_control` breakpoint also works, and only the last one is used                                                           | Automatic: 3 to 5 minutes on average. Breakpoint: 5m, not extended by reads               | Free (automatic). Input price plus 5 minutes of storage (breakpoint) | Observed only                                                                                                               |
| DeepSeek                                               | Automatic, on disk                                                                                                                                         | Cleared when unused, usually within a few hours to a few days                             | Same as input                                                        | Observed only                                                                                                               |
| Grok, Moonshot, Groq, Z.AI                             | Automatic                                                                                                                                                  | Not documented                                                                            | Free                                                                 | Observed only                                                                                                               |
| SubQ Savant                                            | Automatic prefix caching, keyed by `prompt_cache_key` or `x-session-id`                                                                                    | Not published                                                                             | No write price listed; assumed same as input                         | Kept warm by default on Chat Completions, on an estimated 30m                                                               |

A few details that matter for long agent sessions:

- **OpenAI GPT-5.6 and later bill every cache write**, even with automatic caching. A one-off prompt of 1,024 tokens or more therefore costs more with caching on. Setting `prompt_cache_options.mode` to `"explicit"` with no breakpoints turns caching off for that request. A request-level `prompt_cache_options.ttl` is ignored on Chat Completions and rejected on Responses through OpenRouter (it requires `mode: "explicit"`, which turns off the automatic cache for the tail); the 12h lifetime works through a `ttl` on `prompt_cache_breakpoint`, which is what the plugin sends. Older models such as `gpt-5` answer 400.
- **OpenRouter keeps a session on the same provider** (sticky routing) while caching pays off, for up to 10 idle minutes. It uses the `session_id` body field or `x-session-id` header as the key when present, which OpenCode sends.

### Sources

- [OpenRouter: Prompt caching](https://openrouter.ai/docs/guides/best-practices/prompt-caching) (all providers above, sticky routing, `session_id`)
- [Anthropic: Prompt caching](https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching)
- [OpenAI: Prompt caching](https://platform.openai.com/docs/guides/prompt-caching)
- [DeepSeek: Context caching](https://api-docs.deepseek.com/guides/kv_cache)
- [Google: Gemini context caching](https://ai.google.dev/gemini-api/docs/caching) and [implicit caching announcement](https://developers.googleblog.com/en/gemini-2-5-models-now-support-implicit-caching/)
- [Z.AI: Context caching](https://docs.z.ai/guides/capabilities/cache)
- [Groq: Prompt caching](https://console.groq.com/docs/prompt-caching)
- [SubQ API docs](https://docs.subq.ai)
