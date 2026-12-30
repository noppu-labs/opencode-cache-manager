# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Keepalive skips pings when the latest turn reports cache writes but reads and writes cover less than 90% of the context. The sidebar shows why pings are off, and pings resume when a later turn caches enough. Models kept warm automatically and providers that omit cache writes keep their existing behavior.

## [1.1.1] - 2026-12-30

### Fixed

- With OpenCode's own `warming` also on, an idle session was pinged without end, because each warming
  request reset the plugin's ping count. Now only your prompt, a tool-loop request or a compaction
  resets it. Still use one or the other: together they ping for far longer than either alone.
- A session title no longer moves the cache expiry and the next ping, on any model, and neither does
  another one-off request on GPT-5.6+. They never read the session's cache, so the next ping could come
  after it was gone.
- A title or another one-off request no longer starts pings in a session that is waiting on a tool call.
- When a reply took longer than the time to the next ping, the ping sent meanwhile was forgotten and
  another could go out as soon as the reply ended. Now the first one counts.

## [1.1.0] - 2026-12-29

### Added

- After you switch models, the sidebar shows a `this model` row with what keepalive has saved on the
  current model, once another model has been pinged and something has been saved. `saved` and `return`
  still cover the whole session. Sessions that already had pings before this version don't get the row.

### Fixed

- Keepalive no longer pings a different Claude, GPT-5.6+ or kept-warm model than the one your cache
  is on, after the session's model changed without a message (through OpenCode's API, for example)
  or a compaction ran on its own model. Pings stop until your next message or compaction, and the
  sidebar says `stopped · model changed`. OpenCode older than 2.4.4 still sends one such ping, but
  it no longer moves the expiry or counts as a saving.
- OpenCode could freeze if the plugin's stored savings for a session could not be read. Now the savings
  rows stay hidden until they can be read.

## [1.0.0] - 2026-12-26

