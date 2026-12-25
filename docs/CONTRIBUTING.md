# Contributing

opencode-cache-manager is an OpenCode V2 plugin. The product is the code under `src/`; `tests/` mirrors it and `scripts/` holds the one build step.

## Reporting bugs and proposing changes

Report bugs and request features in the [issue tracker](https://github.com/noppu-labs/opencode-cache-manager/issues). For a bug, include the plugin version, the OpenCode version, the provider and model, and what you expected to happen; a [debug log](#debug-log) helps. Security problems go through private reporting instead, as [SECURITY.md](../SECURITY.md) describes.

Changes come in as pull requests against `main`. Each one needs a review and a passing CI run before it merges.

Contributions are licensed under the repository's [MIT license](../LICENSE). By opening a pull request you state that you have the right to submit the change under that license, as GitHub's Terms of Service require of every contribution to a repository with a license ([section D.6](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service#6-contributions-under-repository-license)).

## Prerequisites

- [Bun](https://bun.sh) 1.4.2 or newer. CI pins 1.4.4, the version OpenCode 2.6 embeds. On Bun 1.3.x the keepalive tests, which advance fake timers by 50 minutes, can freeze the event loop on a freshly booted machine.
- An OpenCode V2 install (>= 2.0.22) if you want to try changes in the TUI.

```sh
bun install
```

## Running it from a checkout

Symlink the repo's `src/` directory (not the repo root) into OpenCode's plugins directory. OpenCode resolves `server.ts` / `tui.ts` / `rpc.ts` from the directory itself:

```sh
ln -s "$(pwd)/src" ~/.config/opencode/plugins/opencode-cache-manager
```

A checkout loads `src/ui/sidebar.tsx` directly, so no build is needed. Don't keep the npm package in `plugins` at the same time. OpenCode runs one plugin per ID, so the second copy doesn't run.

## Debug log

The `debug` plugin option writes a trace of what the plugin does to a JSONL file, one event per line. It's off by default, and off writes nothing.

```jsonc
"debug": true
```

That writes to `~/opencode-cache-manager-debug.jsonl`. Give an object to set either of these, or both:

- `path` chooses the file. It must be absolute or start with `~/`, and anything else leaves logging off. The file's folder must already exist. If the path can't be written to, nothing is written and the plugin carries on as normal.
- `bodies: true` adds response excerpts and error messages. Without it, no part of a response body is written, except the model name and stop reason a response reports, capped at 128 characters, and the response ID of a WebSocket turn. Errors are logged by name only, except one raised while the plugin switches a provider to HTTP, whose message is written in full.

```jsonc
"debug": { "path": "~/trace.jsonl", "bodies": true }
```

To trace a local build, replace the plugin's entry with a path entry, because a symlinked checkout has no entry to hold options:

```jsonc
{ "package": "/path/to/opencode-cache-manager/src", "options": { "debug": true } }
```

The option applies to the whole OpenCode process, and the instance that started last decides. On a service with several projects, set it in the global config, not a project's. Saving a changed option takes effect straight away, with no restart. If it doesn't, run `opencode service restart`.

The file holds metadata such as status, sizes, token counts, model, session IDs, the project directory, and URLs without their query string. Request bodies are never written, apart from `role` and `cache_control` values of up to 16 characters in the breakpoint survey. A proxy with a key in its URL path will have that key in the file, so check the file before sharing it.

`bodies: true` adds up to 600 characters from each end of a response when no usage could be read from it, the first 600 characters of a failed response, and error messages capped at 600 characters. That can include conversation text.

A new file is created readable only by you, and an existing file keeps its permissions. The file grows until you delete it, so turn the option off when you're done.

## Before opening a pull request

If users will notice the change, add an entry to [CHANGELOG.md](../CHANGELOG.md) under `[Unreleased]` in the same pull request. Write it for users of the plugin: what is different, what they have to do and which setting to change, in one to three short sentences. Breaking changes go first, marked `**Breaking:**`. CI, tests, refactors, dev dependencies and docs-only edits need no entry unless users notice them.

Run the same checks CI runs (`.github/workflows/ci.yml`):

```sh
bun run fmt:check   # oxfmt --check (bun run fmt rewrites in place)
bun run lint        # oxlint, type-aware, all five rule categories (bun run lint:fix applies fixes)
bun run typecheck   # tsc -p . (strict, noEmit) over src/, tests/ and scripts/
bun test            # all suites in tests/
```

`bun test` includes a package smoke test: it runs `npm pack`, replays the entrypoint resolution OpenCode performs for an npm plugin (`Bun.resolveSync("<name>/server" | "<name>/tui" | "<name>/rpc")` against the extracted tarball) and checks the shipped files are byte-identical to the tested sources, including the compiled sidebar matching a fresh build.

The `codeql` workflow (`.github/workflows/codeql.yml`) also scans the TypeScript sources and the workflows themselves with CodeQL on every pull request, every push to `main` and once a week. Findings show up on the pull request and under the repository's Security tab.

## Property tests and fuzzing

The request rewrites, response parsers and user-input parsing also have [fast-check](https://fast-check.dev) property tests, in `*.property.test.ts` files next to each module's tests. Shared generators are in `tests/helpers/arbitraries.ts` and shared walkers and assertions in `tests/helpers/properties.ts`. Import fast-check as `import * as fc from 'fast-check'`. `fc.assert` returns a Promise even for a synchronous property, so make the test `async` and `await` it; `bun run lint` flags a missing `await` (`no-floating-promises`).

`bun test` runs every property 100 times. `bun run fuzz` runs only the property tests, 1,000 times each (`FC_NUM_RUNS` overrides the count; `tests/helpers/fc-setup.ts` applies it, preloaded through `bunfig.toml`). The `fuzz` workflow runs 1,000 on every pull request and push to `main`, and 10,000 every Monday.

A failure prints a seed, a path and the smallest failing input. Reproduce it by passing `{ seed, path }` as the second argument to that `fc.assert`. If it is a real bug, fix it and add the input as an example-based test in the module's normal test file.

## Dependencies

The package has no runtime dependencies of its own. What it imports at runtime (`@opencode/plugin`, `@opentui/core`, `@opentui/solid`, `solid-js`) is declared under `peerDependencies` and provided by OpenCode. Everything under `devDependencies` is tooling: the type checker, linter, formatter, test libraries, and pinned copies of the peers to build and test against.

A dependency is added or changed only in a pull request, where it is reviewed like any other change.

Dependencies come from the npm registry through `bun install`. `package.json` declares them and `bun.lock` pins the exact versions and integrity hashes of the whole tree; both are committed. CI installs with `--frozen-lockfile --ignore-scripts`, so it uses exactly the locked versions and runs no package's install script. GitHub Actions are pinned to a commit SHA.

Dependabot tracks updates: it opens weekly pull requests for npm packages and GitHub Actions (`.github/dependabot.yml`) and raises security updates as advisories appear. `overrides` in `package.json` holds a transitive dependency at a patched version when its parent hasn't moved yet. When the only fix is a major version its parents can't use, `osv-scanner.toml` ignores the advisory with a reason and an `effectiveUntil` date, so OpenSSF Scorecard and `osv-scanner` stop reporting it until that date. Remove the entry once the fix can be overridden.

`@opencode/plugin` pins `@opencode/theme`, and `@opencode/theme` and `@opentui/solid` pin `@opentui/core`, all to exact versions. Dependabot bumps `@opencode/*` and `@opentui/*` together, each to its latest, which is usually the version those pins name. When `@opentui/*` is ahead of the pin, two copies of `@opentui/core` get installed, `bun run lint` fails on `src/ui/sidebar.tsx`, and `tests/host-packages.test.ts` names the version to set by hand on the Dependabot branch. Dependabot skips `solid-js` major updates until `@opentui/solid` supports Solid 2 ([#60](https://github.com/noppu-labs/opencode-cache-manager/issues/60)).

## Layout

```
src/
├── server.ts      # server entry: wires the command, HTTP and WebSocket hooks, provider transform and RPC handlers
├── tui.ts         # TUI entry: palette + slash command, sidebar
├── rpc.ts         # the RPC contract (settings, keepalive snapshot, events)
├── config/        # settings shape, defaults, option parsing, layer merging
├── constants/     # Anthropic and OpenAI wire values, keepalive timings, SubQ Savant defaults
├── models/        # shared types (TTL modes, usage, keepalive snapshot)
├── controllers/   # /cache-manager command and RPC handlers
├── middleware/    # http.request / http.response / experimental.ws.handshake / ws.send / ws.receive hooks
├── services/      # TTL rewrite, request classification, socket frames and turns, keepalive engine, ping alignment, usage parsing, settings store
├── ui/            # picker, typed command, sidebar
└── utils/         # small shared helpers
tests/             # mirrors src/
scripts/           # build-sidebar.ts, capture-sidebar.ts and its capture/ modules
docs/              # this file, UPGRADE.md, examples/ (sample provider configs), design notes
```

Where things go:

- Entry files (`src/server.ts`, `src/tui.ts`) only wire parts together. Logic belongs in `services/`, `controllers/` or `middleware/`.
- `services/` holds the core logic and should stay testable without a host. `controllers/` handle user input (commands, RPC) and delegate to services. `middleware/` holds the HTTP and WebSocket hooks.
- Types shared by more than one module go in `models/`; fixed values go in `constants/`.
- Anything rendered in the TUI goes in `ui/`. Keep formatting pure (`sidebar-lines.ts`) and separate from the Solid component.
- Each source file with logic gets a test file at the matching path under `tests/`. `tests/server.test.ts` and `tests/tui.test.ts` only cover what needs the plugin host.

## The sidebar build

`src/ui/sidebar.tsx` is the only JSX file. OpenCode runs the Solid JSX transform only on files outside `node_modules`, so for the npm package `bun run build` compiles it to `src/ui/sidebar.compiled.js` (gitignored, shipped in the tarball) and `tui.ts` loads that copy when installed from npm. The build also runs on `prepack`. There is no other build output and no `dist/`.

## Sidebar images

The `docs/images/sidebar*.svg` images in the README are rendered from `src/ui/sidebar.tsx`, not drawn by hand. `scripts/capture-sidebar.ts <screen>` renders one screen with OpenTUI's test renderer from sample snapshots (`scripts/capture/screens.tsx`) and OpenCode's default dark theme, and prints it as truecolor ANSI. Charm's [freeze](https://github.com/charmbracelet/freeze) turns that into an SVG. freeze is a contributor tool, not a package dependency, and CI does not run it:

```sh
brew install charmbracelet/tap/freeze   # other package managers: see the freeze README
```

After changing the sidebar component or a screen's samples, regenerate all the images (`sidebar*.svg` and `picker.svg`) and commit them. A change to `src/ui/picker.ts` or `scripts/capture/picker-dialog.tsx` needs it too:

```sh
bun scripts/capture-sidebar.ts --all
```

`tests/scripts/capture-sidebar.test.ts` checks the rows each screen renders, so a change in the sidebar that affects the images fails the suite until the samples are updated. The picker image (`docs/images/picker.svg`) is generated too, by the `picker` screen. The picker is OpenCode's own dialog, which this repo can't render, so `scripts/capture/picker-dialog.tsx` draws a lookalike with dimensions and colours taken from OpenCode's dialog-select and theme source at a pinned version (named in the file's comment). The rows come from the real `settingsOptions()`, and the title, placeholder and reset option from constants exported by `src/ui/picker.ts`.

Before a release, compare `picker.svg` with a real screenshot of the picker in OpenCode for dimensions and colours, and update the lookalike if OpenCode's dialog has changed.

## Rules worth knowing

- Anthropic requires 1h breakpoints to come before 5m ones in a request. Any change to TTL assignment must preserve that ordering.
- `1h` and `hybrid` requests must carry `anthropic-beta: extended-cache-ttl-2025-04-11`, merged with any existing beta values.
- The `x-cache-ttl` header is a per-model override sentinel: read it, apply it, strip it before the request leaves.
- A new public entry point needs an `exports` entry in `package.json` pointing into `src/`; the smoke test checks the tarball resolves it.

## Releases

Releases are tagged by `.github/workflows/release.yml`; nobody runs `git tag` by hand.

1. A pull request into `main` bumps `version` in `package.json` and moves the entries under `[Unreleased]` in `CHANGELOG.md` into a new `## [X.Y.Z] - YYYY-MM-DD` section, leaving `[Unreleased]` empty. Merging it is the decision to release.
2. Every push to `main` triggers `release.yml`. That run reads the version from the pushed commit and stops after that check if `vX.Y.Z` already exists, so pushes that don't bump the version release nothing. Otherwise it runs the `quality` and `build` jobs against the merge commit as a pre-check. The `tag` job then creates the annotated tag `vX.Y.Z` on that commit and dispatches `release.yml` at the tag. This run publishes nothing.
3. The dispatched run at the tag is the one that publishes. Provenance records `refs/tags/vX.Y.Z`.

If the pre-check fails, no tag exists. Fix the problem in another pull request; the next push to `main` with the same version tries again.

Every release publishes to the npm `latest` tag, including a version like `X.Y.Z-rc.N`.

### Retries

- In the run started by the push to `main`, use "Re-run failed jobs". "Re-run all jobs" re-reads the version, sees that the tag already exists, and stops green without dispatching.
- In the publishing run at the tag, either "Re-run failed jobs" or a new dispatch works. Always pass `--ref` at the tag so provenance records the tag:

  ```sh
  gh workflow run release.yml --ref vX.Y.Z -f tag=vX.Y.Z
  ```

- If the `tag` job failed after it created the tag, "Re-run failed jobs" runs it again. When the tag is on the same commit and has no release and no active run, the job dispatches the publishing run again. If the tag is on another commit, the job fails and nothing is dispatched.

If the `tag` job could not create the tag, push it by hand. The tag push starts the publishing run:

```sh
git tag -s vX.Y.Z <sha> -m vX.Y.Z && git push origin vX.Y.Z
```

Tags created by the workflow are annotated and unsigned.

### Repository rulesets

The workflow cannot protect itself, so two rulesets live in the repository settings. `main` requires a pull request with a review and the CI check. `release tags` covers `refs/tags/v*` and blocks update, deletion and non-fast-forward, so a release tag never moves or disappears. It does not restrict creation: a repository ruleset cannot list the GitHub Actions app as a bypass actor, and the `tag` job creates tags with `GITHUB_TOKEN`. A hand-pushed tag still has to point at a commit on `main` and match the `package.json` version, or `build` stops it before anything is published.

### What a release publishes

`release.yml` tests, packs, publishes both npm names (`@noppu-labs/opencode-cache-manager` and `opencode-cache-manager`) through npm OIDC trusted publishing, and opens a GitHub Release with the tarball, its build provenance attestation and checksums. No npm token is stored anywhere, and nothing is published by hand.
