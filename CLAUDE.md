# opencode-cache-manager

OpenCode V2 plugin that manages the prompt cache of Claude and OpenAI GPT-5.6+: it rewrites outgoing requests to control the TTL (`5m` default, `1h`, or `hybrid`), per session, and keeps idle sessions' caches warm with hidden keepalive pings. A cache profile (`anthropic`, `openai` or `implicit`) decides how a model is managed; on Claude, `hybrid` is 1h on tools + system and 5m on messages, on GPT-5.6+ it is a 12h breakpoint at the end of the system prompt. It works on three wires: the Anthropic Messages wire, OpenAI Chat Completions (`POST …/chat/completions`: OpenRouter, proxies such as OmniRoute) and the OpenAI Responses API (`POST …/responses`: OpenCode's native `openai` provider). Claude and GPT-5.6+ models get managed. SubQ Savant, and models with a `keepWarm` entry, are `implicit` but kept warm: never rewritten, pinged on an estimated lifetime. Every other model is only observed (sidebar `cached` row, never pinged). Published to npm as both `@noppu-labs/opencode-cache-manager` and `opencode-cache-manager`.

## Commands

```sh
bun install
bun test             # all tests in tests/
bun run fuzz          # property tests only, FC_NUM_RUNS times each (default 1000)
bun run typecheck    # tsc -p . (noEmit, strict), covers src/, tests/ and scripts/ with Bun types
bun run build        # compiles src/ui/sidebar.tsx to src/ui/sidebar.compiled.js (also runs on prepack)
bun run lint         # oxlint, all five categories (correctness, suspicious, pedantic, style, restriction), type-aware
bun run lint:fix     # oxlint --fix
bun run fmt          # oxfmt, rewrites files in place
bun run fmt:check    # oxfmt --check, what CI runs
```

Lint is type-aware through `oxlint-tsgolint`; type checking itself stays with `tsc` (`bun run typecheck`). Fix a finding rather than silence it. When a rule can't apply to one line, use `// oxlint-disable-next-line <rule> -- <reason>`. Turning a rule off, everywhere or for `tests/**`, is a change to `.oxlintrc.json`.

Runtime is Bun (>= 1.3). The `.ts` sources ship as-is and OpenCode loads them directly, with one exception: OpenCode only runs the Solid JSX transform on files outside `node_modules`, so `bun run build` compiles `src/ui/sidebar.tsx` into `src/ui/sidebar.compiled.js` (gitignored, shipped in the tarball), and `tui.ts` loads that copy when installed from npm.

Run the tests on Bun 1.4.2 or newer; CI pins 1.4.4, the version OpenCode 2.6 embeds. On Bun 1.3.x, advancing fake timers further than the machine's uptime freezes the event loop, and the keepalive tests advance 50 minutes, so they hang on freshly booted CI runners while passing on a long-running laptop.

## Code intelligence indexes

GitNexus and CodeGraph indexes live in `.gitnexus/` and `.codegraph/` (both gitignored). To refresh them:

```sh
codegraph sync
gitnexus analyze --no-stats --index-only
```

Always pass `--index-only` to `gitnexus analyze`. Without it, GitNexus writes skill files to `.claude/skills/gitnexus/` and rewrites its section of this file and `AGENTS.md`. The same skills are already installed at user level and the MCP server is available, so these copies aren't wanted here.

## Layout

The code follows a standard modular TypeScript layout under `src/`, mapped onto what a plugin does. Follow it for all new code.

