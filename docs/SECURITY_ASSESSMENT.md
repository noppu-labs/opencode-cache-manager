# Security assessment

This page lists what could go wrong in opencode-cache-manager, how likely and how costly each problem is, and what the code does about it. It was last reviewed for version 1.1.1. A change to a hook, a parser, the keepalive rules, storage or the release pipeline should update it. [ARCHITECTURE.md](ARCHITECTURE.md) describes the actors and interfaces named here.

To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## What is worth protecting

- The user's API key. Every model request carries it in a header, and the plugin handles the request object before OpenCode sends it.
- The conversation in each request body and the model's reply in each response body.
- The user's money. A keepalive ping is a paid provider request, and a rewrite decides what the provider charges for a cache write.
- The user's turn, because a request the provider rejects fails their prompt.
- The published package, because a tampered release would run inside every user's OpenCode.

## Trust boundaries

- The plugin runs inside the OpenCode process with that process's rights. It trusts the host's hook events, session API, model catalog and storage API.
- Other plugins run in the same process with the same rights, so nothing here guards against a hostile one. Risk 3 covers plugins that answer or change the same requests.
- Provider and proxy responses are untrusted input. Proxies in particular answer in shapes the official APIs never produce.
- Plugin storage is shared by every OpenCode process on the machine and can be written by anything running as the user, so stored values are treated as untrusted when read.
- Plugin options, command arguments and RPC inputs come from the user or from another local plugin and are validated before use.
- The models.dev response is untrusted input.

## Risks

### 1. A request is sent somewhere it wasn't addressed, or carries something it shouldn't

Impact: high. Likelihood: low.

The rewrite builds each new request from the original's URL, method and headers. It never changes the destination and adds no header beyond `anthropic-beta`. It removes the plugin's own `x-cache-ttl` header, and `content-length` when a ping's body is replaced. On a WebSocket turn the plugin deletes `x-cache-ttl` from the handshake headers, so the mode string a model variant set doesn't reach the provider; the URL and every other header stay as the host built them. It changes a socket frame only for a turn the `openai` profile manages, and only its `prompt_cache_breakpoint` fields, as on HTTP: it adds one or removes those already there, and turns a plain string that has to carry one into a text part. Server events are read and never changed. The provider transform changes one provider setting, `transport`, only from `"websocket"` to `"http"`, only while the `websocket` setting is off and `openaiCompatible` is on, and only for a provider with a model the `openai` profile manages. The destination and the credentials stay the provider's. A keepalive ping reuses the messages of the same session's last agent request, looked up by session ID and held in memory only. OpenCode sends it to that session's model. If only one of the two is on a kept-warm model, the ping keeps its own messages, so a ping to a kept-warm model never carries fields written for Claude or GPT. The plugin makes one network request of its own, an opt-in `GET` to models.dev that carries no user data.

What remains: on hosts before 2.4.4, if a session's model is changed between Claude and GPT-5.6+ without a turn, the next ping carries the previous model's cache fields to the new one. The fields hold only a cache type, mode and lifetime. The ping can fail or miss, but no turn of the user's is affected. On hosts from 2.4.4 that ping is answered locally instead of sent.

### 2. Keepalive spends more than the user expects

Impact: medium (money). Likelihood: medium, because it depends on how the user works.

Pings are bounded by `maxPings` per idle stretch (5 by default, 100 at most; a larger value is not accepted from the options, the picker, the command, RPC or storage). Only a prompt, a tool-loop request or a compaction ends the stretch: a title or a `generate` call from OpenCode or another plugin does not restore the pings, so a caller that repeats such calls can't keep the plugin pinging. A primary or compaction response that reports cache writes but covers less than 90% of its context in reads and writes prevents a ping altogether (except on kept-warm models); this avoids paying for a predictable miss. A ping that reads less than 90% of the context from cache stops keepalive for the session until its next prompt, tool-loop request or compaction, so a provider that ignores the cache can't become a stream of paid requests. A ping is never sent after the cache would already have expired (for a kept-warm model, after its estimated lifetime). On hosts from 2.4.4 this is checked again when the ping's HTTP request is built, so a ping the host retries past the margin after a 429 or 529 is answered locally instead of paying a full write of a lapsed cache. Older hosts still send that retry. A ping that would go to a model the plugin does not keep warm, because the session's model or the plugin's options changed, or to a model other than that of the session's latest turn or compaction, ends the schedule, and on hosts from 2.4.4 it is answered locally instead of sent. The exceptions are listed below. Child sessions, small contexts and sessions waiting on a tool are skipped. After a model switch, a failed first turn on the new model, or an ok one that shows no cache activity on a model that isn't kept warm, arms no ping, since falling back to the previous model's confirmed turn would send the ping to the new model's cold cache and pay the whole context. Each stored schedule has one owning process, and no other running process resumes it. After a restart or reload, a stored session is not resumed when `cacheProfiles` now sets its model to `implicit`, or when nothing keeps a kept-warm model warm any more.

