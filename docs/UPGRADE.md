# Upgrading

## From 0.12.x

Update the version range in your `plugins` entry to `^1.0.0`: `^0.12.0` does not pick up 1.0. No setting has to change for 1.0.0.

1.0.0 keeps more models warm and counts savings more strictly.

**SubQ Savant sessions are now pinged.** Savant on Chat Completions is kept warm by default, with nothing to configure. A session of 50,000 tokens or more gets up to 5 paid pings per idle stretch (your `maxPings`), 25 minutes apart. A ping costs about a tenth of the prompt's input price, or the full price if the cache is already gone, and then the pings stop until your next turn. To turn it off:

```jsonc
"cacheProfiles": { "subq-savant": "implicit" }
```

The pattern matches your own `<providerID>/<modelID>`, so if you configured Savant under another key, such as `fast`, use a pattern for that key.

`cacheProfiles` also takes `{ "keepWarm": "30m" }` to keep another automatically cached model warm. Claude and GPT-5.6+ are rewritten and pinged as before, with one fix: a session stored before a restart is no longer pinged once you have set its model to `"implicit"`. Sessions on the `anthropic` and `omniroute-anthropic` providers still resume, because these ignore that setting on `/messages`. See [Keeping automatically cached models warm](../README.md#keeping-automatically-cached-models-warm).

On every model, Claude and GPT-5.6+ included, a saving now counts only when you return on the model that was pinged, so `saved` can grow more slowly if you switch models; totals already recorded are not recalculated.

## From 0.6.x

Update the version range in your `plugins` entry to `^0.7.0`: on 0.x, `^0.6.0` does not pick up 0.7.

0.7.0 adds a savings ledger. The sidebar gains `saved` and `return` rows by default, and `pings` shows the cost of the current stretch when every ping in the session was priced. Turn them off with the `savings` option, the picker's Savings row, or `/cache-manager savings off`; the ledger keeps counting while hidden. See [Savings](../README.md#savings).

`modelsDevPrices` is opt-in (default `false`). Leave it off and the plugin makes no network calls of its own; sessions on models the OpenCode catalog doesn't price show the unit-free form.

## From 0.5.x

0.6.0 classifies requests on the Anthropic Messages wire (`POST …/messages`) by model, the way the OpenAI wires already were. The `anthropic` and `omniroute-anthropic` providers behave as before and are always Claude. Any other provider ID is resolved from, in order, your `cacheProfiles` patterns, a Claude model name (it contains `claude` or starts with `anthropic/`, on the OpenCode model ID or the request's `model`), and the model the latest response reported, applied from the next request. A router alias that switches models therefore runs one turn behind, and a request such an alias rejects (status 400 or 422) drops the learned entry. Anything else is `implicit`: observed, never rewritten or pinged. See [SUPPORTED_PROVIDERS.md](SUPPORTED_PROVIDERS.md).

Behaviour you may notice:

- **Non-Claude models on an Anthropic-compatible endpoint** under another provider ID (DeepSeek, Kimi, MiniMax, GLM, a router) are no longer pinged, and a `-1h` variant only has its `x-cache-ttl` header stripped. In 0.5 they were pinged on Claude's schedule, and the pings missed the cache and were billed at full input price.
- **Claude by name on an Anthropic-compatible endpoint** under another provider ID now gets the session's TTL mode and the `anthropic-beta` header. In 0.5 the session's mode was ignored there.
- **A Claude alias without "claude" in its name** under another provider ID is `implicit` until a response names a Claude model or a `cacheProfiles` entry maps it (`"my-alias": "anthropic"`). In 0.5 it was kept warm, and rewritten if it had a `-1h` variant.

## From 0.4.x

Update the version range in your `plugins` entry to `^0.5.0`: on 0.x, `^0.4.0` does not pick up 0.5.

0.5.0 adds OpenAI GPT-5.6 and later as a managed provider, on Chat Completions and on the Responses API (OpenCode's native `openai` provider). The session's TTL mode now applies to them: `5m` leaves OpenAI's automatic 30-minute cache alone, `1h` and `hybrid` add a 12-hour breakpoint, one-off calls (titles and other one-off generate calls) stop writing to the cache, and keepalive pings every 25 minutes (`5m`, `hybrid`) or 10 hours (`1h`). See [SUPPORTED_PROVIDERS.md](SUPPORTED_PROVIDERS.md).

**`explicitCacheModels` is replaced by `cacheProfiles`.** The old option is ignored. It was a list of patterns where a leading `!` meant "never manage"; the new one maps each pattern to a profile (`"anthropic"`, `"openai"` or `"implicit"`):

```jsonc
// 0.4.x
"explicitCacheModels": ["opus", "!gpt"]

// 0.5.x
"cacheProfiles": { "opus": "anthropic", "gpt": "implicit" }
```

`"!pattern"` becomes `"pattern": "implicit"`, and a plain pattern becomes `"pattern": "anthropic"`. Use `"openai"` to manage a model as GPT-5.6+ when its ID doesn't show the version. Learned classifications saved by 0.4 (stored as `explicit`) are read as `anthropic`.

Behaviour you may notice:

- **Sidebar.** OpenAI sessions show `ttl 30m (requested)` or `ttl 12h (requested)`. Since 0.12.0 the plugin reads the granted lifetime from the per-TTL write breakdown when the response reports one, and shows it as `(detected)`.
- **A `-1h` variant on an `implicit` model** (for example a `"gpt": "implicit"` mapping, or a model the plugin doesn't manage) has its `x-cache-ttl` header stripped and nothing else changed. In 0.4 the header still rewrote any `cache_control` blocks already in the request, which affected a Claude router alias whose ID doesn't name Claude. Map such an alias in `cacheProfiles` (`"my-alias": "anthropic"`) so its `-1h` variant applies from the first request; otherwise it applies once a response has taught the plugin the alias is Claude.
- **Claude through a `…/responses` endpoint** is only observed: no TTL rewrite and no pings, since the Anthropic rewrite has nothing to act on in a Responses body. With the `openaiCompatible` option off, a `…/responses` request only has the `x-cache-ttl` header stripped; before, it went through the Anthropic rewrite.
- **A non-Claude model behind an Anthropic-ID provider** on an OpenAI wire now follows its own profile instead of being rewritten as Claude.
- **OmniRoute** builds without PR #18255 (issue #18254) drop `prompt_cache_breakpoint`, so GPT's 12-hour cache doesn't reach OpenAI through them. The fix was merged 2026-10-27, and newer builds forward it on Chat Completions (probed 2026-12-21). Since 0.12.0 keepalive follows the TTL the response reports, so use `5m` for GPT sessions only on a build that drops the breakpoint and reports no breakdown. Caching turned off for one-off calls works either way.
- **Older GPT models** (before 5.6) are never sent the new fields, since they answer 400.

## From 0.3.x

Nothing to migrate. Update the version range in your `plugins` entry to `^0.5.0`: on 0.x, `^0.3.0` does not pick up 0.4 or 0.5.

Support for OpenAI-compatible endpoints (OpenRouter, proxies) is on by default. Claude models on `…/chat/completions` now get the TTL rewrite, cache breakpoints and keepalive pings; other models there are only observed. To turn it off, set the `openaiCompatible` plugin option to `false`. See [SUPPORTED_PROVIDERS.md](SUPPORTED_PROVIDERS.md).

## From 0.1.x

Two changes break existing habits:

1. **`/cache-ttl` is now `/cache-manager`.** The palette entry is "Cache Manager" and the old command name is gone, with no alias.
2. **Typed commands change only the current session.** `/cache-ttl 1h` used to set the global mode; `/cache-manager 1h` sets the mode for the session you are in. To change the global default, use the picker's Global section.

A global mode stored by 0.1.x is kept and takes precedence over `defaultMode`, so editing `defaultMode` alone will not change it; set it from the picker's Global section instead. There is nothing else to migrate.