```
src/
├── server.ts                  # server entry: builds the parts and registers them with OpenCode
├── tui.ts                     # TUI entry: palette, slash command, registers the sidebar
├── rpc.ts                     # RPC contract and client type (public export, so it stays a top-level entry)
├── config/
│   ├── settings.ts            # Settings type, defaults, option parsing, layer merging
│   └── model-patterns.ts      # parseCacheProfiles: cacheProfiles option (pattern -> anthropic/openai/implicit or { keepWarm: ttl }; substring or /regex/flags) -> ProfilePattern[]
├── constants/
│   ├── anthropic.ts           # beta header name and value, x-cache-ttl header name, /messages suffix, Anthropic provider IDs
│   ├── debug.ts               # debug option: default filename, ~/ prefix, excerpt and field caps, file mode, instance ID length
│   ├── keepalive.ts           # TTL_MS, PING_OFFSET_MS, HIT_RATIO, PING_PROMPT, ...
│   ├── savings.ts             # savings ledger: price multipliers per token kind and TTL, models.dev and catalog timeouts
│   ├── openai.ts              # /chat/completions and /responses suffixes, Claude-model and GPT-5.6+ regexes, OpenAI TTL per mode, finish-reason map, WebSocket event names, compaction trigger item, cache-field rejection pattern
│   ├── sse.ts                 # SSE_DATA_PREFIX
│   ├── subq.ts                # SubQ Savant: model-name regex and assumed cache lifetime
│   └── units.ts               # time units, THOUSAND, MILLION, PERCENT
├── models/
│   ├── cache.ts               # CacheTtlMode, Ttl, CacheUsage, Wire, CacheProfileId, ModelRef, ResponseIdentity, ObservedResponse, ResponseParsers, KeepWarmReason, KeepWarm, ProfileMatch, ProfilePattern
│   ├── profile.ts             # CacheProfile interface and RewriteContext
│   ├── savings.ts             # WriteBasis, ModelPrice, LedgerCounters, LedgerTotals, SavingsReadout
│   ├── keepalive.ts           # KeepaliveSnapshot, KeepaliveRecord, KeptWarm, PrimaryMessages, CacheReadout, SkipReason, PingSkip, TtlSource, RequestKind
│   ├── socket.ts              # WsHandshakeEvent, WsSendEvent, WsReceiveEvent: the socket hook events' fields the plugin uses
│   └── storage.ts             # KV and ScannableKV plugin storage interfaces
├── controllers/
│   ├── command.ts             # server /cache-manager handler
│   ├── command-args.ts        # /cache-manager argument parsing (shared with the TUI)
│   └── rpc-handlers.ts        # getSettings / setGlobal / setSession / resetSession / getKeepalive
├── middleware/
│   ├── request.ts             # http.request hook: classification, ping alignment, TTL rewrite, breakpoint injection, request bookkeeping, local answers to skipped pings, requests other plugins answered left alone
│   ├── response.ts            # http.response hook: usage observation and profile learning; responses to requests other plugins answered are ignored
│   ├── ws-handshake.ts        # experimental.ws.handshake hook: strips x-cache-ttl from the WebSocket handshake and keeps its mode for the session's next frame
│   ├── ws-send.ts             # experimental.ws.send hook: socket turn classification, frame breakpoint rewrite, request bookkeeping, alignment record for pings
│   └── ws-receive.ts          # experimental.ws.receive hook: output item count, usage observation and profile learning from socket events, breakpoint-rejection back-off
├── services/
│   ├── keepalive-engine.ts    # scheduling engine
│   ├── savings-math.ts        # pure savings maths: ping cost and avoided cost in input-token units and USD, totals -> readout
│   ├── model-prices.ts        # PriceBook: model price from the OpenCode catalog, tiered by context size
│   ├── models-dev.ts          # ModelsDevPrices: opt-in models.dev prices, cached daily in plugin storage
│   ├── fetch-json.ts          # fetchJson: GET with a timeout, parsed as JSON (the models.dev fetch)
│   ├── ledger-store.ts        # storage-backed per-session ledger totals
│   ├── keepalive-store.ts     # storage-backed records of armed sessions, so a schedule outlives a plugin reload; each owned by the process and directory that wrote it; one adjusted at startup is stored again
│   ├── savings-ledger.ts      # SavingsLedger: records ping costs and rescued stretches per session
│   ├── ping-tracker.ts        # which generate calls are pings, their response promises, and the record of pings answered locally
│   ├── ping-answer.ts         # local answer to a skipped ping: per-wire SSE stream, marker header, ping-prompt check
│   ├── settings-store.ts      # storage-backed SettingsStore and the deleted-session sweep (settings, ledger and keepalive keys, one lookup per session)
│   ├── cache-ttl.ts           # TTL rewrite of the request body and beta header merge (both wires)
│   ├── cache-control.ts       # cache_control block helpers shared by both wires
│   ├── openai-cache-ttl.ts    # openai-chat TTL rewrite and breakpoint injection
│   ├── openai-breakpoints.ts  # stripBreakpoints: prompt_cache_breakpoint removal on both OpenAI wires
│   ├── openai-responses-cache.ts # openai-responses input walking: breakpoint targets on messages and tool output
│   ├── profiles/              # one CacheProfile per provider: anthropic.ts, openai.ts, implicit.ts; index.ts maps profile ID -> profile
│   ├── classify.ts            # wire + cache profile (anthropic/openai/implicit) classification on all three wires (Messages-wire requests from non-Anthropic provider IDs are classified by model), Anthropic endpoint detection, request routing (routeRequest, shouldInject, canBePinged, dependsOnLearning), socket turn classification (classifySocketTurn), stored sessions checked against the current config (resumeUnderConfig)
│   ├── model-patterns.ts      # matchProfilePatterns: first pattern matching <providerID>/<id> gives the profile and any keep-warm lifetime
│   ├── profile-store.ts       # profiles learned from responses, kept in memory and plugin storage
│   ├── ping-alignment.ts      # aligning a ping's messages (or Responses input) with the last primary request; holes keep the ping's own item
│   ├── request-info.ts        # buildRequestInfo: what the engine is told of a sent turn (requested TTL, split, what keeps the model warm), shared by HTTP and socket
│   ├── response-report.ts     # reportResponse: traces a parsed response and tells the engine, shared by HTTP and socket
│   ├── socket-frame.ts        # rewriteSocketFrame (breakpoints on a response.create frame; none on hybrid continuations) and isBreakpointRejection
│   ├── socket-turns.ts        # SocketTurns: per-session socket state (handshake mode, turn in flight, alignment record) and the back-off flag
│   ├── transport.ts           # providersToForceHttp: WebSocket providers with a model the openai profile manages, for the websocket-off transform
│   ├── response-observer.ts   # observeResponseUsage: response tee that feeds a ResponseParsers set
│   ├── usage.ts               # Anthropic usage/SSE parsing and response model identity (ANTHROPIC_PARSERS), shared helpers: contextTokens, hasCacheActivity, grantedTtl, readEphemeralBreakdown
│   ├── usage-openai.ts        # openai-chat usage, finish reason and model identity parsing (OPENAI_PARSERS)
│   └── usage-responses.ts     # openai-responses usage, status and model parsing (RESPONSES_PARSERS), and of one socket event (observeResponsesEvent)
├── ui/
│   ├── command.ts             # TUI /cache-manager runner (typed arguments, toasts)
│   ├── picker.ts              # Session/Global picker
│   ├── snapshot-feed.ts       # keepalive snapshots for the sidebar, fed by RPC events
│   ├── located-rpc.ts         # withLocation: RPC client wrapper that targets the session's plugin instance
│   ├── claude-agent.ts        # claudeAgentSidebar: a Claude Agent session's cache readout, from the host's session data
│   ├── sidebar.tsx            # Solid sidebar component; the only JSX file
│   ├── sidebar.compiled.js    # build output of sidebar.tsx (gitignored, shipped)
│   ├── sidebar.compiled.d.ts  # types for the compiled output
│   └── sidebar-lines.ts       # pure sidebar line formatting
└── utils/
    ├── debug-log.ts           # dbg and helpers: appends the JSONL trace of the debug option; holds module-level state (the active options), unlike the rest of utils/
    ├── format.ts              # formatRemaining, formatTokens, formatCompactTokens, errorMessage
    ├── is-record.ts
    ├── node-modules.ts        # isInsideNodeModules: whether a module URL was loaded from node_modules
    ├── is-process-alive.ts    # whether a process is running under a PID
    ├── model-key.ts           # modelKey: <providerID>/<id> of a ModelRef
    ├── num.ts                 # finite-number coercion for usage fields
    └── request-path.ts        # POST-to-path-suffix check used by the classifier
scripts/
├── build-sidebar.ts           # compiles src/ui/sidebar.tsx to src/ui/sidebar.compiled.js
├── capture-sidebar.ts         # renders the sidebar for docs/images/*.svg (ANSI out, or --all through freeze)
└── capture/
    ├── ansi.ts                # CapturedFrame -> truecolor ANSI rows
    ├── picker-dialog.tsx      # lookalike of OpenCode's dialog-select, for the picker image
    └── screens.tsx            # sample snapshots and the screen list
docs/examples/                 # sample opencode.jsonc provider configs: anthropic, openrouter, openai-compatible, openai
tests/                         # mirrors src/ (tests/services/usage.test.ts tests src/services/usage.ts); *.property.test.ts are fast-check properties
```

