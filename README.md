# opencode-litellm-fleet

Fleet notifications, additive LiteLLM skill sync, automatic MCP gateway access,
and native model metadata for OpenCode. **0.10.0** adds [optional Fleet Management](#optional-fleet-management-0100-opencode-2).
A trusted Hub administrator can install packages on managed devices. Review
the management options before enabling this feature.

## Moving from opencode-fleet-notify

Install only `opencode-litellm-fleet@latest` for a new setup. The old npm
package at 0.11.0 is a working transition release. Its first successful
OpenCode 2 management sync on a Hub advertising
`"fleet_package": "opencode-litellm-fleet"` can replace the exact
`opencode-fleet-notify@latest` entry in a single writable user file. It
checks public npm availability first and backs up the original locally.
Restart OpenCode to load the new name. Existing installs may first need
a normal exit and restart to receive the transition release.

Pinned versions, local paths, duplicate entries, disabled updates or management,
and inventory-only settings are left alone. For these or unmanaged installations,
switch the package name manually when ready. Keep your existing options and use
a published version under the new name. Do not add both entries.
The internal plugin ID, state directory, device identity, environment variables,
discovery URL and commands remain compatible. Run `/fleet-doctor` to verify
the active npm package. If resolution fails, switch just the package string
back to `opencode-fleet-notify@0.11.0` to pin the transition build.

Version **0.8.0** adds staleness detection,
`/fleet-doctor`, per-feature status, and a small log file (see "Diagnostics and updates").
Version **0.7.1** hides Git helper console windows on Windows; version **0.7.0** added
MCP support on V1 and V2.

Version **0.5.1** adds OpenCode 2.1.1 server and
terminal support with explicit acknowledgments. Version 0.5.1 fixes the published
TUI loading failure by deferring the legacy entry and installing its Solid runtime
dependency. The agreed scope is terminal support; immediate desktop/web delivery
remains explicitly unresolved.

Version **0.6.1** fixes desktop server loading by shipping compiled JavaScript.
The desktop's Node runtime does not resolve `.js` imports to TypeScript source
files as the terminal's Bun runtime does. Tests now exercise the installed
desktop's embedded server as well as both CLI generations.

Put shared provider/model and plugin configuration in
`~/.config/opencode/opencode.json(c)` so it applies inside Git projects too.
A `~/opencode.json` file is an ancestor project configuration and V1 stops
searching for that file at the project's worktree boundary.

## Optional Fleet Management (0.10.0, OpenCode 2)

At startup the selected HTTPS provider (default `litellm`) can advertise
`management: "v1"` in its existing discovery document. Management is off by
default on the Hub. Set plugin option `management: false` to disable locally.
There is no management timer. The existing npm update check is independent.

When enabled, the client verifies the provider against user settings,
then uses its key for same-origin check-in and reporting. It sends a random
device ID, platform, versions, selected model, update and permission settings,
and lists of plugins, providers, MCPs, skills and agents. Runtime information
depends on host support. The latest project snapshot covers only the current
directory. The client omits raw configuration, credentials, paths and logs.
Treat component identifiers as visible to administrators.

Administrators can assign npm plugins by name and exact version, remote HTTPS
MCP servers, the default agent, default and small models, and OpenCode updates.
Only enable management for a trusted Hub. Its admins can choose packages that
run as the local user. No shell commands, local package paths, Git URLs or
floating versions are accepted. Fleet's own updates remain separate.

An install saves a configuration entry. On the next startup OpenCode resolves
the package from its registry and loads it. Check the runtime inventory for the
actual version and status. Disabling a plugin saves its entry privately on the
device for later restoration. Removing it drops the entry and leaves OpenCode's
cache alone. Remote MCP changes preserve local command servers and never move
existing headers or OAuth settings to a new URL.

Fleet checks for a matching HTTPS provider and Fleet entry in user settings.
It checks `opencode.json` and `opencode.jsonc` under the XDG OpenCode directory
(default `~/.config/opencode`) or its `OPENCODE_CONFIG_DIR` replacement, plus
an explicit `OPENCODE_CONFIG` file. For projects under home, it also checks
`~/.opencode` when project configuration is enabled. Use absolute overrides
outside the project and package caches. Unsafe links are rejected.

One verified writable file allows edits. On Hubs advertising `config_access`,
multiple files, inline settings (`OPENCODE_CONFIG_CONTENT`) and read-only
files allow inventory only. Fleet reports the access category without paths.
Project files alone cannot authorize management. Edits keep JSONC comments.
Ownership and undo are tracked separately for each config path.
Existing values are preserved unless a managed value still matches the last
Fleet edit or an administrator explicitly selects force. Restart to load edits.

Local state and the last backup under the plugin's state directory in
`management/` can contain credentials. They are private local files. Do not
share them. Undo restores the previous file only if no later edits occurred.
Use `/fleet-doctor` to inspect startup status.

## Troubleshooting a missing device

Fully quit OpenCode, including the server that hosts the plugin. Reopen it,
wait a few seconds, then enter `/fleet-doctor` in OpenCode. If the report does
not display, check the latest load and management lines in `fleet-notify.log`
under `~/.local/state/opencode-fleet-notify` or
`%LOCALAPPDATA%\opencode-fleet-notify` on Windows. An explicit
`XDG_STATE_HOME` overrides the default state root.

- Verify the **loaded** plugin is 0.10.0 or later and the entry mode is v2.
  An `@latest` entry can still load an older cached build. On OpenCode 2,
  run `opencode plugin update opencode-litellm-fleet` in a terminal, then quit
  and relaunch. Check for a version pin if the old version persists.
- For a skipped check, verify user configuration includes the Fleet plugin
  and matching HTTPS provider (default ID `litellm`), the provider key is
  available, and the intended Hub advertises management. Respect local
  opt-outs. Check any custom paths are absolute and outside the project.
- If management reports success, refresh Fleet on the same Hub and verify
  the account owning the provider key. The short device ID in newer reports
  corresponds to the device suffix in the app.
- For failures, share just the loaded versions, entry mode and management
  line with the administrator. Never share keys, backups or raw settings.

## LiteLLM skills, MCP, and model metadata

The plugin automatically reads LiteLLM's existing `/claude-code/plugins` and
`/model/info` endpoints and derives its aggregate `/mcp` endpoint using the
configured provider's base URL and matching API key. A trailing `/v1` is removed
while proxy prefixes such as `/api` are preserved. No dashboard endpoint or extra
credential is needed. Skills/metadata were introduced in 0.6.0 and MCP in 0.7.0.

The provider named `litellm` is selected automatically. Otherwise, the plugin uses
an unambiguous provider matching the notification URL's origin. Set plugin option
`provider` to select a different ID explicitly. Set `skills: false`, `mcp: false`,
or `modelMetadata: false` to disable a feature. Notification credential overrides
do not override the LiteLLM provider's credential.

### Additive skills sync

- Sync the catalog visible to that key **at startup only**: restart OpenCode to receive new or
  updated skills, MCP tools, model metadata or a rotated key. A feature that fails at startup is
  retried with backoff (quick at first, then at most hourly) until it succeeds once. A long-running
  desktop or `serve` process keeps what it loaded. Notification polling (about every 90 seconds)
  is separate. Skills live on the OpenCode server in
  `$XDG_CONFIG_HOME/opencode/skills` (normally `~/.config/opencode/skills`).
- Download the catalog's external sources without sending the LiteLLM key.
  Supported sources: public HTTPS GitHub/Git repositories, Git subdirectories,
  and direct HTTPS ZIP archives. Git sources require Git on the server; refs must
  be branch/tag names. Private source authentication and tar archives are not
  supported. Archive URLs must resolve directly without an HTTP redirect.
- Install `SKILL.md` subtrees and their supporting files, not arbitrary plugin
  hooks, commands, or MCP registrations. Files are stored as regular files;
  bundled scripts should be invoked through their interpreter.
- Preserve personal skill names and any locally modified managed skill, including
  added files. Conflicts are skipped and logged. Removed catalog entries do not
  delete local skills. The hidden `.fleet-state.json` tracks ownership and hashes.
- A stable catalog version or archive digest avoids downloading unchanged skills.
  Publishers must change the version when content changes. Without a version or
  digest, the source is fetched again to compare file hashes; unchanged files are
  not rewritten.
- Downloads and extraction are bounded; unsafe paths and Git symlinks are refused.
  Syncs are serialized, with recovery for locks left by exited processes.
- V2 reloads skill discovery after writes. V1 discovers the folder normally;
  an already-open project may need a reload to refresh cached skill listings.

### Automatic MCP gateway

- One in-memory remote entry named `fleet-litellm` connects to the provider's
  aggregate `/mcp` route. For a provider base URL of
  `https://gateway.example.com/api`, the MCP URL is
  `https://gateway.example.com/api/mcp`.
- The connection sends the developer key only as
  `x-litellm-api-key: Bearer <key>` and disables OAuth for this API-key connection.
  LiteLLM returns only tools allowed to that key/team and enforces permissions on
  every call. Upstream MCP URLs and credentials are never copied to the client.
- MCP discovery leaves saved OpenCode configuration unchanged. A developer-owned
  `fleet-litellm` collision is preserved and logged instead of overwritten.
- Newly permitted tools are discovered when OpenCode restarts. If the connection fails at
  startup, the plugin reconnects it with backoff until it connects once. New sessions and
  elapsed time do not trigger a refresh. V2 reconciles only this entry; V1 reconnects it
  through OpenCode's MCP API.
- Updating/reloading the plugin enables the feature by default. Set `mcp: false`
  in the existing plugin options to opt out. LiteLLM with no permitted MCP tools
  simply provides an empty catalog.
- MCP tool descriptions consume model context. Administrators should expose
  appropriately scoped servers/tools rather than an unnecessarily large catalog.

To confirm operation, run `opencode mcp list` or inspect OpenCode's MCP status:
`fleet-litellm` should be connected and permitted tools should be available. Ask
for a harmless tool explicitly by name and verify its real result. A direct
`tools/list` request to the same `/mcp` URL with that developer key must show only
the key's permitted catalog; a denied key must not be able to call those tools.

### Native model fields

LiteLLM prices are converted from dollars per token to OpenCode's dollars per
million tokens. Reported input/output limits and prices enrich the existing model
metadata. V1 uses an in-memory configuration hook; V2 uses a provider transform.
Saved OpenCode configuration is not rewritten by the plugin.

Missing/null data preserves existing values. Duplicate deployment aliases are
skipped. V2 context-tier pricing is preserved, and a model without a cost baseline
needs all four prices (input/output/cache read/cache write) before a baseline can
be created. V1 only writes valid complete cost/limit objects. The plugin cannot
supply a context limit LiteLLM does not report. V1 metadata refreshes on project
configuration reload; V2 loads it at startup.

OpenCode's Context **Usage** remains context percentage and **Total Cost** remains
session cost calculated by OpenCode. Pricing changes affect subsequent accounting;
existing message costs are not retroactively rewritten. These values are not
LiteLLM's daily invoice totals. No daily key-spend field or new UI is added.

### Local verification

Run `npm run build`, `npm run typecheck`, and `npm test`. Real-host fixture checks use temporary HOME
and XDG directories, fake LiteLLM responses, a local HTTPS archive server, and a
streamable-HTTP MCP server:

```sh
OPENCODE_BINARY=/path/to/opencode npm run test:features:host
OPENCODE_BINARY=/path/to/opencode-v1 npm run test:features:host -- --legacy
```

On Linux with OpenCode desktop installed, `npm run test:desktop` exercises its
actual embedded Node server. Set `OPENCODE_DESKTOP_APP` and
`OPENCODE_DESKTOP_ASAR` for non-default installation paths.

The fixture requires OpenSSL. It makes no model calls and never uses a real key.
It checks MCP connection, tool discovery, a harmless call, denied credentials,
offline-at-startup recovery, no re-sync on new sessions, new tools after restart, and byte-for-byte unchanged saved config.

## Diagnostics and updates

**Staying current without pinning.** OpenCode does not refresh `opencode-litellm-fleet@latest`
once it is cached (1.x never; 2.x only from 2.4.0), and no config option changes that. Since 0.9.1
the plugin refreshes itself: when it learns a newer release exists it removes its own stale
`@latest` cache entry as OpenCode exits, and the next start installs the current version. Keep
`"opencode-litellm-fleet@latest"` in your config and just restart OpenCode after a release. It
never touches exact pins (`@x.y.z`), local-path installs or other plugins. Opt out with plugin
option `autoRefresh: false` or `FLEET_NOTIFY_AUTO_REFRESH=0`. Versions before 0.9.1 need one
manual clear: `rm -rf ~/.cache/opencode/npm/opencode-fleet-notify@* ~/.cache/opencode/packages/opencode-fleet-notify@*`
(with OpenCode closed).

- **Update notice.** Starting in 0.10.1, on every startup the plugin checks the public npm registry in the background
  (`/opencode-litellm-fleet/latest`, no credentials, 4 s timeout). If npm is unavailable, the
  installed copy stays in place and the next startup retries. If a newer version exists it shows a toast (OpenCode 1.x server
  toast; 2.x terminal toast; otherwise the log, `/fleet-doctor`, and `sessionMessages`
  when enabled). When the cache refresh is active it says to restart OpenCode; otherwise it
  gives the manual fix: pin the exact version; `opencode plugin update
  opencode-litellm-fleet` on 2.x; delete `~/.cache/opencode/packages/opencode-litellm-fleet@latest`
  on 1.x. Opt out with plugin option `updateCheck: false` or `FLEET_NOTIFY_UPDATE_CHECK=0`.
- **`/fleet-doctor`.** Prints plugin version (and latest known), OpenCode version and
  entry mode where detectable, OS, node/bun runtime, missing host APIs, and a status per
  feature (`notifications`, `skills`, `mcp`, `modelMetadata`): `ok`,
  `skipped:<reason>` (no provider matched, no apiKey, disabled by option, host lacks an
  API, developer-owned MCP entry preserved) or `failed:<error>` (including "git not found
  on PATH" for Git skill sources). Credentials are masked. On 2.x the report is queued
  as session input (no model call; same desktop/web limitation as below). On 1.x the
  command asks the model to read `<state dir>/fleet-doctor.txt` and print it.
- **Isolation.** Notifications, skills, MCP and model metadata fail independently and
  never throw into OpenCode. Host APIs are feature-tested, not version-checked.
- **Log file.** `fleet-notify.log` in `$XDG_STATE_HOME/opencode-fleet-notify` (default
  `~/.local/state/opencode-fleet-notify`; `%LOCALAPPDATA%\opencode-fleet-notify` on
  Windows). One file, capped at 128 KB with one `.1` backup, secrets masked. It records
  load (version, host, runtime), feature status changes, update availability and failures.
- Requirements: Node 20.3+ is recommended; an `AbortSignal.any` fallback keeps older
  runtimes working. Git must be on `PATH` for Git skill sources.

## OpenCode 2 installation

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{
    "package": "opencode-litellm-fleet@latest",
    "options": { "url": "https://gateway.example.com/api/fleet" }
  }]
}
```

The terminal entry point loads automatically alongside the server entry point.
For a local checkout, replace the package name with its absolute directory path.
Restart/reload OpenCode after changing the configuration.

If the gateway serves `/.well-known/fleet-notify` with a `feed_url` on the same
origin, the package name alone is enough. The plugin uses OpenCode's resolved
provider configuration (including JSONC and environment/file substitutions).

Server URL precedence:

1. Plugin `options.url`.
2. `FLEET_NOTIFY_URL`.
3. `$XDG_CONFIG_HOME/opencode/fleet-notify.json` (`~/.config` by default), with `{"url":"..."}`.
4. Discovery from configured provider `settings.baseURL` origins.

Credentials: an explicit `FLEET_NOTIFY_API_KEY` takes precedence. Otherwise the
plugin selects the provider matching the gateway origin, using its active key
integration before `settings.apiKey`. It never takes an arbitrary credential from
another provider. For a separately hosted fleet service, or ambiguous providers,
set `options.provider` to the gateway's provider ID alongside `options.url`.
Cross-origin discovery is ignored; explicit configuration is required.

## Notifications and acknowledgments

- Poll once at startup and on new root sessions, then roughly every 90 seconds
  with jitter and exponential failure backoff. Discovery retries if provider
  configuration is not ready during plugin startup.
- Terminal: first-seen notices open a center dialog. Required notices offer
  **Acknowledge** and **Later**. Later/Escape never records an acknowledgment;
  required notices reappear after approximately 90 seconds.
- Confirming sends an immediate receipt. Success is shown only after a successful
  backend response. Failed receipts remain queued for retry across restarts.
- **There is no auto-ack after repeated displays.** A 404 is not a receipt.
- At most five dialogs per batch. New notices take priority over repeat reminders.
- `/fleet-notices` opens the terminal inbox immediately, including already-seen
  notices. Select a notice to read it and acknowledge it if required.
- `/fleet-ack <id>` is an explicit server command for acknowledging a notice.
- Full and notification-only feeds use separate ETags. Removed/expired notices
  leave the active list. Unknown item types are ignored.
- V2 state uses OpenCode plugin storage, scoped by location and a hash of the
  server URL/key. Credentials are not stored in that state. Old V1 automatic
  receipt state is not imported as proof of human acknowledgment.

### Desktop and web limitation (verified on 2.1.1)

**Immediate desktop/web notification rendering is unresolved.** Terminal plugins
cannot supply desktop dialogs. The actual host's `session.synthetic` with
`resume: false` puts input into a pending inbox; an idle web session shows neither
that input nor a notification. It does not append a visible transcript message.

`options.sessionMessages: true` opts into queueing notices for the next normal
session turn. It is **off by default**, does not start a model turn, and is not an
immediate notification solution. `/fleet-notices` is a terminal UI command.
The `/fleet-ack` command performs the receipt immediately, but its textual feedback
uses this same queued-message API. Terminal dialog feedback is immediate.

## OpenCode 1 compatibility

The package retains the official dual-generation export. V1 **1.18.29+** calls
`server()` and the legacy `tui()` entry; V2 calls `setup()` on both entries. Use
V1's singular `plugin` configuration and tuple options on those hosts:

```json
{"plugin": [["opencode-litellm-fleet@0.11.0", {"url":"https://gateway.example.com/api/fleet"}]]}
```

The retained legacy path also removes three-display auto-acknowledgment and adds
network deadlines. It still uses its original file bridge, credential resolution,
and `fleet_ack` tool. MCP registration, denied credentials, and
offline recovery are exercised against the installed desktop's embedded V1 server.

## Protocol

`GET {url}/feed` returns `{ "version": 1, "etag": "...", "items": [...] }`.
Interval polls use `?types=notification`; `If-None-Match` allows 304 responses.
Requests authenticate with the gateway key in the Bearer header.

```json
{
  "id": "maintenance-1",
  "type": "notification",
  "severity": "critical",
  "title": "Planned maintenance",
  "body": "Gateway restart tonight.",
  "requires_ack": true,
  "expires_at": "2026-12-01T00:00:00Z"
}
```

`POST {url}/ack/{id}` sends `{ "action": "ack" }`. Any successful HTTP response
confirms receipt; other responses retry. Acknowledgments are idempotent server-side.
The plugin sends no code, prompts, or session contents to the fleet service.
Skill synchronization and automatic MCP gateway registration are implemented as described above.

## Development and verification

```sh
npm install
npm run typecheck
npm test
npm run mock-server
OPENCODE_BINARY=/absolute/path/to/opencode node scripts/verify-host.mjs
OPENCODE_BINARY=/absolute/path/to/opencode node scripts/verify-host.mjs --discovery
```

The host check uses temporary configuration/storage, localhost fixtures and a
fake key. It checks real plugin loading, entry discovery, feed retrieval, explicit
slash-command acknowledgment, reload persistence and zero model output tokens.
It does not publish, contact production, or alter the user's OpenCode configuration.
Pass an extracted package directory as its argument to check a packed artifact.

Manual verification on **OpenCode 2.1.1**, 2026-10-21:

- Actual terminal displayed both the information dialog and the required notice's
  **Later / Acknowledge** dialog.
- Confirm produced an actual mock-backend receipt and an acknowledgment-success toast.
- `/fleet-notices` and the Fleet notices palette action both opened the live
  terminal inbox; selecting a previously seen notice displayed its full text.
- Actual web UI stayed blank while `resume:false` notices were in the inbox;
  desktop support is therefore not claimed.

Official references: [migration](https://opencode.ai/v2/docs/build/plugins/migrate-v1/),
[CLI dialogs](https://opencode.ai/v2/docs/build/plugins/cli/),
[RPC](https://opencode.ai/v2/docs/build/plugins/rpc/).

MIT — see LICENSE.
