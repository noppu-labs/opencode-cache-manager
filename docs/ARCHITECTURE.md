# Architecture

opencode-cache-manager is an OpenCode V2 plugin. It has no process of its own and opens no listening socket: OpenCode loads its two entry points, calls its hooks, and sends every model request itself. This page covers the actors, what each of them does, and every interface the released package exposes. [SECURITY_ASSESSMENT.md](SECURITY_ASSESSMENT.md) covers what can go wrong.

The file-by-file layout is in [CONTRIBUTING.md](CONTRIBUTING.md#layout).

## Actors

| Actor                   | What it is                                                                                                                                                                                           | What it can do to the others                                                                                                                                                     |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| User                    | The person running OpenCode                                                                                                                                                                          | Sets plugin options in `opencode.jsonc`, runs `/cache-manager`, uses the picker, puts the `x-cache-ttl` header on a model variant                                                |
| OpenCode host           | The OpenCode process                                                                                                                                                                                 | Loads the plugin, calls its hooks for each model request and response, sends the requests, provides sessions, storage, the model catalog, commands and the RPC channel           |
| Server part             | `src/server.ts` and what it wires: the two HTTP hooks, the three WebSocket hooks, the provider transform, the keepalive engine, the stores, the savings ledger, the server command, the RPC handlers | Rewrites outgoing model requests and socket frames, reads their responses, can switch a provider to HTTP, asks the host to send keepalive pings, reads and writes plugin storage |
| TUI part                | `src/tui.ts` and `src/ui/`: the slash command, the picker, the sidebar                                                                                                                               | Calls the server part over RPC; reads the host's session data for the sidebar                                                                                                    |
| Model provider or proxy | Anthropic, OpenAI, OpenRouter, or a proxy such as OmniRoute                                                                                                                                          | Receives the requests the host sends; its responses are input to the plugin's parsers                                                                                            |
| Plugin storage          | The key-value store OpenCode gives the plugin, shared by every OpenCode process on the machine                                                                                                       | Holds settings, learned model profiles, keepalive records, ledger totals and the cached price list                                                                               |
| models.dev              | A public price list, used only when `modelsDevPrices` is on                                                                                                                                          | Supplies model prices for the sidebar's dollar figures                                                                                                                           |
| Other plugins           | Anything else hooked into the same requests                                                                                                                                                          | Can rewrite the same request before or after this plugin does, answer it locally instead of the provider, or replace its response                                                |
| Debug log file          | A local JSONL file, written only when `debug` is on                                                                                                                                                  | Receives a trace of what the plugin did                                                                                                                                          |

## Actions

### Rewriting a request

OpenCode calls the `http.request` hook (`src/middleware/request.ts`) before it sends a model request over HTTP. The built-in `openai` provider's primary turns go over a WebSocket instead and never reach the HTTP hooks; [Socket turns](#socket-turns) covers them. The `http.request` hook:

1. Classifies the request. The wire comes from the URL path (`/messages`, `/chat/completions`, `/responses`). The cache profile (`anthropic`, `openai` or `implicit`) comes from the first of these that applies (`src/services/classify.ts`): an Anthropic provider ID on the Messages wire, the `cacheProfiles` option, a Claude or (on the OpenAI wires) GPT-5.6+ model name, a SubQ Savant model name on Chat Completions, what an earlier response reported, else `implicit`. A `keepWarm` entry and a Savant name give `implicit` with a keep-warm lifetime. On the OpenAI wires that lifetime is dropped with `openaiCompatible` off. A request no profile applies to is left untouched.
2. Resolves the TTL mode: the session's setting, then OpenCode's `ttl` (only with `respectOpenCodeTtl`, on the `anthropic` profile, when every ephemeral breakpoint carries the same `5m` or `1h`), then the stored global one, then the plugin option, then the default. An `x-cache-ttl` header naming a valid mode wins over all of them; one naming no mode is ignored (and still removed).
3. For a keepalive ping, first asks the engine whether it is still worth sending. On a host that offers `response` (2.4.4+), a ping overtaken by a session turn since it fired, or built after `expiresAt - EXPIRY_MARGIN_MS` (a host retry after a 429 or 529 can wait minutes), is answered here with a local 200 event stream and is not sent; the hook stops at this step (`src/services/ping-answer.ts`). An unmanaged ping, or one to a model other than that of the latest turn, is caught earlier, right after step 1 (see [below](#unmanaged-pings)). Otherwise it replaces the ping's messages with those of the session's last real request, so the ping reads the same cached prefix (`src/services/ping-alignment.ts`). If only one of the two is on a kept-warm model, the ping keeps its own messages, so a kept-warm ping never carries the cache fields of a turn rewritten for Claude or GPT. On hosts from 2.4.4, where a ping to another model is not sent on any of the three wires, that only happens when a response has changed how an alias is classified since the turn. Those messages are held in memory only.
4. Lets the profile rewrite the JSON body for the mode: TTLs on `cache_control` blocks, breakpoints where the profile adds them, and the `anthropic-beta` header for 1h (`src/services/cache-ttl.ts`, `src/services/profiles/`). An `implicit` model, kept warm or not, has no body rewrite. The `x-cache-ttl` header is removed.
5. Tells the keepalive engine a request went out, unless it is a `generate` call sent with caching off (see [Keeping a cache warm](#keeping-a-cache-warm)).

When another plugin has already answered the request itself, the event carries a `response` (`@opencode/plugin` 2.4.4+) and the host sends nothing. The hook then does none of the above: there is no request to rewrite and nothing reached the provider, so it neither stores the messages nor tells the engine a request went out. It remembers the request instead, and the `http.response` hook passes that answer through untouched: it learns and drops no profile and tells the engine nothing. For a keepalive ping the engine therefore never hears a response, so the ping counts as failed once its `generate` call settles and is retried later, within `maxPings`; the plugin that answered it answers each retry too, at no cost. Detection relies on the host handing the same request object to both hooks: a plugin registered later that replaces `evt.request` hides the earlier answer, which is then read as a normal response.

A request answered by a plugin registered after this one is not detected. That plugin answers after this hook has run, so the request was already rewritten and counted as sent, and the `http.response` hook treats the answer like any other response: an error counts as a failed request (and a 400 or 422 on a non-Anthropic Messages request drops a learned profile), and a 2xx without usage moves the expiry anchor to the request's send time, as a real stream cancelled before its usage block would, although nothing reached the provider.

This plugin answers a request itself only for a keepalive ping, and only when the ping's last message is the ping prompt, so another caller's `generate` on the same session is never answered. The answer is the wire's stream of a finished `OK` reply with zero usage, so the host's `generate` resolves as for a real ping, and it carries the `x-cache-manager-skipped-ping` header. The request hook also records the skip in memory on the ping tracker, keyed on the request.

The request keeps its URL and method. The only header changes are the merged `anthropic-beta` value, the removed `x-cache-ttl`, and `content-length`, which is dropped when a ping's body is replaced so that it is recomputed. If the rewrite throws, the request goes out as OpenCode built it and a warning is written to the console.

#### Unmanaged pings

A ping goes to whatever model the session is on when it fires, and that can be one the plugin does not keep warm: the session's model was changed without a turn, or a stored session resumed after `openaiCompatible` was turned off or a `cacheProfiles` entry changed. The model changes without a turn when OpenCode's API or another client sets it; the TUI's picker tells the server only when a message is sent. `canBePinged` (`src/services/classify.ts`) decides from the route: its profile must ping, and its response must be read as the wire the request is really sent on. The second rules out an Anthropic provider ID on an OpenAI wire with `openaiCompatible` off, whose stream is read as an Anthropic one and never shows any usage. An Anthropic provider ID on an unknown path can be pinged.

One ping that fails this check is still sent and judged as usual. Learned profiles are shared by all sessions, so a request another session had rejected, or a response naming another model, can change the profile of a model while this session's cache is warm. A ping on the Messages wire therefore goes out when no `cacheProfiles` entry matches its model (`dependsOnLearning`) and the session's latest turn went to that model and asked for a TTL (`isKeepingWarm` on the engine). OpenCode sets the breakpoints on that wire itself, so the ping can still hit. On the OpenAI wires the plugin adds them, so a Claude ping it no longer rewrites would miss at the full price, and the check stands.

Any other ping that fails this check, and whose last message is the ping prompt, always ends the session's schedule. On a host that offers `response` it is answered locally like the other skipped pings. Otherwise it goes out as any request on that route does, and is charged if its usage can be read. That is the case on hosts before 2.4.4, and on every host when the request is on none of the three wires, since there is no stream to answer it with. For that check the hook also recognises the ping prompt in a Gemini body.

A ping that passes this check can still go to a model (provider ID or model ID) other than that of the session's latest primary or compaction turn (`isOtherModel` on the engine): the model was changed without a turn, or that turn was a compaction by an agent with its own model. Such a ping is `other-model`. It would do nothing for the cache being kept warm, so it is answered locally or sent under the same conditions as an unmanaged one, and the schedule stops until the next session turn. The shown expiry does not move.

### Reading a response

OpenCode calls the `http.response` hook (`src/middleware/response.ts`) with the response. A response to a request an earlier plugin answered passes through untouched (see above). A ping the request hook answered is recognised by its `x-cache-manager-skipped-ping` header, read only on a ping's response, or by the in-memory record when another plugin rebuilt the response without its headers; the hook reports the skip to the keepalive engine and reads, learns and charges nothing. The record is keyed on the answered request, which the host hands back to the response hook, and is read once, so it never applies to another request. For any other response the hook tees the body (`src/services/response-observer.ts`): OpenCode receives the response unchanged, and the plugin reads its own copy in the background. From that copy it parses token usage, the stop reason and the model the response names, with one parser set per wire (`src/services/usage*.ts`). It then:

- records which profile the named model belongs to, so the next request to that model is classified by it (`src/services/profile-store.ts`);
- drops a learned profile when a non-Anthropic provider answers a Messages request with 400 or 422;
- reports the usage to the keepalive engine.

A failure anywhere in this path is swallowed.

### Socket turns

OpenCode's built-in `openai` provider sends primary and compaction turns over a WebSocket by default (`"transport": "websocket"`). Titles and keepalive pings still go over HTTP. Three hooks handle the socket. They are registered only when the host offers them; a host without them sends socket turns as it built them.

1. `experimental.ws.handshake` (`src/middleware/ws-handshake.ts`) runs once per model call, before the first frame. It removes `x-cache-ttl` from the handshake headers and keeps the mode it names for the session's next frame.
2. `experimental.ws.send` (`src/middleware/ws-send.ts`) sees each frame the host sends. A `response.create` frame is the Responses create body, so the turn is classified by the same rules as a Responses request. A socket turn is never kept warm on an estimated lifetime. The mode is the handshake's, else the session's effective setting. For a GPT-5.6+ turn the frame gets the breakpoints of that mode (`src/services/socket-frame.ts`). A full frame is rewritten exactly as an HTTP request. A continuation frame (`previous_response_id`) carries only the new items: in `hybrid` it gets nothing, since the prefix breakpoint from the full frame is already in the server-side chain; in `1h` its last input text gets the 12h breakpoint; in `5m` nothing changes. `prompt_cache_options` is never added. The frame is written back only if it changed. The hook then tells the keepalive engine a turn went out, with the mode the frame actually got: a frame left unchanged (after a back-off, or when the rewrite failed) counts as `5m`, OpenAI's automatic cache, except a `hybrid` continuation sent before any back-off, whose chain keeps the breakpoint of its full frame.
3. `experimental.ws.receive` (`src/middleware/ws-receive.ts`) reads each server event and never changes it. It counts the output items of a primary or compaction turn; a title call on the same session leaves that turn alone. On `response.completed` or `response.incomplete` it parses the usage and the model the response names, learns the profile from that model and reports the usage to the engine. On `error` or `response.failed` it reports a failed turn.

With `openaiCompatible` off, the send and receive hooks do nothing and the provider transform changes nothing, so `websocket: false` has no effect; the handshake hook still removes `x-cache-ttl`. Every hook swallows its own errors, and a frame that fails to parse or rewrite goes out as the host built it.

If OpenAI rejects a frame over the cache fields (an `error` or `response.failed` whose message names `prompt_cache_breakpoint` or `prompt_cache_options`) on a turn the plugin rewrote, that turn fails once. The plugin then stops adding breakpoints to socket frames until OpenCode restarts, and writes one warning to the console. The flag is shared by every plugin instance in the process, so a plugin reload keeps it. Usage, the sidebar and keepalive keep working, and HTTP turns are unaffected.

A mode change in the middle of a chain applies from the next frame. The sentinel is removed before the host decides whether a turn needs a new socket, so the change does not open one, and the next frame is still a continuation. Switching to `hybrid` adds no prefix breakpoint until the next full frame, which comes with a new socket (at the latest after OpenAI's 60-minute connection limit). Switching to `5m` leaves earlier 12h breakpoints in the server-side chain, which costs nothing more.

Keepalive pings for a socket session go over HTTP, through the `http.request` hook, and are aligned with the session's turns. `src/services/socket-turns.ts` keeps, per session in memory, the chain's full input as the plugin sent it, with a placeholder for each of the server's output items. A full frame starts the record; a continuation of the recorded response extends it; a continuation of any other response leaves it as it was and drops the session's last request messages, so a ping never aligns with an older prefix. The placeholders follow the host's own continuation baseline: one per item in `response.completed`'s `response.output`, or, when that list is empty, one per `response.output_item.done`. A turn that carries a `compaction_trigger` item doesn't extend the record, since the host follows it with a full frame. After each send the record becomes the session's last request messages, keeping only its latest breakpoint, since an HTTP primary carries at most one. When the ping is aligned, a placeholder keeps the ping's own item at that position. A child session's turns, like its HTTP turns, keep no record and no messages. The record is dropped with those messages whenever the keepalive engine releases them: when the cache expires, keepalive is turned off, a ping misses, a ping is [unmanaged](#unmanaged-pings) or `other-model`, the pings run out, or the session turns out to be a child. Later continuation turns on the same socket then don't extend it, so pings go out without the copied breakpoint until the next full frame. Against OpenAI such pings still read the cache the socket turns wrote. Each send and each drop also forgets any turn, in any session, that has been in flight for over an hour without a terminal event (an aborted turn or a dropped socket). Known limitation: deleting a session releases none of this. Its messages, record and pending turn stay in memory until the keepalive engine releases them as above, or the plugin stops.

### Keeping a cache warm

The keepalive engine (`src/services/keepalive-engine.ts`) keeps one schedule per session. After a request whose response showed cache activity, or any successful kept-warm turn that reported usage, it sets a timer for shortly before the cache expires. When the timer fires, it asks the host for a transient generation on that session with a fixed prompt (`ctx.session.generate`); the host builds and sends that request, so it passes through both hooks like any other. A ping that reads at least 90% of the context from cache is a hit and the next ping is scheduled; anything less stops keepalive for the session until its next session turn (primary or compaction). Before scheduling, a successful primary or compaction response that explicitly reports its cache write count must show reads plus writes covering at least that same 90%; otherwise the schedule and stored record are removed and the snapshot reports `insufficient-cache`. The check does not apply to kept-warm models or responses that omit the write count.

Only a session turn restores the ping budget, clears a miss and ends a tool wait. A `generate` call the plugin did not make (OpenCode's own `warming` sends one) can read the session's cached prefix, so it moves the expiry and the next ping. `pingsUsed`, the last ping's outcome and a `missed`, `exhausted` or `busy` stop stay. The call also drops a pending retry of a failed ping, which was timed for the old expiry. If the call succeeds, the next ping goes out at the usual offset from it. If it fails, the expiry goes back to the last confirmed request, and a ping already due from there goes out at once, within `maxPings`.

The engine ignores titles, request and response, on every profile. OpenCode builds a title from the title agent's own system prompt and one user message that quotes the conversation, so it never reads the session's cached prefix.

A `generate` call that the `openai` profile sent with caching off touches no cache, so the engine hears of neither the request nor its response. The request hook decides this from the body as it goes out (explicit mode and no breakpoint), so a call whose rewrite failed still counts, and hands the request to the response hook in a set they share. The response is still used to learn the model's profile. A plugin registered later that replaces `evt.request` hides the mark, and the response is then reported although its request was not. An ok answer never moves the expiry back, so what a ping hit gained stays.

A `generate` call is told from a ping by timing alone: while the plugin's own ping is pending on a session, any other `generate` sent there is taken for that ping, and so is the answer to one sent earlier with caching on. On GPT-5.6+ a call sent then goes out with caching on. Its messages are aligned with the session's last turn, and its usage is judged as the ping's result. Requiring the ping prompt instead would miss the plugin's own pings when another plugin edits the last message. The request hook makes this check before it has read the whole request, so a call can also be reported as another caller's just after a ping fired. The anchor is then the call's, and the ping still counts but its result is ignored, since its hit would move the anchor back.

OpenCode sends only primary turns and compactions over the WebSocket. If a `generate` call went there, its frame would go out unchanged, with caching on, and would be reported.

A kept-warm model's TTL is the lifetime from its `cacheProfiles` entry or the Savant default, marked `estimated`, whatever the mode, and its session is never split. A response that reports a TTL replaces it with a `detected` one, and the rules below apply. An estimate is dropped on the next session turn that asks for a TTL, and a requested TTL gives way to an estimate.

The engine schedules on the TTL the response says it was granted (the shortest TTL with a write, across the Claude and GPT breakdowns). In `1h` mode on GPT (requested 12h) the 30m write is the tail after the last breakpoint, so a 30m write still gives 12h when the response also wrote at 12h or the session already holds a detected 12h, as long as the context minus the 30m write is at least `HIT_RATIO` of the context (the test a 10-hour ping is scored by); otherwise it gives 30m. A granted TTL is taken from the response whatever family was requested, since a router alias classified as Claude can be answered by GPT, and the GPT breakdown then describes the cache that exists. Without a breakdown the engine uses the requested TTL until a response reports one; after that a detected TTL holds through responses without a breakdown and through reads. A detected TTL is dropped when the next session turn (primary or compaction) switches model (provider ID or model ID), or when its requested TTL belongs to the other provider family (5m/1h or 30m/12h) than the previous requested TTL (the detected TTL when there was none, after an observed-only turn or an `unmanaged` response). The family is compared with the previous requested TTL, not with the detected one, because of the router alias: it keeps requesting a Claude TTL while GPT answers, and the GPT TTL it detected must survive the next turn. On a drop the engine shows and schedules on the requested TTL until a response reports a breakdown. Title and other one-off calls do not drop it.

A ping is never sent later than `expiresAt - EXPIRY_MARGIN_MS`. The engine checks that when its timer fires and, on hosts from 2.4.4, again when the ping's HTTP request is built, since the host can retry a ping long after it fired. A ping found too late at that point is answered locally and ends the stretch as `too-late`: it counts neither as failed nor as a charged ping, and it is refunded from `pingsUsed` unless an earlier attempt of it was sent. A ping overtaken by a session turn is answered locally too and changes nothing, since the turn already reset the schedule; so does a late ping whose skip is reported after a session turn went out. Older hosts send both kinds as before.

An [unmanaged ping](#unmanaged-pings) ends the schedule as `implicit`: the engine drops the session's requested TTL and its stored record, and the next session turn that asks for a TTL starts a new schedule. If a session turn has gone out since the ping fired, the schedule belongs to that turn and stays. A ping answered locally counts neither as failed nor as charged and is refunded like a late one; one that was sent is not refunded. The request hook ends the schedule and the response hook then reports the same skip, which changes nothing more.

An `other-model` ping ends the schedule in the same way, but as `other-model`: the session keeps its requested TTL, and only the next session turn starts a new schedule. A settings change or a title call does not.

When a ping's first attempt fails and the host's own retry of it (a request whose last message is the ping prompt) is answered before any session turn and while the engine has not sent its own retry (which waits while the first ping call is still pending), that retry is judged like the ping itself: a hit anchors the expiry at the retry's send time and cancels the engine's retry.

The engine never pings a child session, a session below `minContextTokens`, a session waiting on a tool call, or a session that has used `maxPings` pings since its last session turn. A failed real request moves the expiry back to the last confirmed one. While the latest request failed and the session's current model (provider ID or model ID) differs from the model of the last primary or compaction response answered ok, the engine skips the session as `no-cache-seen` and arms no ping, since the ping would go to the new model's cold cache. The next session turn sent clears that, so a failure back on the confirmed model falls back and pings as before; a title or other one-off call answered ok does not. The first ok response on a model other than the last confirmed one decides on its own whether cache activity has been seen, so a route that never caches does not inherit the previous model's; on a kept-warm model that response counts as cached. [The README](../README.md#keepalive) has the full rules.

Each armed session has a record in plugin storage, so a schedule survives a plugin reload or a restart (`src/services/keepalive-store.ts`). A record names the process and directory that wrote it, and only that owner, or its directory's next process once the owner has exited, resumes it. A session a running process has armed is therefore not resumed by another one. If both processes send turns for it, each keeps its own schedule and pings it. A record that has expired is removed.

At startup the owner checks each record against the current config (`resumeUnderConfig` in `src/services/classify.ts`). The record of a Claude or GPT-5.6+ session is removed when the first `cacheProfiles` entry that matches its model is `"implicit"`. One on an Anthropic provider ID resumes whatever the entries say, since that provider ignores the entries on the Messages wire and the record does not name its wire. For the same reason `openaiCompatible` is not checked. If a session resumes that the plugin no longer manages, its first ping ends the schedule, except on the Messages wire after an `"anthropic"` entry was removed, where that ping is sent and judged (see [Unmanaged pings](#unmanaged-pings)).

When a session's latest turn was on a kept-warm model, its record also says what keeps the model warm (a `keepWarm` entry or the Savant default) and on which wire. Such a record follows its own rules:

- On an OpenAI wire it resumes only with `openaiCompatible` on.
- A `cacheProfiles` entry that matches its model decides first: it resumes on a `keepWarm` entry and is removed on any other.
- With no matching entry it resumes on the Savant default if that kept it warm, or if it is on Chat Completions and its model ID is a Savant name. Any other record is removed.
- An `estimated` TTL moves to the current lifetime, and the record is removed if it has expired on that one. A `detected` TTL stays.

A record this changes is stored again, so the next restart starts from the current lifetime. The record holds the OpenCode model ID, not the name sent upstream. A Savant session under another name that an entry kept warm is therefore dropped at the reload that removes the entry, and is kept warm again from its next turn on Chat Completions only, the one wire the Savant default covers.

### Changing settings

Settings are layered: built-in defaults, plugin options, a stored global value, a stored per-session value (`src/services/settings-store.ts`). They change in two ways:

- `/cache-manager` with a typed argument. The TUI registers the slash command and sends the change over RPC. The server part registers the same command, so typed arguments also work headless (`src/controllers/command.ts`).
- The picker, which `/cache-manager` opens when it has no argument. It calls `setSession`, `setGlobal` or `resetSession` over RPC.

Every change is validated, stored, applied to the keepalive schedule and announced with a `settings.updated` event.

`websocket` is global only: the picker shows it in the Global section only, a typed `/cache-manager websocket on|off` writes the global layer, and `setSession` rejects a patch that holds it. When it is written, the server part re-reads the stored global settings and calls `ctx.provider.reload()` unless the provider transform last ran with that same value. Another instance may have stored the value already, so the comparison is with what this instance's providers were built with, not with the stored value. The reload re-runs the plugin's provider transform (`src/server.ts`, `src/services/transport.ts`): with `websocket` off, every provider whose `settings.transport` is `"websocket"` and that has a model the `openai` profile manages, by name or by a `cacheProfiles` entry, is switched to `"http"`. Learned profiles don't count. Models are matched by their key in the provider's model list, not by the upstream model ID it maps to: an alias key such as `fast` that points at `gpt-5.6` doesn't switch its provider unless a `cacheProfiles` entry maps the alias to `openai`. If the transform throws, the providers stay as built; a host that rejects the transform's registration still runs every other part. If re-reading the settings or the reload throws, the setting stays stored, a warning goes to the console and the change is still announced. With `websocket` on, or with `openaiCompatible` off, the transform changes nothing, so the next turn uses the socket again. The switch applies to running sessions from their next turn, with no restart. An agent whose own `request.settings` set `"transport": "websocket"` keeps the socket.

OpenCode runs one plugin instance per directory, and each instance keeps the global settings it loaded. The TUI sends every global change (any field, not only `websocket`) to the instance serving the current session, or to the default instance outside a session (`src/ui/located-rpc.ts`); a typed `websocket on|off` works without an open session. Instances in other directories pick it up on their next reload or restart. Before writing, an instance re-reads the stored global settings and merges the change into them, so a change another instance stored is kept. Writes within one instance run one at a time, so two overlapping changes both land.

### Showing the sidebar

The TUI subscribes to `keepalive.updated` events and also fetches snapshots with `getKeepalive` (`src/ui/snapshot-feed.ts`), then formats them (`src/ui/sidebar-lines.ts`). A Claude Agent session never reaches the HTTP hooks, so for those the sidebar reads token counts from the host's own session data (`src/ui/claude-agent.ts`).

### Counting savings

The engine tells the savings ledger about each ping and each idle stretch a ping rescued (`src/services/savings-ledger.ts`). A stretch counts as rescued only when the session returns on the model that was pinged (same provider ID and model ID). A ping answered by a model other than that of the latest turn is charged, but neither moves the expiry nor counts as a hit. The ledger prices them from OpenCode's model catalog (`src/services/model-prices.ts`) and stores totals per session, with a part for each model. With `modelsDevPrices` on, a model the catalog has no price for is looked up in a copy of the models.dev list, fetched at most once a day (`src/services/models-dev.ts`). This is the only network request the plugin makes itself.

### Starting and stopping

At setup the server part loads settings and learned profiles, registers the RPC handlers, the command, the provider transform, the two HTTP hooks and the three WebSocket hooks, removes stored entries of sessions that were deleted while it was not running, and resumes the keepalive records it owns. On disposal it cancels every timer and drops the in-memory messages and socket records.

## External interfaces

### Package entry points

| Export             | Resolves to     | What it is                                                                                                                       |
| ------------------ | --------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `.` and `./server` | `src/server.ts` | The server plugin, a `Plugin.define` default export OpenCode loads                                                               |
| `./tui`            | `src/tui.ts`    | The TUI plugin, a `Plugin.define` default export OpenCode loads                                                                  |
| `./rpc`            | `src/rpc.ts`    | The RPC contract `CacheTtlRpc` and the client types `CacheTtlRpcClient`, `RawCacheTtlRpcClient`, `RpcCallOptions`, `RpcLocation` |
| `./package.json`   | `package.json`  | The manifest                                                                                                                     |

### Plugin options

The plugin reads its options once at startup from its entry in `opencode.jsonc`: `defaultMode`, `keepalive.enabled`, `keepalive.maxPings`, `keepalive.minContextTokens`, `savings`, `websocket`, `modelsDevPrices`, `openaiCompatible`, `respectOpenCodeTtl`, `cacheProfiles`, `debug`. A `cacheProfiles` value is `"anthropic"`, `"openai"`, `"implicit"` or `{ "keepWarm": "5m" | "30m" | "1h" | "12h" }`. [The README](../README.md#settings) documents each one. An invalid value is ignored and the default applies.

### The `/cache-manager` command

Input is the argument text: nothing, `5m`, `1h`, `hybrid`, `keepalive on|off`, `pings <0-100>`, `min <tokens>` (`50000` or `50k`), `savings on|off`, `websocket on|off`, `status`, `reset`. Every argument but `websocket` edits the current session; `websocket` edits the global settings, and the reply says so. With no argument the TUI opens the picker; the server-side command, which is the one that runs headless, toggles the session between `5m` and `1h`. Output is a toast in the TUI and a synthetic message in the session when headless. An argument that doesn't parse changes nothing and prints the list of valid ones. See [Usage](../README.md#usage).

### The `x-cache-ttl` request header

A model variant can carry `x-cache-ttl` with a TTL mode. The plugin reads it, applies that mode to the request it is on, and removes it before the request leaves. On the built-in `openai` provider's WebSocket turns the handshake hook removes it from the handshake and the mode applies to the next frame of that session. See [Per-model override](../README.md#per-model-override).

### The `http.request` `response` field

From `@opencode/plugin` 2.4.4 the `http.request` event carries a `response` field, `undefined` until a hook sets it; the host then returns that response instead of sending the request. The plugin reads it to leave alone a request another plugin answered, and sets it for a skipped keepalive ping. A host before 2.4.4 has no such field, so nothing is answered locally and every ping is sent. An unmanaged or `other-model` ping still ends its schedule there, so one is sent instead of up to `maxPings`.

### The `x-cache-manager-skipped-ping` response header

Set by the plugin on the local answer to a skipped ping, with the value `overtaken`, `too-late`, `unmanaged` or `other-model`, and read by its own `http.response` hook, only on the response to a ping. It never reaches a provider, because the request it answers is never sent.

### RPC

The contract ID is `opencode-cache-manager`. Inputs and outputs are validated by OpenCode against the JSON schemas in `src/rpc.ts`.

| Method         | Input                  | Output                                                                                                          |
| -------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------- |
| `getSettings`  | `{ sessionID? }`       | `{ global, session }`: the effective global settings and the session's overrides                                |
| `setGlobal`    | `{ patch }`            | `{}`; a patch with `websocket` also reloads the providers if they were built with another value                 |
| `setSession`   | `{ sessionID, patch }` | `{}`                                                                                                            |
| `resetSession` | `{ sessionID }`        | `{}`                                                                                                            |
| `getKeepalive` | `{ sessionID }`        | A keepalive snapshot: TTL, expiry, next ping, pings used, last cache read, savings, the current model's savings |

A `patch` may hold `mode` (`5m`, `1h`, `hybrid`), `keepalive`, `maxPings` (0 to 100), `minContextTokens`, `savings` and, for `setGlobal` only, `websocket`. A patch with any other field is rejected, and so is a `setSession` patch with `websocket`. A snapshot's `ttlSource` is `detected`, `requested`, `estimated` or `null`. The `global` that `getSettings` returns always includes `websocket`.

The exported `CacheTtlRpcClient.setGlobal` type takes an optional `sessionID`. It only picks the plugin instance to call and is not sent: the method's input schema allows `patch` alone.

| Event               | Payload                                                     |
| ------------------- | ----------------------------------------------------------- |
| `settings.updated`  | `{ sessionID }`, `null` for a global change                 |
| `keepalive.updated` | A keepalive snapshot, the same shape `getKeepalive` returns |

### Requests to model providers

OpenCode sends every provider request. The plugin changes a request before it leaves, and only for a model a profile manages: `cache_control` TTLs and breakpoints and the `anthropic-beta` header for Claude, `prompt_cache_breakpoint` and `prompt_cache_options` for GPT-5.6+. A WebSocket `response.create` frame of a GPT-5.6+ turn can get `prompt_cache_breakpoint` and nothing else. [SUPPORTED_PROVIDERS.md](SUPPORTED_PROVIDERS.md) lists what is sent on each endpoint. A kept-warm model gets no cache field or beta header; it does get pings. A keepalive ping is a request OpenCode builds from the session's context and the prompt `Do not perform any work and do not use tools. Reply with exactly: OK`.

From a response or a socket event it reads the usage block, the stop or finish reason, and the model and provider names, and it leaves the response as it was.

### Provider transport

With `websocket` off and `openaiCompatible` on, the plugin's `ctx.provider.transform` sets `settings.transport` to `"http"` on providers that use the WebSocket and have a model the `openai` profile manages (see [Changing settings](#changing-settings)). It changes no other provider setting and never sets `"websocket"`.

### Plugin storage

| Key                     | Value                                                                                               |
| ----------------------- | --------------------------------------------------------------------------------------------------- |
| `global`                | The stored global settings, `websocket` included                                                    |
| `session/<sessionID>`   | A session's setting overrides                                                                       |
| `learned-models`        | A map from `<providerID>/<modelID>` to the profile a response revealed                              |
| `keepalive/<sessionID>` | An armed session's schedule: TTL, its source, what keeps its model warm, last request, pings, owner |
| `ledger/<sessionID>`    | A session's savings totals, and each model's part of them under `<providerID>/<modelID>`            |
| `models-dev`            | The cached price list, when `modelsDevPrices` is on                                                 |

`mode` is a legacy key that is still read. Every value is validated when it is read, and a malformed one is ignored or removed. No prompt or response content is stored.

### models.dev

With `modelsDevPrices` on, the plugin sends one `GET https://models.dev/api.json` at most once a day, with a 10-second timeout. The request carries no data about the user. Only prices are kept from the response.

### The debug log

With `debug` on, the plugin appends one JSON object per line to a local file created with mode `0600`. [CONTRIBUTING.md](CONTRIBUTING.md#debug-log) says what it holds.

### Console

The plugin writes one warning line, `[opencode-cache-manager] cache rewrite failed, request sent unchanged:` (or `frame sent unchanged:` on a socket frame), when a rewrite throws, and `[opencode-cache-manager] OpenAI rejected the cache breakpoint on a WebSocket turn; …` when socket frames stop getting breakpoints, and `[opencode-cache-manager] provider reload failed:` when re-reading the settings or `ctx.provider.reload()` throws after a `websocket` change.