Other top-level files:

- `tests/server.test.ts`, `tests/tui.test.ts` - integration suites that run each entry's `setup` against a mock host.
- `tests/helpers/` - shared test fixtures (sample Anthropic and OpenAI bodies and usage, SSE builders, request builders, in-memory storage), plus `tests/helpers/arbitraries.ts` (fast-check generators), `tests/helpers/properties.ts` (shared walkers and assertions) and `tests/helpers/fc-setup.ts` (applies `FC_NUM_RUNS`; preloaded by `bunfig.toml`).
- `tests/host-packages.test.ts` - checks that the `@opencode/*` and `@opentui/*` devDependencies match the exact pins between them; on a failing Dependabot bump it names the version to set.
- `tests/opencode-config.test.ts` - checks that every `docs/examples/*.jsonc` parses and that each of its `-1h` variants rewrites to 1h (to a 12h breakpoint on the Responses example).
- `tests/toolkit-page.test.ts` - checks every text and list in `docs/toolkit-page.yaml` against the toolkit site's length limits.
- `tests/package-smoke.test.ts` - runs `npm pack` and resolves `<name>/server|tui|rpc` against the tarball the way OpenCode does.
- `docs/examples/` - sample provider configs with `-1h` model variants and commented plugin options, one per endpoint kind: `opencode.anthropic.jsonc`, `opencode.openrouter.jsonc`, `opencode.openai-compatible.jsonc`, `opencode.openai.jsonc` (not shipped). Add new examples there; the config test picks up every `.jsonc` file.
- `CHANGELOG.md` - what changed for users in each release, in Keep a Changelog format (shipped in the package).
- `docs/` - `CONTRIBUTING.md`, `UPGRADE.md`, `SUPPORTED_PROVIDERS.md` (endpoints, Claude classification and per-provider caching, linked from the README), `ARCHITECTURE.md` (actors, actions and every external interface), `SECURITY_ASSESSMENT.md` (risks and what the code does about each), `GOVERNANCE.md` (maintainers, roles and who has access to what), README images in `images/` (the sidebar SVGs are generated by `bun scripts/capture-sidebar.ts --all`, which needs Charm's `freeze`; `picker.svg` is generated too, as a lookalike of OpenCode's dialog), and design notes under `superpowers/`.