SubQ Savant on Chat Completions is kept warm by default, so existing Savant users start sending paid pings without changing anything. Other models join only through a `keepWarm` entry. The same limits bound these pings: 50,000 tokens of context at least by default, 5 per idle stretch by default and a stop after a miss. A turn counts as cached without the response showing it, so a provider that did not cache costs one full-price ping per idle stretch. `"subq-savant": "implicit"` in `cacheProfiles` turns the default off (the pattern must match the user's own `<providerID>/<modelID>`). Nothing new is sent in request bodies or headers.

What remains: pings for a session the user never returns to are pure cost, and running this plugin together with OpenCode's own `warming` option (or `cache.warming` on a provider or model) costs more than either alone. The plugin stays within `maxPings`, but each of its pings restarts OpenCode's warming window (30 minutes by default), which the plugin does not control, so the session is pinged for far longer. On GPT-5.6+ the plugin sends OpenCode's warming requests with caching off, even with keepalive off, so they are paid for and keep nothing warm. The README states all three. These known cases can cost more pings:

- A session that sent turns from two running OpenCode processes is pinged by each of them, because each keeps its own schedule. Each stays within `maxPings`.
- A ping to a model the plugin does not keep warm is sent once, and billed at up to the full input price, when it can't be answered locally: on hosts before 2.4.4, and on any host when the model uses an API other than the three wires, such as Gemini's. It ends the schedule, so no second one follows. The savings figures leave it out when the plugin does not read that model's responses. On hosts before 2.4.4, an Anthropic provider ID on an OpenAI wire with `openaiCompatible` off can cost one such ping per idle stretch, because its turns still start a schedule.
- On hosts before 2.4.4 a ping to a managed model other than that of the session's latest turn or compaction is also sent once. On Claude and GPT-5.6+ it is billed at up to the price of a full cache write (2x the input price on Claude, 2.5x on GPT-5.6+), and on a kept-warm model, whose requests are not rewritten, at up to the full input price. It ends the schedule too, and the savings figures include its cost.
- A stored session on the Messages wire that was managed only through an `"anthropic"` entry in `cacheProfiles` resumes after that entry is removed, and is pinged until its next turn or a miss. So is a session on that wire whose model the plugin knew as Claude only from its responses, after a rejected request or another model's name in a response changes that. Its cache can still be warm, so the ping is sent and a miss ends the schedule.

### 3. A local answer reaches the wrong caller, or is misread

Impact: low to medium (a wrong reply to a `generate` call, or keepalive stopping early). Likelihood: low.

On hosts from 2.4.4 the request hook answers an overtaken, late, unmanaged or `other-model` keepalive ping itself (see [ARCHITECTURE.md](ARCHITECTURE.md#rewriting-a-request)), and only a request whose last message is exactly the ping prompt. Any failure while building the answer sends the ping. A request an earlier plugin has already answered is left alone by both hooks.

The response hook trusts the `x-cache-manager-skipped-ping` header only on the response to a `generate` call of a session whose ping is pending; on any other response it is ignored and the response is observed as usual. The header alone is enough: the hook does not check that this plugin answered the request. A provider or proxy, or another plugin's `http.response` hook, could therefore set it on the response to a ping that was sent. A forged `too-late`, `unmanaged` or `other-model` ends keepalive for the session until its next request (for `other-model`, its next turn), and a forged `overtaken` makes the ping count as failed. Either way the cost of that ping is missing from the savings figures. No turn of the user's is affected. If another plugin rebuilds the answer without its headers, the in-memory record the request hook keeps still identifies it, so the zero-usage reply is not read as a miss. That record is keyed on the answered request and read once, only for that request's response, so neither a later ping nor another caller's `generate` response on the same session can take it.

What remains: both hooks recognise a request by its object, so a plugin that replaces the request object between the two hooks defeats that. A request an earlier plugin answered is then read as a normal response: an error counts as a failed request (a 400 or 422 on a non-Anthropic Messages request drops a learned profile) and a 2xx can move the expiry anchor or be judged as the ping. If that plugin also rebuilds one of this plugin's skipped-ping answers without its headers, the skip is hidden and the zero-usage reply is read as a missed ping, which stops keepalive for the session until its next turn or compaction. An answer from a plugin registered after this one is not detected either, and is read in the same way.

### 4. A rewrite makes the provider reject the user's request

Impact: medium (a failed turn). Likelihood: medium on proxies and router aliases.

`prompt_cache_breakpoint` and `prompt_cache_options` go only to a model the `openai` profile matched by name or by an explicit `cacheProfiles` entry; a profile learned from a response never widens that. The one exception, on hosts before 2.4.4, is a ping sent after the session's model was changed without a turn (risk 1), which can carry an earlier `prompt_cache_breakpoint`. On the Messages wire only known Anthropic provider IDs are trusted as Claude and every other provider is classified by model. A Messages request a non-Anthropic provider answers with 400 or 422 drops the learned profile. A rewrite that throws leaves the request as OpenCode built it; a ping keeps the messages it was aligned with. A kept-warm model's requests are never rewritten; only an `x-cache-ttl` header is removed. Socket frames follow the same rules and never get `prompt_cache_options`. If OpenAI rejects a socket frame over the cache fields, on a turn the plugin rewrote, the plugin stops adding breakpoints to socket frames until OpenCode restarts, so the rejection costs one turn.

What remains: a router alias that switches models runs one turn behind, so the first request after a switch can carry the previous model's fields. An `"openai"` entry in `cacheProfiles` for a model that does not accept these fields can make its requests fail until the entry is removed. The socket back-off is shared by every plugin instance in the process and survives a plugin reload, but it is kept in memory only, so each restart can fail one more socket turn if OpenAI keeps rejecting the field.

### 5. A malformed or hostile response breaks the plugin or the host

Impact: medium. Likelihood: medium, since proxies vary.

The response OpenCode receives is a pass-through of the original body; the plugin parses a separate copy in the background. WebSocket events are parsed from the frame text the host passes to the receive hook, which never changes the frame. Every step of that parsing is inside a `try`, the promises it returns never reject, and a value that fails a type check is treated as absent. The parsers, the rewrites and the input parsing are covered by fast-check property tests, 1,000 runs per property on each pull request and 10,000 weekly.

What remains: the background copy is read into memory in full, as the host's own copy is.

### 6. Tampered storage changes behaviour

Impact: low to medium. Likelihood: low; it needs code already running as the user.

Stored settings pass the same validation as typed ones. A keepalive record is checked field by field and dropped when malformed or expired, and a resumed schedule is still subject to every keepalive rule. The record of a kept-warm session is also checked against `cacheProfiles` and `openaiCompatible`, but when no entry matches its model, a record that says the model is Savant is believed. Any other record is checked against `cacheProfiles` only, and not at all on an Anthropic provider ID. A learned profile must be one of the three known IDs, or the older value `explicit`, which is read as `anthropic`, and a learned `openai` is never enough on its own to send OpenAI-only fields. Ledger totals must be finite, non-negative numbers, and a stored models.dev price passes the same check as a fetched one.

What remains: a writer can change the TTL mode, switch keepalive on or off and set its limits within the allowed ranges; turn `websocket` off, which moves providers with a model the `openai` profile manages to HTTP at the next plugin load; forge a keepalive record so a session's pings resume on a schedule of the writer's choosing; mark a model on a non-Anthropic provider as Claude, so its next request carries Claude's cache fields; and change the savings figures the sidebar shows.

### 7. The debug log exposes something sensitive

Impact: medium. Likelihood: low; the log is off unless the user turns it on.

Request bodies are never written, apart from `role` and `cache_control` values of up to 16 characters in the breakpoint survey. URLs are logged without their query string or user info. The log also holds session IDs, the project directory, provider and model IDs, token counts, and each response's status and content type. The model name and stop reason a response reports are logged too, capped at 128 characters, and so is the response ID of a WebSocket turn, without a cap. Response excerpts need the separate `bodies` flag and are capped at 600 characters from each end. Error messages need it too and are capped at 600 characters, with one exception: an error raised while the plugin switches a provider to HTTP is logged in full. That error comes from handling the host's provider list, not from a request or response. The file is created with mode `0600`.

What remains: a proxy that puts a key in the URL path will have it in the log, and `bodies` output can contain reply text. [CONTRIBUTING.md](CONTRIBUTING.md#debug-log) warns about both. A file that already exists at the path keeps its own permissions.

### 8. A wrong price from models.dev

Impact: low. Likelihood: low.

A price is used only for the dollar figures in the sidebar and has no effect on any request. Every price must be a finite, non-negative number and the input price must be above zero. Anthropic's or OpenAI's own listing is used first. Without one, a model whose listings disagree is not priced.

### 9. The release is tampered with

Impact: high. Likelihood: low.

The package has no runtime dependencies of its own. CI installs from the committed lockfile with lifecycle scripts off, and every GitHub Action is pinned to a commit. A ruleset on `main` requires a pull request, a code-owner review, signed commits and the CI check, and a ruleset on release tags blocks moving or deleting them. Publishing uses npm trusted publishing from `release.yml`, so the repository holds no npm token to steal. Each release carries npm provenance, a build provenance attestation and checksums, and the smoke test checks that the tarball holds exactly the tested sources. [SECURITY.md](../SECURITY.md#verifying-releases) shows how to verify a release.

What remains: whoever can merge to `main` controls the release, and that is one maintainer today (see [GOVERNANCE.md](GOVERNANCE.md)). As the organization's only admin, the maintainer can bypass both rulesets: their own pull requests merge without a second person's approval, and the tag ruleset does not bind them. The checks, the pull request history and the provenance records still apply to every release. The npm account that owns both packages is another way in: a version published from it by hand would not carry this repository's provenance.
