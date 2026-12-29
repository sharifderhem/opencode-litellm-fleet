# AGENTS.md — opencode-litellm-fleet

Context that is not obvious from reading the code. For usage and options see `README.md`;
for release history see `CHANGELOG.md`.

## What this is

An open-source **OpenCode plugin** (npm `opencode-litellm-fleet`, MIT) that the team's developers
load into OpenCode. It talks to the AI Hub (`https://rts.ai-hub.center`) and does four things:

1. **Notifications** from the dashboard backend's fleet feed (`ai-dashboard/backend/modules/fleet/`
   in the AI-Hub monorepo), with acknowledgments. Polls about every 90 s.
2. **Skills**: sync of LiteLLM's skill catalog (`/claude-code/plugins`) into
   `~/.config/opencode/skills`. Never overwrites or removes personal or locally modified skills.
3. **MCP**: registers an in-memory remote MCP server `fleet-litellm` (the gateway's `/mcp`, base URL
   minus `/v1`, header `x-litellm-api-key: Bearer <key>`). Never written to the user's config.
4. **Model metadata**: prices and context limits from LiteLLM `/model/info`.

Only OpenCode is supported (terminal, desktop, web/`serve`). Other harnesses are a future idea only.

## Not in this monorepo's git

This repo is cloned at `AI-Hub-1/opencode-fleet-notify/` but is **gitignored by the monorepo** and has
its own remote (`github.com/sharifderhem/opencode-litellm-fleet`). Commit and push here, not in the
monorepo. Project status and the compatibility matrix live in the monorepo at
`docs/fleet_docs/plan.md` (and `features_research.md`); update them there.

## Two OpenCode generations in one package

OpenCode has two incompatible plugin APIs and the package serves both from one entry:

- **V1** (OpenCode 1.18.29+, uses `@opencode-ai/plugin`): `server()` and a legacy `tui()`.
  Files: `legacy.ts`, `legacy-features.ts`, `legacy-tui.ts`.
- **V2** (OpenCode 2.x, uses `@opencode/plugin`): default export `{ id, setup(ctx) }`.
  Files: `index.ts`, `features.ts`, `notifications.ts`, `tui.ts`, `rpc.ts`, `config.ts`.
- `index.ts` exports both: `{...Plugin.define(...), server: withLegacyFeatures(FleetNotify)}`.
- V2 2.x also reads the old singular `plugin`/`provider` config through a normalization layer; docs
  show plural. Both work today.

When fixing a feature, check whether the V1 and V2 copies both need it (`features.ts` vs
`legacy-features.ts` duplicate logic on purpose; they share `gateway.ts`, `skills.ts`, `mcp.ts`, `health.ts`).

## Important files

| File | Purpose |
|---|---|
| `src/index.ts` | V2 entry: setup, `/fleet-doctor`, `/fleet-ack`, wires notifications + features + update check |
| `src/legacy.ts` | V1 notifications (toast, session inject, ack tool, state file, polling); also holds the V1 server entry |
| `src/features.ts` / `src/legacy-features.ts` | Skills + MCP + model metadata sync, V2 / V1 |
| `src/gateway.ts` | Provider selection (`selectProvider`), authenticated gateway GET, `model/info` parsing, `retryDelayMs`, `withTimeout` |
| `src/skills.ts` | Catalog fetch, zip/git download, safe extraction, ownership state (`.fleet-state.json`), locking |
| `src/mcp.ts` | The `fleet-litellm` entry shape (`MCP_NAME`, `remoteMcpConfig`, `sameMcpConfig`) |
| `src/refresh.ts` | Self-refresh of the plugin's own stale OpenCode cache entry (locate, plan, purge at exit) |
| `src/health.ts` | Own version, capability detection, per-feature status, log file, doctor report, npm update check, secret masking |
| `src/notifications.ts`, `src/config.ts` | V2 feed client / queue; URL + key discovery (`.well-known/fleet-notify`, options, env) |
| `src/management/effective.ts` | Which config key OpenCode really uses (native 2.x over 1.x). Management edits and inventory must both go through it |
| `src/rpc.ts`, `src/tui.ts`, `src/legacy-tui.ts` | Terminal UI bridge and dialogs |
| `gui/plugin.toml`, `gui/init.js` | Desktop notice dialog (plain JS, not compiled) |
| `test/*.test.mjs`, `test/all.mjs`, `test/setup.mjs` | Unit tests (`setup.mjs` isolates HOME/XDG and disables the update check) |
| `scripts/verify-features-host.mjs` | Real OpenCode host check for skills/MCP/startup behavior against a fake gateway |
| `scripts/verify-host.mjs`, `verify-desktop.mjs`, `desktop-host.cjs` | Real host check for notifications; desktop embedded-server check |
| `scripts/mock-server.mjs` | Manual fake fleet server for local development |
| `CHANGELOG.md` | Release notes; add an entry for every version |