Where new code goes:

- Entry files (`src/server.ts`, `src/tui.ts`) only wire parts together. Logic belongs in `services/`, `controllers/` or `middleware/`.
- `controllers/` handle user-facing input (commands, RPC calls) and delegate to services. `middleware/` holds the HTTP and WebSocket hooks. `services/` holds the core logic and should stay testable without a host.
- Types used by more than one module go in `models/`; a type used by one module stays next to it. Fixed values go in `constants/`, not inline.
- Configuration (settings shape, defaults, option parsing) goes in `config/`.
- `utils/` is for small pure helpers with no domain knowledge. Don't duplicate a helper; move it here.
- Anything rendered in the TUI goes in `ui/`. Keep formatting pure (`sidebar-lines.ts`) and separate from Solid components.
- Each source file with logic gets a unit test file at the matching path under `tests/`; files that only declare types, constants or schemas (`models/keepalive.ts`, `models/socket.ts`, `models/storage.ts`, `constants/`, `rpc.ts`) need none, and `ui/sidebar.tsx` can only run inside the TUI host, so its logic lives in `sidebar-lines.ts`. Split test files by area rather than growing one large file.
- A rewrite, parser or input check with a rule that holds for every input gets a property in `tests/<path>/<module>.property.test.ts`; reuse the generators in `tests/helpers/arbitraries.ts`.
- Test behaviour in the unit test of the module that owns it. `tests/server.test.ts` and `tests/tui.test.ts` only check what needs the plugin host: registration, setup-time option and storage reads, events emitted, keepalive round trips through both hooks and the engine, and cleanup.
- A local checkout is loaded by symlinking `src/` (not the repo root) into `~/.config/opencode/plugins/`: OpenCode resolves a plugin directory by file path, not through `package.json` `exports`.
- No `dist/` and no `@types/`. The only build output is `src/ui/sidebar.compiled.js`; keep any further compile step out unless it solves the same problem (code the host will not transform under `node_modules`).

## Rules

