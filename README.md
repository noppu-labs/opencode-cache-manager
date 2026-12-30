# opencode-cache-manager

[![npm version](https://img.shields.io/npm/v/@noppu-labs/opencode-cache-manager?label=npm)](https://www.npmjs.com/package/@noppu-labs/opencode-cache-manager)
[![npm downloads](https://img.shields.io/npm/dm/@noppu-labs/opencode-cache-manager)](https://www.npmjs.com/package/@noppu-labs/opencode-cache-manager)
[![ci](https://github.com/noppu-labs/opencode-cache-manager/actions/workflows/ci.yml/badge.svg)](https://github.com/noppu-labs/opencode-cache-manager/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/@noppu-labs/opencode-cache-manager)](LICENSE)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/noppu-labs/opencode-cache-manager/badge)](https://scorecard.dev/viewer/?uri=github.com/noppu-labs/opencode-cache-manager)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/16186/badge)](https://www.bestpractices.dev/projects/16186)
[![OpenSSF Baseline](https://www.bestpractices.dev/projects/16186/baseline)](https://www.bestpractices.dev/projects/16186/baseline-2)

<p align="center">
  <img src="docs/images/social-preview.png" alt="Cache Manager, an OpenCode plugin: take control of your prompt cache. Pick a 5m, 1h or hybrid TTL per session, and keep idle caches warm with pings. A chart: after stepping away for 15 minutes, the default 5m cache has expired and the next prompt rewrites it at 1.25x; with keepalive, three pings keep it warm and the next prompt reads it at about 0.1x." width="800">
</p>

An [OpenCode](https://opencode.ai) plugin for managing your prompt cache. Keep the cache of idle sessions warm with hidden pings so they don't expire while you're away. The TUI gives you a way to visualise your cache state and savings from your cache keepalive runs. This plugin is highly configurable and especially tuned for Claude and OpenAI GPT-5.6+. It also keeps SubQ Savant, and other [automatically cached models you name](#keeping-automatically-cached-models-warm), warm.

Pick a cache TTL per session (5 minutes, 1 hour, or a hybrid of the two). Pings are timed to land just before it expires.

For a short overview with the install steps, see the [OpenCode Cache Manager page](https://toolkit.noppu.com/plugins/opencode-cache-manager) on Noppu Labs' AI Toolkit site.

<p align="center">
  <img src="docs/images/sidebar.svg" alt="The Cache section of the OpenCode sidebar: status warm, cached 92% · 141k / 153k, expires 14:52 (52m), ttl 1h (detected), next ping 14:42 (42m), pings 2/5 ✓ hit ($0.05), saved $0.42 · 2 rewrites, return 9× ping cost" width="420">
</p>

## Quickstart

```sh
opencode plugin add @noppu-labs/opencode-cache-manager
```

## Supported models

- It works with Claude and OpenAI models through their official API or through proxies such as OpenRouter or OmniRoute (via Anthropic Messages API or OpenAI-compatible endpoints).
- It can work with other models as long as they support Claude/OpenAI style of cache breakpoints, with some [additional configuration](#settings).
- SubQ Savant caches prompts automatically. On Chat Completions the plugin keeps it warm by default, on an [estimated lifetime](#keeping-automatically-cached-models-warm). You can opt other automatically cached models in the same way.
- For other models (e.g. older GPT, Gemini, or DeepSeek), the plugin shows how much of each prompt was cached and sends no pings, unless you opt the model in.

---

## Contents

- [Why](#why)
- [The three modes](#the-three-modes)
  - [Modes per provider](#modes-per-provider)
- [Supported providers and endpoints](#supported-providers-and-endpoints)
- [Install](#install)
- [Usage](#usage)
  - [Per-model override](#per-model-override)
  - [Proxies and other provider ids](#proxies-and-other-provider-ids)
- [Keepalive](#keepalive)
  - [Keeping automatically cached models warm](#keeping-automatically-cached-models-warm)
- [Settings](#settings)
- [Sidebar](#sidebar)
  - [Savings](#savings)
- [Contributing](#contributing)

## Why

OpenCode marks Claude's cache breakpoints on its own (tools, system prompt, the last message) and sends them at 5m unless you set `cache.ttl` on the provider or model in your config. That setting is one TTL for every session of the model: there is no per-session switch, no split between a long-lived prefix and a short-lived tail, and model variants can't change it. Step away for ten minutes on the default and your next prompt writes the whole context into the cache again at 1.25x the base input price (2x for the 1h cache) instead of reading it at about 0.1x. GPT-5.6+ is in the same position: OpenAI caches for 30 minutes on its own, and OpenCode only asks for longer when `cache.ttl` is set, for the whole model.

This plugin rewrites the outgoing request after OpenCode's own cache policy runs, so you can switch a session to the long-lived cache (1 hour on Claude, 12 hours on GPT-5.6+) without forking the provider package. Keepalive handles the other half: it sends a small ping shortly before the cache would expire, so the context is still cached when you come back.

Published to npm under two names with identical contents: `@noppu-labs/opencode-cache-manager` and `opencode-cache-manager`.

## The three modes

The modes are named after Claude's cache TTLs; [Modes per provider](#modes-per-provider) maps them onto OpenAI's. On Claude:

| Mode           | Tools + system | Messages     | Write cost       |
| -------------- | -------------- | ------------ | ---------------- |
| `5m` (default) | 5m ephemeral   | 5m ephemeral | 1.25x base input |
| `1h`           | 1h ephemeral   | 1h ephemeral | 2x base input    |
| `hybrid`       | 1h ephemeral   | 5m ephemeral | mixed            |

Reads cost about 0.1x base input in every mode. `hybrid` exists because Anthropic requires 1-hour breakpoints to come before any 5-minute ones in a request: the stable prefix (tools + system) gets the long TTL, and the message tail, which changes every turn, stays on the cheaper 5m write.

Requests in `1h` or `hybrid` mode also get the `anthropic-beta: extended-cache-ttl-2025-04-11` header merged in.

### Modes per provider

The same three modes drive both providers. OpenAI caches automatically for 30 minutes (written at 1.25x the input price) and offers 12 hours (2.5x) through a per-breakpoint `ttl`:

| Mode     | Claude                                       | OpenAI GPT-5.6+                                                                                                                                                                                                                                                         |
| -------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `5m`     | 5m breakpoints on tools, system and messages | Automatic 30m cache; nothing added to the request                                                                                                                                                                                                                       |
| `1h`     | 1h breakpoints everywhere                    | A 12h breakpoint on the last message or tool output                                                                                                                                                                                                                     |
| `hybrid` | 1h on tools + system, 5m on messages         | A 12h breakpoint at the end of the system prompt (on the Responses API before OpenCode 2.3.2, where the system prompt is the `instructions` string, on the first input item, which covers `instructions` and tools too); the message tail keeps the automatic 30m cache |

One-off requests (titles and other one-off generate calls) also stop paying for cache writes on OpenAI models: the plugin sends them with caching turned off. Keepalive pings follow the shortest-lived part of the cache: every 25 minutes in `5m` and `hybrid` (the 30m cache and the 30m tail), every 10 hours in `1h`. A reported TTL breakdown can change that schedule, see [Detected TTL](#keepalive).

## Supported providers and endpoints

The plugin handles the Anthropic Messages API (`POST …/messages`), OpenAI Chat Completions (`POST …/chat/completions`) and the OpenAI Responses API (`POST …/responses`). Claude models get the full treatment on the first two (on `/responses` they are only observed), and GPT-5.6+ on the last two. Other models (older GPT, DeepSeek, Gemini, …) manage their own cache, so the plugin never rewrites their requests. It only shows how much of each prompt was cached, except for the [models it keeps warm](#keeping-automatically-cached-models-warm).

OpenCode's built-in `openai` provider sends your prompts over a WebSocket by default. The plugin manages those turns too, and the `websocket` setting switches them to HTTP if you need to ([details](docs/SUPPORTED_PROVIDERS.md#native-openai-provider-and-the-websocket)).

[docs/SUPPORTED_PROVIDERS.md](docs/SUPPORTED_PROVIDERS.md) covers what the plugin does on each wire, how it decides a model is Claude, the example provider configs, and how each provider caches, with links to their docs.

## Install

Requires OpenCode V2 2.0.22 or later. Tested with OpenCode 2.6.7.

### Via CLI

```sh
opencode plugin add @noppu-labs/opencode-cache-manager
```

### Manually registered

Add the package to the `plugins` array in `~/.config/opencode/opencode.jsonc`. OpenCode installs it at startup:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "@noppu-labs/opencode-cache-manager",
    // or: "opencode-cache-manager" -- same package, unscoped name
  ],
}
```

### From clone

To run from a local clone, see [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md). Upgrading? See [docs/UPGRADE.md](docs/UPGRADE.md) for what to do and [CHANGELOG.md](CHANGELOG.md) for what changed in each release.

### Optional: one source of cache info

Since OpenCode 2.6.0 the sidebar's own Context section also shows a `% cached` line, next to this plugin's Cache section. Both read the same usage from the last response, but OpenCode rounds to the nearest percent while the plugin rounds down, so they can differ by one (`99% cached` against `98% · 48.4k / 49k`). To see only the plugin's figure, turn off OpenCode's built-in Context section in `~/.config/opencode/tui.json`:

```json
{
  "plugin": ["-opencode.sidebar.context"]
}
```

This hides the whole Context section, including its token count, `% used` and `$ spent` lines. The prompt footer still shows context use and cost. Remove the entry to bring the section back.

## Usage

Run `/cache-manager` in the TUI. It's also in the palette as "Cache Manager".

With no argument it opens a picker with a Session section (only shown inside a session) and a Global section:

<p align="center">
  <img src="docs/images/picker.svg" alt="The Cache Manager picker: a Session section with TTL mode 5m · global, Keepalive on · global, Pings per idle 5 · global, Min context 50k · global, Savings on · global and Reset session to global; a Global section with TTL mode 5m, Keepalive on, Pings per idle 5, Min context 50k, Savings on, WebSocket on" width="640">
</p>

Session rows that show `· global` inherit the global value; a row without it has a session override. Picking a row opens a list of values, and the numeric settings also offer "Custom…" for a typed value.

With an argument, the command edits the **current session only**, except `websocket`, which is a global setting:

```
/cache-manager 5m                -> session TTL mode 5m
/cache-manager 1h                -> session TTL mode 1h
/cache-manager hybrid            -> session TTL mode hybrid
/cache-manager keepalive on|off  -> turn keepalive on or off for this session
/cache-manager pings 3           -> at most 3 pings per idle stretch (0-100)
/cache-manager min 50k           -> minimum context size to ping (50000 or 50k)
/cache-manager savings on|off    -> show or hide the savings rows for this session
/cache-manager websocket on|off  -> keep or leave the native openai WebSocket (all sessions)
/cache-manager reset             -> drop the session's overrides
/cache-manager status            -> toast with the session's effective settings
```

Typed arguments need an open session, except `websocket`, the one typed argument that works without one. Global settings are changed from the picker's Global section or in the plugin options (see [Settings](#settings)), and `websocket` also by typing it. Session overrides and global settings persist in plugin storage across restarts.

The server side registers the same command, so explicit arguments also work headless; the reply is posted as a synthetic message instead of a toast. With no argument the server-side command toggles the session's TTL mode between `5m` and `1h`.

### Per-model override

Model variants can force a TTL regardless of the session or global mode, via the `x-cache-ttl` sentinel header:

```jsonc
"variants": [
  { "id": "high",   "settings": { "reasoningEffort": "high" } },
  { "id": "high-1h", "settings": { "reasoningEffort": "high" }, "headers": { "x-cache-ttl": "1h" } }
]
```

The plugin reads the header before the request goes out, applies that TTL, and strips the header. The [example configs](docs/SUPPORTED_PROVIDERS.md#endpoints) are full provider configs with `-1h` variants; the Anthropic one covers four Claude models. On OpenAI GPT-5.6+ the same header selects the 12h cache.

### Proxies and other provider ids

Requests to the `anthropic` and `omniroute-anthropic` providers are always treated as Claude and rewritten automatically. If you reach a model through a proxy registered under another provider id, the plugin recognises the wire by the request: `POST …/messages` is the Anthropic wire, `POST …/chat/completions` is the OpenAI Chat wire, and `POST …/responses` is the OpenAI Responses wire (see [Supported providers and endpoints](docs/SUPPORTED_PROVIDERS.md)). On the Messages wire, and on the OpenAI wires with `openaiCompatible` on, any other provider id is classified by model: a `cacheProfiles` entry, a model name that contains `claude` or starts with `anthropic/`, or the model the latest response reported, applied from the next request. A router alias that switches models therefore runs one turn behind, and on the Messages wire a request such an alias rejects (status 400 or 422) drops what was learned. A non-Claude model on an Anthropic-compatible endpoint (DeepSeek, Kimi, MiniMax, GLM, a router) is never rewritten, and is pinged only with a [`keepWarm` entry](#keeping-automatically-cached-models-warm). The `x-cache-ttl` header forces a TTL only on models classified as Claude or GPT-5.6+; to force it on an alias, map the alias with `cacheProfiles` (see [Upgrading from 0.5.x](docs/UPGRADE.md#from-05x)). Keepalive and the sidebar work with any provider on any wire, since they only need the cache usage in the response.

## Keepalive

Keepalive sends a hidden request shortly before a session's cache expires. The request reads the cached prefix, which restarts the TTL. A ping costs roughly one cache read of the session's context, far less than the cold rewrite you pay once the cache is gone.

The ping is a transient request that uses the session's context. Nothing is added to the conversation history, and the model is told to reply `OK` without using tools. It reuses the exact conversation bytes of the session's last agent request, so it hits the cache even when other plugins rewrite the history. Those bytes stay in memory and are never written to disk.

On a 5m cache the ping goes out 4 minutes after the last request; on a 1h cache, 50 minutes after it. `hybrid` follows the 5m schedule on Claude, because its message tail is cached for 5 minutes. On OpenAI it is 25 minutes in `5m` and `hybrid` (the automatic 30m cache, and in `hybrid` the 30m tail after the 12h prefix) and 10 hours in `1h`. [Kept-warm models](#keeping-automatically-cached-models-warm) follow their own estimated lifetime in every mode. A reported TTL breakdown can change the schedule, see Detected TTL below. A ping is itself a request, so it restarts the clock and the next ping is scheduled the same way. Your prompt, a tool-loop request or a compaction cancels the pending ping and resets the ping count to 0. Requests the plugin doesn't track don't: those to another API, such as Gemini's, and most of those on Chat Completions and Responses with `openaiCompatible` off. A session title changes nothing, because OpenCode builds it from its own prompt and it never reads the session's cache. Another one-off request, from OpenCode or another plugin, moves the next ping but never resets the count. On GPT-5.6+ it normally leaves the next ping alone too, because the plugin sends it with caching turned off.

After `maxPings` pings (default 5) in one idle stretch, keepalive stops and the cache expires. Failed pings count towards the limit. A ping is never sent after the cache would have expired; a failed ping is retried after 30 seconds, but only if it can still land before the original expiry.

A ping that reads at least 90% of the context from cache is a hit. If it reads less, it's a miss, and keepalive stops for that session until your next prompt, a tool-loop request or a compaction, so a provider that doesn't reuse the cache can't turn into a stream of paid pings.

Keepalive skips:

- subagent (child) sessions
- sessions waiting on a tool call, such as a running subagent or a long build; they are pinged again once the next tool-loop request, prompt or compaction has gone out
- sessions whose context is below `minContextTokens` (default 50,000)
- sessions with keepalive turned off
- sessions where no cache activity has been seen, such as sessions on models without prompt caching (a kept-warm model needs none, see below)
- sessions whose latest successful turn explicitly reports cache writes and whose reads plus writes cover less than 90% of the context. Pings resume after a turn caches enough; providers that omit write counts and kept-warm models are exempt.
- sessions whose last request failed on a model other than the one last answered successfully, since a ping would reach that model's cold cache; this lasts until the session's next turn, and the first response on a new model pings only if it shows cache activity or the model is kept warm

All eligible top-level sessions are kept warm at once, not only the one in view. A schedule survives OpenCode reloading the plugin (a config save, for example) and restarting, as long as the cache has not expired in the meantime: the next ping goes out at its original time, unless the lifetime set for a [kept-warm model](#keeping-automatically-cached-models-warm) has changed, and pings already used still count. The conversation bytes a ping reuses are never stored, so pings after a reload use the session's context as OpenCode assembles it until the session's next request. That reads the cache just as well, with two exceptions: another plugin rewrites the history, or the model is Claude through OpenCode's `openai-compatible` provider, where the plugin adds the cache breakpoints and such a ping carries none. The first ping can then miss, at up to the full input price, and keepalive stops for the session (`stopped · last ping missed`) until your next prompt, a tool-loop request or a compaction.

A stored Claude or GPT-5.6+ session does not resume if you have since set its model to `"implicit"` in [`cacheProfiles`](#settings). One on a provider that is [always treated as Claude](#proxies-and-other-provider-ids) resumes anyway, since such a provider ignores that setting on `/messages`.

Keepalive also stops when the next ping would go to a model the plugin doesn't keep warm, or to any model other than that of your last message or compaction. That happens when the session's model was changed without a message (through OpenCode's API, for example), when a compaction ran on a model of its own, or when you changed the plugin's options. Picking a model in the TUI changes nothing until you send a message. The ping isn't sent, and pings start again after your next turn on a model the plugin keeps warm. The exception is a `/messages` model whose `"anthropic"` entry you removed from `cacheProfiles`: its session is pinged until its next turn or a miss.

One paid ping per idle stretch can still go out if OpenCode is older than 2.4.4, or if the model uses an API the plugin doesn't handle, such as Gemini's. It can cost the full input price, or the higher price of a full cache write if the other model is Claude or GPT-5.6+, and the savings figures include it only if the plugin reads that model's responses.

**Detected TTL.** The schedule uses the TTL the provider actually granted, read from the cache-write breakdown in the response usage. Some providers (for example Claude Code-backed ones) grant 1h regardless of the mode requested. OpenAI reports `ttl_30m_tokens` and `ttl_12h_tokens` on the Responses API, and on Chat Completions when the proxy passes them through (OmniRoute and OpenRouter do). Claude on Chat Completions is detected too when the proxy passes the `cache_creation` breakdown through (OmniRoute does). If a response has writes at more than one TTL, the shortest one wins: 5m over 1h on Claude, 30m over 12h on GPT. The exception is `1h` mode on GPT, where the 30m write is the tail after the last breakpoint (an image after the text, for example): a 12h write, or a 12h already detected on the same model, keeps 12h and the 10-hour schedule while that tail is at most a tenth of the context; otherwise 30m is detected. Reads don't change the TTL. When the provider gives no breakdown, the requested mode is used until a response reports one; after that the detected TTL holds through responses without a breakdown, until a later breakdown. A detected TTL is dropped on a session turn that switches model, or whose requested TTL moves to the other family (5m/1h vs 30m/12h); the sidebar then shows the requested TTL until a response reports a breakdown. The sidebar labels the source as `detected`, `requested` or `estimated`.

> **Pings cost tokens.** Each one is a real provider request that reads the whole context from cache. Keepalive saves money when you come back after a long gap and stay within the ping limit; it costs money for sessions you never return to.

> **Don't combine this with OpenCode's built-in `warming`.** Use one or the other. The plugin stays within `maxPings`, but each of its pings restarts OpenCode's own warming window (30 minutes by default), so an idle session is pinged for far longer than with either one alone, and you pay for every ping. On GPT-5.6+ use the plugin's keepalive, not `warming`: while `openaiCompatible` is on (the default), the plugin sends OpenCode's warming requests with caching turned off, even with keepalive off, so they cost money and keep nothing warm. `warming` is off unless you set it: at the top level of the config (`true` or an object), or as `cache.warming` on a provider or model.

> **On Claude, the plugin's mode replaces OpenCode's `cache.ttl` unless `respectOpenCodeTtl` is on.** By default, if you set `cache.ttl` on a provider or model, the plugin still rewrites every breakpoint to the session's mode, so with the default `5m` mode a `cache.ttl: "1h"` ends up as 5m. Either leave `cache.ttl` unset and pick the TTL with `/cache-manager`, the `defaultMode` option or the [`x-cache-ttl` header](#per-model-override), or turn on [`respectOpenCodeTtl`](#settings) to keep `cache.ttl` in place of `defaultMode` and the global mode. That only works where OpenCode marks Claude's breakpoints itself; behind OpenCode's `openai-compatible` provider it sends `cache.ttl` as a request-level option (`prompt_cache_options.ttl`) and marks no breakpoints, so the breakpoints the plugin adds follow its own mode while that request-level TTL is still forwarded to the proxy unchanged.

### Keeping automatically cached models warm

Some providers cache prompts on their own, with no field to set a lifetime. The plugin never changes what these requests ask for, but it can ping them so the cache stays in use. You give the lifetime you expect:

```jsonc
"cacheProfiles": {
  "my-proxy/some-model": { "keepWarm": "30m" }
}
```

| `keepWarm` | Ping after the last request |
| ---------- | --------------------------- |
| `"5m"`     | 4 minutes                   |
| `"30m"`    | 25 minutes                  |
| `"1h"`     | 50 minutes                  |
| `"12h"`    | 10 hours                    |

**SubQ Savant is on by default**, as `30m`: a model on Chat Completions whose OpenCode model ID, or `model` in the request body, is `subq-savant-…` (alone or after a `/`). SubQ publishes no cache lifetime, so `30m` is an assumption, chosen from [a small measurement](docs/SUPPORTED_PROVIDERS.md#subq-savant). With the default 5 pings a session stays warm for about 2.5 hours. To turn it off:

```jsonc
"cacheProfiles": {
  "subq-savant": "implicit"
}
```

Patterns match your own `<providerID>/<modelID>`, not the model name sent upstream. If you configured Savant under another key, such as `fast`, use a pattern that matches that key.

For a kept-warm model:

- The `5m`, `1h` and `hybrid` modes have no effect, and neither does a `-1h` variant beyond having its `x-cache-ttl` header stripped. The request body is not changed. A ping reuses the messages of the last request only if that request was also on a kept-warm model; otherwise it uses the session's context as OpenCode assembles it.
- A successful turn that reports usage counts as cached even if it shows no cache read or write, so the first turn of a session is enough to start the pings. If nothing was cached, the first ping misses and keepalive stops.
- The other keepalive rules apply as above, including the 50,000-token minimum.
- If a response reports a TTL, the session uses that one and is treated like any other with a detected TTL.

A `keepWarm` entry works on all three HTTP wires. On WebSocket turns a model with an entry is only observed, so it isn't pinged and a GPT-5.6+ model loses its breakpoints there; set `"transport": "http"` on the provider to keep the model warm. Use an entry only for models that cache on their own: it wins over the built-in Claude and GPT-5.6+ name checks, so such a model is no longer rewritten. On `/messages`, the providers that are [always treated as Claude](#proxies-and-other-provider-ids) stay Claude whatever the entry says.

A wrong entry costs money. If the provider doesn't cache the prompt, the first ping of every idle stretch is billed at the full input price, and then the pings stop until your next turn. With a 100,000-token context at $3 per million tokens, that is about $0.30 each time.

After a plugin reload or an OpenCode restart, a kept-warm session resumes under the current options:

- It resumes only if its model is still kept warm, by a `keepWarm` entry or by the Savant default. Otherwise its schedule is dropped.
- An estimated lifetime follows the current `keepWarm` value, so the next ping can move. A TTL that a response reported stays.
- With `openaiCompatible` off, only sessions on `/messages` resume.

## Settings

Plugin options set the defaults. They live in the plugin entry in `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugins": [
    {
      "package": "@noppu-labs/opencode-cache-manager",
      "options": {
        "defaultMode": "1h",
        "keepalive": {
          "enabled": true, // default true
          "maxPings": 5, // default 5
          "minContextTokens": 50000, // default 50000
        },
        "savings": true, // default true
        "websocket": true, // default true
        "modelsDevPrices": false, // default false
        "openaiCompatible": true, // default true
        "respectOpenCodeTtl": false, // default false
        "cacheProfiles": { "opus": "anthropic", "gpt": "implicit" },
        "debug": false, // default false
      },
    },
  ],
}
```

| Option                       | Default | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defaultMode`                | `"5m"`  | TTL mode when nothing else is set                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `keepalive.enabled`          | `true`  | Whether keepalive runs                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `keepalive.maxPings`         | `5`     | Pings per idle stretch                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `keepalive.minContextTokens` | `50000` | Smallest context worth pinging                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `savings`                    | `true`  | Show the `saved`, `this model` and `return` rows and the ping cost in the sidebar. The ledger keeps counting while hidden. Also in the picker and as `/cache-manager savings on\|off`                                                                                                                                                                                                                                                                                     |
| `websocket`                  | `true`  | Keep the WebSocket of OpenCode's native `openai` provider and manage its turns. `false` switches providers with a model the `openai` profile manages to HTTP, from the next turn; no effect with `openaiCompatible` off. Global only: in the picker's Global section and as `/cache-manager websocket on\|off`                                                                                                                                                            |
| `modelsDevPrices`            | `false` | Price models the OpenCode catalog has no price for from models.dev (see [Savings](#savings)). Off means no network calls of the plugin's own. Read at startup; not in the picker                                                                                                                                                                                                                                                                                          |
| `openaiCompatible`           | `true`  | Handle OpenAI Chat Completions and Responses requests. `false` leaves them untouched, except that a model variant's `x-cache-ttl` header is still applied and stripped. With it off, no model is kept warm on them                                                                                                                                                                                                                                                        |
| `respectOpenCodeTtl`         | `false` | On Claude, keep the `cache.ttl` OpenCode sets on a provider or model in place of `defaultMode` and the global mode, where OpenCode marks the breakpoints itself (the Anthropic provider, OpenRouter's `anthropic/*` models). A session's own mode and the `x-cache-ttl` header still win. Only `5m` and `1h` are kept. `/cache-manager status` and the picker show the plugin's own mode; the sidebar's `ttl` row shows what was sent. Read at startup; not in the picker |
| `cacheProfiles`              | `{}`    | Which cache profile manages a model, or how long to keep it warm, by pattern (see below)                                                                                                                                                                                                                                                                                                                                                                                  |
| `debug`                      | `false` | Write a debugging trace to a file (see [Debug log](docs/CONTRIBUTING.md#debug-log)). Not in the picker                                                                                                                                                                                                                                                                                                                                                                    |

`cacheProfiles` maps a pattern to a profile. Patterns are matched against `<providerID>/<modelID>`, in order, and the first match wins:

- `"opus"` is a case-insensitive substring match.
- `"/^my-proxy\\/(opus|sonnet)/i"` is a regex: `/body/flags`.

The value is one of three profiles, or a `keepWarm` object:

- `"anthropic"`: managed as Claude (TTL rewrite, breakpoints, keepalive).
- `"openai"`: managed as OpenAI GPT-5.6+ (12h breakpoints, caching off for one-off calls, keepalive). Only use it for models that accept `prompt_cache_breakpoint`; older ones answer 400.
- `"implicit"`: observed only (sidebar `cached` row), never rewritten or pinged. `"gpt": "implicit"` keeps every model with `gpt` in its name out of management.
- `{ "keepWarm": "30m" }` (or `"5m"`, `"1h"`, `"12h"`): never rewritten, pinged on that estimated lifetime. See [Keeping automatically cached models warm](#keeping-automatically-cached-models-warm).

Entries that are empty, aren't valid regexes, name another profile or give another `keepWarm` value are ignored. Patterns win over the built-in name check and over what the plugin has learned from responses. They apply on all three wires, WebSocket turns included, with these limits:

- On the Messages wire, the providers that are [always treated as Claude](#proxies-and-other-provider-ids) ignore them, and `"openai"` leaves a model only observed.
- On the Responses wire, `"anthropic"` leaves a model only observed.
- On WebSocket turns, `keepWarm` leaves a model only observed.
- With `openaiCompatible` off, they apply only on the Messages wire.

`cacheProfiles` and `openaiCompatible` aren't in the picker and have no typed command; they're read at startup.

The effective value of each setting is the first one set, in this order:

1. the session's override (`/cache-manager` typed argument, or the picker's Session section)
2. for the TTL mode on Claude, only with `respectOpenCodeTtl`: OpenCode's `cache.ttl`
3. the global value stored from the picker's Global section
4. the plugin option (`defaultMode`, `keepalive.*`, `savings` or `websocket`)
5. the built-in default

A global value stored from the picker overrides the plugin option for the same setting, so changing `defaultMode` in `opencode.jsonc` has no effect once the picker has stored a global value for that setting.

Changes take effect immediately. Turning keepalive off cancels the pending ping, and lowering `pings` to or below the pings already used ends the run. A TTL mode change is picked up by the next request, and a `websocket` change by the next turn of a running session. A global change from the TUI goes to the OpenCode instance of the current session's directory; instances in other directories pick it up on their next reload or restart.

A valid `x-cache-ttl` model-variant header (see [Per-model override](#per-model-override)) still wins over the session mode for the requests it is on. Picking a value in the picker's Session section always stores it on the session, even when it matches the value shown, so the session keeps it whatever `cache.ttl` says.

## Sidebar

Inside a session, the sidebar shows a Cache section. It ticks once a second from timestamps the server sends, so countdowns stay live without server traffic.

<p align="center">
  <img src="docs/images/sidebar.svg" alt="The Cache section of the OpenCode sidebar: status warm, cached 92% · 141k / 153k, expires 14:52 (52m), ttl 1h (detected), next ping 14:42 (42m), pings 2/5 ✓ hit ($0.05), saved $0.42 · 2 rewrites, return 9× ping cost" width="420">
</p>

- `status` is `warm` with a green bullet, amber once the pings are used up, and `expired` with a red bullet once the cache has expired (then `expired 12m ago` replaces the `expires` row). On an estimated lifetime it reads `may have expired` with an amber bullet instead, and has no `expires` or `expired … ago` row, since the cache may still be there.
- `expires` is the clock time and time left until the cache expires. An estimate has a `~` before the time.
- `ttl` is the TTL being scheduled and where it came from (`detected`, `requested` or `estimated`). OpenAI sessions show `(requested)`, as `30m` or `12h`, until a response carries a TTL breakdown. Before the first response the section reads `waiting for first response`; so does a session with no armed ping right after a restart, until its next response.
- `cached` describes the latest primary turn: the share of its prompt that was read from cache, then the tokens read / the prompt total, such as `92% · 14.8k / 16.1k`. Pings, titles and other one-off requests don't change it. It shows for every session with cache usage, Claude or not, once a response has arrived.
- `next ping` is when the next ping goes out. It reads `none` once the limit is reached.
- `pings 2/5` counts pings used in this idle stretch, followed by the last result: `✓ hit`, `✗ miss` or `✗ failed`. No result is shown before the first ping.
- `pings` also shows what the pings of the current idle stretch cost, such as `($0.05)`, when every ping in the session was priced.
- `saved` and `return` are the session's savings totals, and `this model` is the total for the model of your latest message once you have switched models; see [Savings](#savings).
- When keepalive isn't running, a `keepalive` row says why: `off · 31k < 50k` (context below the minimum), `off · disabled`, `waiting · session busy` (waiting on a tool call), `stopped · last ping missed`, or `stopped · model changed` (the next ping would go to a model your cache isn't on).

Other states:

<p align="center">
  <img src="docs/images/sidebar-states.svg" alt="Nineteen captioned Cache sections: before the first response; a 5m cache with the first ping pending; an OpenAI GPT-5.6+ 30m cache (ttl 30m (requested), cached 90% · 88k / 97k, next ping 14:21 (21m)); a ping that failed and retries in 30s; pings used up with next ping none; last ping missed with keepalive stopped; keepalive stopped after the session moved to another model (stopped · model changed); waiting on a tool call; context below the minimum (off · 31k < 50k); too little of the context cached (off · too little cached); keepalive turned off; a provider-managed cache with cached 87% · 14k / 16k and keepalive n/a · implicit cache; an expired cache (expired 12m ago); a kept-warm model past its estimated expiry (may have expired, ttl 30m (estimated)); savings in dollars; savings without a model price (saved 2 rewrites · 282k); savings after a model switch (saved $0.42 · 3 rewrites, this model $0.10 · 1 rewrite, return 4.6× ping cost); nothing saved yet (saved nothing yet); and savings turned off (no saved or return rows)" width="520">
</p>

A kept-warm model's section looks like this:

<p align="center">
  <img src="docs/images/sidebar-kept-warm.svg" alt="The Cache section for a kept-warm model: status warm, cached 99% · 812k / 816k, expires ~14:24 (24m), ttl 30m (estimated), next ping 14:19 (19m), pings 2/5 ✓ hit ($0.01), saved nothing yet" width="420">
</p>

For an observed-only model (see [Supported providers and endpoints](docs/SUPPORTED_PROVIDERS.md)) there's no TTL or expiry to show, so the section is the `cached` row and a keepalive row:

<p align="center">
  <img src="docs/images/sidebar-observed.svg" alt="The Cache section for an observed-only model: cached 92% · 14.8k / 16.1k, keepalive n/a · implicit cache" width="420">
</p>

A Claude Agent session (the `claude-agent` provider) runs through the `claude` CLI, which manages its own cache, so the plugin can't change the TTL or send pings. The section shows what it can read:

<p align="center">
  <img src="docs/images/sidebar-claude-agent.svg" alt="The Cache section for a Claude Agent session: status managed by Claude Code, cached 84% · 27.7k / 32.8k, ttl 1h (detected)" width="420">
</p>

The section is hidden for subagent sessions and for sessions with no cache activity, except on kept-warm models, which count as cached from their first turn.

### Savings

Below `pings`, the sidebar shows what keepalive has saved in this session. The first ping creates the rows; before that they are absent. They are also absent for observed-only models, which are never pinged.

A rewrite counts as saved when all four hold:

- at least one ping in the idle stretch was a hit;
- your next prompt (or a compaction) came more than 30 seconds after the cache would have expired without pings. On an estimated lifetime the cache may well outlive it, so the return must come later than three times the lifetime (90 minutes for Savant), plus those 30 seconds;
- that request went to the same model as your last message or compaction before the idle stretch;
- it read at least 90% of the context from cache.

Anything else is ping cost only: a session you never came back to, a return before the cache would have expired, a return after it expired anyway, a return on a different model, whose cache the pings didn't keep warm. The count errs low on purpose; when a case is unclear, it counts less. The avoided amount is what writing the cached tokens at the stretch's TTL would have cost, minus what reading them cost. On `hybrid`, only the message tail would have expired, so only the tokens past the long-lived prefix count. A stretch that crosses a restart still counts if its ping was armed at the time; otherwise its return isn't counted. Pings already paid stay paid, and after a restart a session's totals reappear after its next request.

- `saved` is the session total. In dollars it is net: avoided cost minus the cost of every ping, wasted ones included. Without a price it is `2 rewrites · 282k`, the rewrites and the tokens they avoided. `saved nothing yet` shows once you've paid for a ping and nothing has been saved.
- `this model` is the same total for one model, that of your latest message. A compaction on another model doesn't change it, except after a restart, until your next message. A message on an API the plugin doesn't handle, such as Gemini's, doesn't change it either, so it keeps showing the previous model until the next ping, which stops keepalive and hides these rows. In dollars it can be higher than `saved`, because `saved` also pays for the pings on other models. It appears after you switch models, once another model in the session has been pinged and something has been saved, and reads `nothing yet` until this model saves something. Sessions that already had pings before the plugin kept totals per model never show it.
- `return` is avoided cost divided by ping cost, such as `9× ping cost`. It appears after the first save. The label may change.

Dollars need a price for every model the session used. OpenCode's catalog prices the models of known providers. For a model under a custom provider, add `cost` to the model in `opencode.jsonc` (`input`, `output`, `cache.read`, `cache.write`, in dollars per million tokens; `cache.write` prices 5m and 30m writes, while 1h and 12h writes are priced from `input` at 2x and 2.5x; on an estimated lifetime, writes are priced at `cache.write` when above 0, else `input`); [the OpenAI-compatible example](docs/examples/opencode.openai-compatible.jsonc) shows where. Or set `modelsDevPrices` to `true` to look up models the catalog has no price for in models.dev. That is the only network call the plugin makes, once a day at most (within one run of OpenCode, a failed fetch is retried after 15 minutes at the earliest; that wait isn't kept across restarts), and a price from there is the list price at the model's base tier, with no long-context tier, which may differ from what a subscription-backed route charges you. A failed lookup, or a model with no clear match, leaves the model unpriced. If OpenCode's model catalog can't be loaded, events are unpriced and models.dev is not consulted.

If any event in a session has no price, the whole session shows the unit-free form, since a partial dollar figure would mislead. `this model` looks only at its own model's events, so it can show dollars when `saved` can't. Each event is priced with the model that served it, so a session that switches models still adds up. Dollar amounts round to the cent, with `<$0.01` for a non-zero amount below a cent and a minus sign (`-$0.02`) for a negative net.

Turn the rows off with `savings` in the plugin options, in the picker, or with `/cache-manager savings off` for one session. The ledger keeps counting while they are hidden. Totals are kept when a session becomes implicit. Totals of deleted sessions are removed at the next startup.

## Contributing

Found a bug or want a feature? Open an issue in the [issue tracker](https://github.com/noppu-labs/opencode-cache-manager/issues). Report security problems privately, as [SECURITY.md](SECURITY.md) describes. Changes come in as pull requests.

See [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md) for the local setup, the checks CI runs and how releases are cut. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) describes how the plugin works and its interfaces, [docs/SECURITY_ASSESSMENT.md](docs/SECURITY_ASSESSMENT.md) the risks it guards against, and [docs/GOVERNANCE.md](docs/GOVERNANCE.md) who maintains it.

---

Maintained by [Noppu Labs](https://noppu.com).
