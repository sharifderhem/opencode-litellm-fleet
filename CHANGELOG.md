# Changelog

## 0.11.1

- Rewrite the README around LiteLLM integration, Fleet Management and migration. No runtime changes.

## 0.11.0

- Rename the npm package to `opencode-litellm-fleet`. Keep the existing OpenCode
  ID, commands, options and device state. Both names are protected from Fleet edits.
- The old package can migrate eligible managed OpenCode 2 installations after
  checking registry availability. Preserve JSONC, plugin options and undo history.

## 0.10.2

- Detect home and explicit OpenCode user configuration paths on startup.
- Support inventory-only check-in for verified layered, inline and read-only
  configurations on compatible Hubs. Keep undo and ownership per file.

## 0.10.1

- Check npm in the background at every startup. A fresh newer result schedules
  the existing exit-time cache refresh. Offline starts retain the installed copy.
- Report management startup stages and HTTP status codes without raw errors.

## 0.10.0

- Optional Fleet Management for OpenCode 2. A trusted Hub can request filtered
  inventory, assign pinned npm plugins and HTTPS MCP servers, adjust model and
  agent preferences, and queue a guarded undo on the next startup.
- Management is off by default on the Hub. Enabling it allows Hub admins to
  select code that runs as the developer. Set plugin option `management: false`
  in the global config to opt out. See the README for inventory and backup details.
- Existing settings are preserved by default. Managed changes check ownership,
  and conflicting personal settings require an explicit force operation.
- Preserves JSONC comments, UTF-8 BOMs and CRLF. Reports management status through
  `/fleet-doctor`. No additional polling loop.

## 0.9.1

- **Self-refreshing cache.** OpenCode installs `opencode-fleet-notify@latest` once and never
  looks again (1.x never; 2.x only from 2.4.0). When the daily npm check finds a newer release,
  the plugin now removes its own stale `@latest` entry from the OpenCode cache
  (`opencode/npm` and `opencode/packages`) when OpenCode exits, so the next start installs the
  current version. No config change is needed; the update arrives one restart after a release.
- Safety: only an entry named exactly `opencode-fleet-notify@latest` that this code was loaded
  from is removed; exact pins (`@0.9.1`), local paths and checkouts are left alone; an entry that
  already holds the latest copy is kept; nothing is deleted while the session runs.
- The refresh is retried at every start while the plugin is outdated (also inside the 24 h check
  throttle), so a start that was killed before a clean exit still heals later.
- Opt out with plugin option `autoRefresh: false` or `FLEET_NOTIFY_AUTO_REFRESH=0`.
  `/fleet-doctor` shows a `cache refresh:` line; the update notice now says "restart OpenCode".
- Developers on 0.8.x or older still need one manual cache clear (or a pin) to reach this version.

## 0.9.0

- Skills, MCP and model metadata now sync **only at startup**. The periodic refresh and the
  new-session refresh are removed, and the `refreshMinutes` option no longer exists (ignored).
  Restart OpenCode to receive new skills, tools or a rotated key.
- A feature that fails at startup (including a failed MCP connection) is retried with backoff,
  at most hourly, until it succeeds once.
- Notification polling is unchanged.

## 0.8.1

- Background skills and MCP catalog refresh now runs every hour instead of every five minutes
  (option `refreshMinutes`, default 60, minimum 5). Idle clients were generating `list_mcp_tools`
  traffic every ~2.5 minutes. Notification polling is unchanged. Startup refresh, fast startup
  retries and the session-created refresh are unchanged; a refresh still re-lists MCP tools so new
  gateway tools are discovered.

## 0.8.0 (2026-11-23)

- Fix: git skill sources (git-subdir/github/url) fetched each file lazily from a partial clone (about 25 s for 22 files) and the sync failed; now one batched sparse checkout (about 1 s). Failed sources report the reason.

- Staleness detection: once per 24 h the plugin queries the public npm registry
  (no auth, 4 s timeout, failure tolerant) and tells the user how to upgrade.
  Opt out with `updateCheck: false` or `FLEET_NOTIFY_UPDATE_CHECK=0`.
- `/fleet-doctor` command (V1 and V2) and per-feature status
  (`ok` / `skipped:<reason>` / `failed:<error>`), secrets masked.
- Low-noise log file `fleet-notify.log` (size capped, single backup) in the XDG state dir.
- Runtime capability detection instead of version checks; `AbortSignal.any` fallback
  for Node < 20.3; notifications, skills, MCP and metadata isolated from one another.
- Fixed stale `X-Fleet-Client` version header on the V1 path (was hard-coded 0.5.0).
- Unchanged: personal skills/MCP preserved, saved OpenCode config never rewritten,
  `mcp: false` opt-out.

## 0.7.1

- Hide Git helper console windows on Windows during skill sync.

## 0.7.0

- Automatic LiteLLM MCP gateway access (`fleet-litellm`) on V1 and V2.