- Anthropic requires 1h breakpoints to come before 5m ones in a request. Any change to TTL assignment must preserve that ordering.
- `1h` / `hybrid` requests must carry `anthropic-beta: extended-cache-ttl-2025-04-11`, merged with any existing beta values. This applies to Claude on all wires; some OpenAI-compatible proxies (OmniRoute) need it for 1h to take effect. GPT requests never get it.
- The `x-cache-ttl` header is a per-model override sentinel: read it, apply it, strip it before the request leaves. On the OpenAI wires this holds for `implicit` models too (strip it, rewrite nothing else).
- `prompt_cache_options` and `prompt_cache_breakpoint` are only ever sent to a model the `openai` profile matched (name regex on the model ID or `body.model`, or a `cacheProfiles` entry): older GPT models answer 400. A learned `openai` entry never widens the regex, since a router alias can pick an older model on its next turn. Never send `prompt_cache_options` on primary, compaction or ping requests (explicit mode disables the automatic tail cache); 12h is always a `ttl` on a breakpoint, only one-off calls get `{ mode: "explicit" }`.
- On the Messages wire only `ANTHROPIC_PROVIDER_IDS` are trusted as Claude; any other provider is classified by model, and a non-Claude model is never rewritten, and pinged only with a `keepWarm` entry.
- `learnFromResponse` keeps learning `implicit` for a model whose response names a non-matching identity, so a stale `openai` entry cannot survive (a wrong `openai` classification is a 400 on the user's turn).
- `files` ships `src/` and `tsconfig.json` includes `src/`, so new files under `src/` need no packaging changes. A new public entry point needs an `exports` entry pointing into `src/`; the smoke test checks the tarball resolves it.
- Releases go through `.github/workflows/release.yml` with npm OIDC trusted publishing. A push to `main` whose `package.json` version has no `v*` tag yet is pre-checked, tagged, and published from a run dispatched at the tag. Do not tag or publish by hand.
- The release workflow and the package smoke test pack with `--ignore-scripts`, so they run `bun run build` explicitly. Keep that if the pack command changes.
- In the docs, show the sidebar and the picker as generated SVGs, never as text blocks or hand-drawn images. For a new state, add a screen to `scripts/capture/screens.tsx` and a test of its rows in `tests/scripts/capture-sidebar.test.ts`. After any change to a screen, the sidebar or the picker, run `bun scripts/capture-sidebar.ts --all` and commit the SVGs. The image's alt text repeats the values it shows.
- Every user-visible change gets an entry in `CHANGELOG.md` under `[Unreleased]`, in the same pull request. Write it for users of the plugin: what is different, what they have to do, which setting to change. Use one to three short sentences, and put breaking changes first, marked `**Breaking:**`. A pull request that bumps the version moves those entries into a dated section for it (`## [x.y.z] - YYYY-MM-DD`) and leaves `[Unreleased]` empty. CI, tests, refactors, dev dependencies and docs-only edits need no entry unless users notice them.
- A change to features, install steps or requirements also updates `docs/toolkit-page.yaml`, the plugin's page on toolkit.noppu.com.
- A change to a hook, an external interface (package exports, plugin options, the command, the RPC contract, storage keys, the `x-cache-ttl` header) or the keepalive rules also updates `docs/ARCHITECTURE.md`, and `docs/SECURITY_ASSESSMENT.md` when it changes a risk or a safeguard.
- Run `bun run fmt:check`, `bun run lint`, `bun test` and `bun run typecheck` before calling work done.

<!-- prettier-ignore-start -->
<!-- gitnexus:start -->
# GitNexus — Code Intelligence

This project is indexed by GitNexus as **opencode-cache-manager**. Use the GitNexus MCP tools to understand code, assess impact, and navigate safely.

> Index stale? Run `node .gitnexus/run.cjs analyze --index-only` from the project root — it auto-selects an available runner. No `.gitnexus/run.cjs` yet? `npx gitnexus analyze` (npm 11 crash → `npm i -g gitnexus`; #1939).

## Always Do

- **MUST run impact analysis before editing any symbol.** Before modifying a function, class, or method, run `impact({target: "symbolName", direction: "upstream"})` and report the blast radius (direct callers, affected processes, risk level) to the user.
- **MUST run `detect_changes()` before committing** to verify your changes only affect expected symbols and execution flows. For regression review, compare against the default branch: `detect_changes({scope: "compare", base_ref: "main"})`.
- **MUST warn the user** if impact analysis returns HIGH or CRITICAL risk before proceeding with edits.
- When exploring unfamiliar code, use `query({search_query: "concept"})` to find execution flows instead of grepping. It returns process-grouped results ranked by relevance.
- When you need full context on a specific symbol — callers, callees, which execution flows it participates in — use `context({name: "symbolName"})`.
- For security review, `explain({target: "fileOrSymbol"})` lists taint findings (source→sink flows; needs `analyze --pdg`).

## Never Do

- NEVER edit a function, class, or method without first running `impact` on it.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis.
- NEVER rename symbols with find-and-replace — use `rename` which understands the call graph.
- NEVER commit changes without running `detect_changes()` to check affected scope.

## Resources

| Resource | Use for |
|----------|---------|
| `gitnexus://repo/opencode-cache-manager/context` | Codebase overview, check index freshness |
| `gitnexus://repo/opencode-cache-manager/clusters` | All functional areas |
| `gitnexus://repo/opencode-cache-manager/processes` | All execution flows |
| `gitnexus://repo/opencode-cache-manager/process/{name}` | Step-by-step execution trace |

<!-- gitnexus:end -->
<!-- prettier-ignore-end -->