## Behavior decisions you must not undo casually

- **Sync runs at startup only** (since 0.9.0). No timer, no new-session refresh. A feature that fails
  is retried with backoff (`retryDelayMs`: quick first, at most hourly) until it succeeds once, then
  stops. Reason: idle clients flooded LiteLLM spend logs with `list_mcp_tools` rows and Traefik with
  403s. Do not add periodic polling back without the gateway load in mind. Notifications are separate.
  Management follows the same rule: `runManagement` retries until the first successful check-in. A retry
  must never apply work twice; the Hub gives policies a new ID on every sync, so `Run.handled`
  recognizes them by content. 401/403, `not advertised` and `management:false` end the retries.
- **MCP success is checked through the host's MCP status**, and a failed connection is reconnected
  (V2: reload disabled then enabled; V1: disconnect/connect). Registration alone is not success.
- **Never break the host or other features**: notifications, skills, MCP and metadata are isolated
  in their own try/catch and each records `ok` / `skipped:<reason>` / `failed:<error>`.
- **Preserve user data**: a developer-owned `fleet-litellm` entry is kept; `mcp:false`,
  `skills:false`, `modelMetadata:false` opt out; saved config files are never rewritten.
- **Keys**: use `providerKey` (V2) and `resolveApiKey` (V1). Only the selected provider's key may go to the
  Hub. OpenCode 2.6.6 leaves `integrationID` empty for config-defined providers, so `providerKey` falls
  back to the provider ID. A saved credential wins over a key in the config, as in OpenCode itself.
- **Management state** is one file per Hub and key. A rotated key gets a new device ID (the Hub binds IDs
  to the key) and inherits only the ownership map for the same file and Hub.
- **V1 startup** awaits the plugin: notifications get 1 s (then connect in the background), `model/info` 2 s.
- **Secrets**: the LiteLLM key is never sent to skill sources (archives/git) and never logged.
  `health.ts` masks known secrets; keep using it for anything written to disk or printed.
- **Skills leave devices when they leave the catalog**, but are moved to `.fleet-removed-skills`, never deleted.
  Absence counts only in a non-empty, well-formed catalog whose `count` matches, and only for rows whose
  `gateway` field shows that this gateway offered the skill to a version with this feature. Rows without the
  field are never withdrawn: old installs must not vanish on upgrade. LiteLLM hides disabled entries from
  ordinary keys, so Disable also withdraws; admin keys still see them.
- **Skills Git sources use a batched sparse checkout.** A plain partial clone fetches each file
  lazily (about 25 s for 22 files) and used to time out. Keep it batched.
- **Management never reports a change that has no effect.** A setting overridden elsewhere is a `conflict`
  with a logged reason. Recheck the precedence in `effective.ts` against the real binary when OpenCode
  changes its config format. Linked config files are inventory-only and are never written.
- **Hub contract**: the Hub rejects unknown fields and values it does not know (HTTP 422 loses the whole
  check-in). Do not add fields to sync/report without a discovery flag from the Hub.
- **Feed forward-compat**: the plugin ignores feed item types other than `notification`. Any new
  item type (for example a command) must be a deliberate, allowlisted feature, never remote code.

- **Keep the install small.** `@opencode/plugin` and `@opencode-ai/plugin` are types only: use `import type`.
  Importing them at run time (even for the identity helpers `define()` and `tool()`) pulls in about 460 MB. Only
  `fflate` and `jsonc-parser` ship. V1 tool arguments are plain JSON Schema (accepted by 1.18.29 and 1.19.6).
  The TUI entry must not import `solid-js` or `@opentui/*`: a second copy breaks the host's UI.
- **One MCP follow-up report.** Check-in runs before MCP connects, so `run.followUp` sends one `report` with empty
  `results` once the host's MCP status settles (60 s limit), only if it changed. It is best effort, never retried.

## Gotchas

- **Compiled JS must ship.** `dist/` is gitignored but published (`prepack` runs the build). OpenCode
  desktop runs plugins on embedded Node, which cannot resolve `.js` imports to `.ts` like Bun does.
  Tests run the TypeScript source through `scripts/ts-loader.mjs`; always `npm run build` before
  host or desktop checks.