No setting has to change. If your `plugins` entry has a version range, change it to `^1.0.0`, because
`^0.12.0` does not pick up 1.0. See [Upgrading](docs/UPGRADE.md#from-012x).

### Changed

- SubQ Savant sessions on Chat Completions are now pinged by default, which costs money. A session of
  50,000 tokens or more gets a ping every 25 minutes, up to 5 per idle stretch (your `maxPings`), and
  each one costs about a tenth of the prompt's input price, or the full price if the cache is already
  gone, which stops the pings until your next turn. To turn it off, set
  `"cacheProfiles": { "subq-savant": "implicit" }`, or use your own model key if it has another name.
- On every model, Claude and GPT-5.6+ included, a saving counts only when you return on the model of
  the idle stretch. `saved` can grow more slowly if you switch models. Totals already recorded do not
  change.
- Tested with OpenCode 2.6.7. The oldest supported version is still 2.0.22.

### Added

- `cacheProfiles` accepts `{ "keepWarm": "30m" }`, with the cache lifetime you expect (`5m`, `30m`,
  `1h` or `12h`), to keep another automatically cached model warm with pings. Use it only for models
  that cache on their own, because a ping that misses is billed at the full input price. See
  [Keeping automatically cached models warm](README.md#keeping-automatically-cached-models-warm).
- For Savant and `keepWarm` models, the sidebar marks the cache lifetime as an estimate:
  `30m (estimated)`, with a `~` before the expiry time. After that time, `status` reads
  `may have expired` instead of `expired`. A saving counts only when you return after more than three
  times the estimated lifetime.
- For code that reads the plugin's RPC: `ttlSource` in the keepalive snapshot can be `estimated`.

### Fixed

- A stored Claude or GPT-5.6+ session is no longer pinged after a restart or config reload if you have
  set its model to `"implicit"` in `cacheProfiles`. Before, pings could go on until its next turn.
  Sessions on the `anthropic` and `omniroute-anthropic` providers still resume, because these ignore
  that setting on `/messages`.
- After you turn `openaiCompatible` off and restart, a stored Claude or GPT-5.6+ session on Chat
  Completions or Responses no longer gets paid pings. Before, it could get up to `maxPings`, 30 seconds
  apart.
- If you switch an idle session to a model the plugin only observes, the ping already scheduled no longer
  goes to that model's cold cache. Pings start again with your next turn on a model the plugin keeps warm.
- After either of those two changes, one paid ping per idle stretch can still go out: on OpenCode older
  than 2.4.4, or if the new model uses another API, such as Gemini's.

## [0.12.2] - 2026-12-22

No change in how the plugin works. This release updates the data for its page on toolkit.noppu.com.

## [0.12.1] - 2026-12-22

### Fixed

- GPT-5.6+ in `1h` mode: a turn that ends in an image no longer drops the session from 10-hour to
  25-minute pings. If a large part of the context is cached for only 30 minutes, the pings now follow
  the 30 minutes, so they no longer come too late.
- After a switch to another model, pings no longer follow the previous model's detected TTL, and the
  sidebar's Cache section no longer goes blank until the next response.
- If the first turn on a new model fails, no ping goes out until a turn on that model succeeds. Before,
  the ping reached a cold cache.
- A model mapped to Claude but answered by GPT keeps its detected TTL between turns.

## [0.12.0] - 2026-12-22

### Added

- On GPT-5.6+, pings and the sidebar follow the cache lifetime OpenAI reports, shown as
  `30m (detected)` or `12h (detected)`. Without a report, the requested lifetime is used as before.
- The same detection works for Claude on Chat Completions when the proxy passes on the 5m/1h breakdown.
  OmniRoute does, OpenRouter does not.

## [0.11.1] - 2026-12-21

No change in how the plugin works. The npm homepage link points to the plugin's new address on
toolkit.noppu.com.

## [0.11.0] - 2026-12-20

### Added

- `respectOpenCodeTtl` (default `false`) keeps the `cache.ttl` you set in OpenCode for Claude, in place
  of the plugin's default and global modes. A session's own mode and the `x-cache-ttl` header still win.
- The README explains how to hide OpenCode's own `% cached` line, which can differ from the plugin's by
  one percent.

### Changed

- A value picked in the picker's Session section is always saved for that session, even when it equals
  the value shown.

## [0.10.1] - 2026-12-19

No change in how the plugin works. Tested with OpenCode 2.6.4.

## [0.10.0] - 2026-12-04

### Added

- Turns that OpenCode's built-in `openai` provider sends over a WebSocket are now managed like HTTP
  turns: TTL mode, sidebar and pings. You no longer need `"transport": "http"` for this.
- The global `websocket` setting (default `true`) turns this off and uses HTTP instead. Change it in the
  plugin options, in the picker or with `/cache-manager websocket off`.

### Fixed

- The plugin's own `x-cache-ttl` header no longer reaches OpenAI when a WebSocket opens.

## [0.9.0] - 2026-12-03

### Changed

- On OpenCode 2.4.4 and later, a ping is not sent if the cache would have expired by then, or if a real
  turn went out first. Before, a late ping could pay for a full cache write.
- On OpenCode 2.4.4 and later, requests that another plugin answers itself no longer count as cache
  activity.

### Fixed

- When OpenCode retried a failed ping and the retry worked, the plugin sent and paid for a second ping
  30 seconds later. It no longer does.

## [0.8.4] - 2026-11-27

No change in how the plugin works. The README now states the oldest supported OpenCode version, 2.0.22,
and the version tested, 2.4.2.

## [0.8.3] - 2026-11-19

### Fixed

- GPT-5.6+ in `hybrid` mode on the Responses API: the 12-hour cache now covers the system prompt when
  OpenCode lists tools before it, as it does for some models. Before, those requests got no 12-hour cache.

## [0.8.2] - 2026-11-16

No change in how the plugin works. The npm homepage link points to the plugin's page on
toolkit.noppu.com.

## [0.8.1] - 2026-11-06

No change in how the plugin works. This release adds the data for its page on toolkit.noppu.com.

## [0.8.0] - 2026-11-06

### Added

- The sidebar shows the cache of Claude Agent sessions, which used to stay on
  `waiting for first response`. Claude Code manages that cache, so the plugin sends no pings there.
- `debug` (default `false`) writes a trace of what the plugin does to a local file. See
  [Debug log](docs/CONTRIBUTING.md#debug-log) for what it holds before you share one.

## [0.7.3] - 2026-11-05

### Fixed

- Pings carry on after a plugin reload or an OpenCode restart, as long as the cache has not expired.
  Before, every config save stopped them until your next prompt. Savings across a restart now count too.

## [0.7.2] - 2026-11-05

### Fixed

- A ping whose response was closed early no longer counts as failed when its usage had already arrived.
- When no ping fits before the cache expires, the sidebar says so. Before, the pings stopped with no
  reason shown.

## [0.7.1] - 2026-11-02

### Fixed

- A failed price lookup is retried, so it no longer leaves a model without a price.
- A failed read of the saved totals no longer resets a session's savings.
- Titles and other one-off requests no longer end an idle stretch, so they no longer hide a saving.
- Savings in `hybrid` mode are also estimated when the provider does not report 1h and 5m writes
  separately.

## [0.7.0] - 2026-11-02

### Added

- The sidebar shows what the pings cost and what they saved, in the `pings`, `saved` and `return` rows.
  Hide them with the `savings` option, in the picker or with `/cache-manager savings off`. See
  [Savings](README.md#savings).
- `modelsDevPrices` (default `false`) looks up prices on models.dev for models that OpenCode has no price
  for. While it is off, the plugin makes no network calls of its own.
- GitHub releases carry a build provenance attestation. [SECURITY.md](SECURITY.md#verifying-releases)
  shows how to verify a download.

### Fixed

- The first ping for an alias just recognised as Claude reuses your last request's messages, as other
  pings do.

## [0.6.1] - 2026-10-28

### Changed

- The command palette and the picker describe the modes for GPT-5.6+ as well as Claude.

## [0.6.0] - 2026-10-26

### Changed

- On Anthropic-compatible endpoints under a provider ID other than `anthropic` or `omniroute-anthropic`,
  the plugin now looks at the model. Models other than Claude, such as DeepSeek or Kimi, are no longer
  pinged; those pings missed the cache and were billed at the full input price.
- Claude models under such a provider ID now get the session's TTL mode.
- An alias without `claude` in its name is only observed until a response names a Claude model. Map it
  with `"cacheProfiles": { "my-alias": "anthropic" }` to manage it from the first request.

## [0.5.0] - 2026-10-26

### Changed

- **Breaking:** `cacheProfiles` replaces `explicitCacheModels`, which is now ignored without a warning.
  Change `["opus", "!gpt"]` to `{ "opus": "anthropic", "gpt": "implicit" }`. See
  [Upgrading](docs/UPGRADE.md#from-04x).
- On a model the plugin does not manage, a `-1h` variant no longer changes the request. Only its
  `x-cache-ttl` header is removed.

### Added

- GPT-5.6 and later are managed on Chat Completions and on the Responses API, which OpenCode's built-in
  `openai` provider uses. `5m` keeps OpenAI's automatic 30-minute cache, and `1h` and `hybrid` ask for a
  12-hour one. Pings follow these lifetimes.
- On those models, titles and other one-off requests no longer pay for cache writes.

## [0.4.0] - 2026-10-23

### Added

- Claude models on OpenAI-compatible endpoints, such as OpenRouter or a proxy, get the TTL modes and
  pings. The plugin also marks what to cache when OpenCode does not. Set `openaiCompatible` to `false` to
  turn this off.
- `explicitCacheModels` chooses which models are managed as Claude.
- The sidebar has a `cached` row with the share of the last prompt that was read from cache. Models other
  than Claude on these endpoints get this row and no pings.

## [0.3.0] - 2026-10-23

### Changed

- **Breaking:** the plugin's ID is now `opencode-cache-manager` instead of `anthropic-cache-ttl`. Global
  and session settings saved under the old ID are not carried over. Set them again with
  `/cache-manager`; plugin options are not affected.

## [0.2.3] - 2026-10-22

### Fixed

- The sidebar updates when the plugin is installed from npm. Before, it stayed on
  `waiting for first response`.

## [0.2.2] - 2026-10-21

### Fixed

- The sidebar appears when the plugin is installed from npm.
- The sidebar, the picker and typed commands now reach the plugin in the session's own project. Before,
  they used the one for OpenCode's default directory.

## [0.2.1] - 2026-10-21

### Fixed

- A first fix for the sidebar not appearing when the plugin is installed from npm. 0.2.2 and 0.2.3
  complete it.

## [0.2.0] - 2026-10-20

### Changed

- **Breaking:** `/cache-ttl` is now `/cache-manager`. The old name is gone.
- **Breaking:** typed commands such as `/cache-manager 1h` change only the current session. Change the
  global mode in the picker's Global section. See [Upgrading](docs/UPGRADE.md#from-01x).
- In a local checkout, link the `src/` folder into OpenCode's plugins folder instead of the repository
  root.

### Added

- Keepalive: hidden pings keep an idle session's cache from expiring. On by default, up to 5 per idle
  stretch, in sessions of 50,000 tokens or more. Change it with the `keepalive` option or in the picker.
- The TTL mode and the keepalive settings can be set per session.
- A Cache section in the sidebar shows the status, expiry, TTL and pings.
- Pings follow the TTL the provider granted, which can differ from the one requested.

## [0.1.1] - 2026-10-15

No change in how the plugin works. This is the first release published by the release workflow.

## [0.1.0] - 2026-10-15

### Added

- First release, for Claude. `/cache-ttl` chooses between a 5-minute cache, a 1-hour cache and `hybrid`,
  which keeps tools and the system prompt for 1 hour and messages for 5 minutes. The choice is kept
  across restarts.
- The `x-cache-ttl` header on a model variant sets the TTL for that variant.