- **OpenCode never refreshes `name@latest`** once cached (1.x never; 2.x only from 2.4.0). Since 0.9.1
  the plugin heals itself (`src/refresh.ts`): when the update check sees a newer release it deletes
  its own `opencode-litellm-fleet@latest` cache entry (both `npm/` and `packages/` layouts) **at process
  exit**, found from `import.meta.url`, so the next start reinstalls. Rules to keep: only the exact
  `@latest` entry under `.../opencode/{npm,packages}/`, never pins/local paths/other plugins, never
  while running (lazy imports and the separate TUI load), skip entries already holding the latest copy,
  check npm on each startup and re-arm only on a fresh newer result. Developers on 0.8.x or older still need
  one manual clear (`rm -rf ~/.cache/opencode/{npm,packages}/opencode-fleet-notify@*`). Opt-out:
  `autoRefresh:false` / `FLEET_NOTIFY_AUTO_REFRESH=0`. A SIGKILLed OpenCode skips the exit hook; the
  next clean exit does it.
- **Provider selection**: the LiteLLM provider must have id `litellm`, or set the plugin option
  `provider`, or match the plugin `url` origin. Otherwise MCP/skills are skipped (visible in `/fleet-doctor`).
- **Desktop notices** come from `gui/` (OpenCode's experimental GUI plugin API, desktop 2.6.4+). Older desktops
  only have the log and `/fleet-doctor`. OpenCode ties the user's approval to a hash of the files in `gui/`, so
  any change there, even to the version, asks every developer again. Batch such changes. A desktop
  `RpcAsync` drops a `null` input, so RPC methods it calls must accept `{}`. Headless desktop runs keep
  approvals and `Store` values in memory only.
- **V2 synthetic messages** queued with `resume: false` are visible in the terminal only with a `description`.
- **V1 `/fleet-doctor`** is a config command that asks the model to read a report file, so it costs a
  model turn. V2 posts the report without a model call.
- **State paths**: logs and doctor report use `$XDG_STATE_HOME` (Windows `%LOCALAPPDATA%`); the V1
  notification state file is still hard-coded to `~/.local/state/opencode-fleet-notify/` on all
  platforms (moving it would re-notify users).
- Do not combine signals with `AbortSignal.any([signal, AbortSignal.timeout(ms)])`: on Node 20 that
  timeout was observed never to fire. Use `withTimeout` and read the response body inside it.
  Not tested on Node below 20.3.
- Real-host checks need `OPENCODE_BINARY=/path/to/opencode`. `verify-features-host.mjs` needs `openssl`
  and takes about a minute (it waits to prove nothing re-syncs). `--legacy` runs need an OpenCode 1.x binary
  (`npm pack opencode-linux-x64@1.19.6`); allow a few minutes, V1 installs its own SDK on a fresh profile.
- Windows and macOS are **untested**.

## Commands

```sh
npm test                          # unit tests (54+; temp HOME, no network)
npx tsc --noEmit                  # typecheck
npm run build                     # compile src -> dist
OPENCODE_BINARY=$(command -v opencode) npm run test:features:host   # real host, fake gateway
OPENCODE_BINARY=$(command -v opencode) npm run test:host
npm run test:desktop              # old Electron desktop only; for 2.6+ use its bundled server:
OPENCODE_BINARY=/usr/share/opencode/opencode-cli npm run test:features:host
```

## Releasing

The canonical package is `opencode-litellm-fleet`. Keep the internal plugin
ID and state directory stable. The 0.11.0 transition tarball uses the same build
with only the manifest name set to `opencode-fleet-notify`. Publish future
releases under the canonical name unless a bridge fix is explicitly needed.

1. Bump `package.json` and `package-lock.json` (`npm version X.Y.Z --no-git-tag-version`), add a
   `CHANGELOG.md` entry, update `README.md` for behavior changes.
2. `npx tsc --noEmit`, `npm test`, `npm run build`, then the real-host checks above.
3. Commit, **push to `main`**, then `npm publish --access public`. Publishing and pushing need the
   maintainer's explicit approval each time.
4. The npm token is kept by the maintainer outside the repo. Pass it through a temporary
   `--userconfig` npmrc and delete it afterwards. Never commit or log the token.
5. Update the monorepo's `docs/fleet_docs/plan.md` with status.
6. Versions 0.9.1–0.10.0 still check daily until upgraded. New builds check each startup and refresh on restart; older ones need the manual clear (see Gotchas).

Commit messages: no `Co-Authored-By` or AI attribution lines (maintainer rule).

## Not important

`node_modules/`, `dist/` (generated), `package-lock.json` (only version bumps), `LICENSE`,
`scripts/mock-server.mjs` and `scripts/desktop-host.cjs` (dev helpers), and the older
version-history paragraphs at the top of `README.md` (they describe past releases).
