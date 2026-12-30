# Changelog

## 0.15.1

- Devices whose OpenCode file has both `plugin` and `plugins` can be managed. `opencode plugin add`
  creates that layout in files written for OpenCode 1, and Fleet Management did not start there.
  Changes go to the list that already names the plugin; new plugins go to `plugins`.
- `provider` and `providers` can also coexist, unless both define the selected provider.

## 0.15.0

- Team notices open as a dialog in OpenCode Desktop 2.6.4 and newer. OpenCode asks once to
  enable "Fleet notices". A closed notice does not return. One that needs an acknowledgment
  returns after an hour until it is acknowledged.

## 0.14.0

- A skill removed from the LiteLLM catalog is also removed from devices at the next start.
  Copies move to `.fleet-removed-skills` next to the `skills` folder. Edited copies stay.
  It applies only to skills this version has seen in the catalog, so older leftovers stay.
- A skill renamed inside its bundle replaces the old copy and no longer downloads at every start.
- A shared skill folder deleted by hand is installed again instead of failing on every retry.

## 0.13.2

- Installations under the old name `opencode-fleet-notify` also switch to
  `opencode-litellm-fleet` when the entry is in a different user file from the one
  Fleet manages. Every eligible device can now leave the old name.

## 0.13.1

- Devices with several OpenCode user configuration files can be managed. Fleet reads
  all of them, edits only the one OpenCode loads last, and reports a conflict when
  another file already sets the same thing. Files are never merged or moved.

## 0.13.0

- Install about 2 MB instead of 463 MB. OpenCode's own packages, `solid-js` and
  `zod` are no longer runtime dependencies, so the first start takes seconds.
- Fleet Management: send one more inventory after startup when MCP servers have
  settled (at most about a minute later), so the Hub sees `fleet-litellm` and final
  states. Nothing is sent if nothing changed, and it is never retried.
- `/fleet-doctor` and `/fleet-ack` show their result in the OpenCode 2 terminal
  right away. OpenCode 2.6.6 displayed nothing.
- OpenCode 1: confirming a notice in its dialog reliably records the acknowledgment.
- README: one-command install, key setup per system and how to check it worked.

## 0.12.1

- Fix OpenCode 2 disabling Fleet shortly after startup when the gateway reports
  model prices. The gateway MCP and `/fleet-doctor` disappeared while status still
  said `ok`. Model metadata errors can no longer disable the plugin.

## 0.12.0

- Apply MCP, update and small model changes where OpenCode 2 reads them
  (`mcp.servers`, `update`, `agents.title.model`). Older keys still work.
- Report `conflict`, with the reason in fleet-notify.log, when another setting
  overrides a change. This includes a model set on the default agent.
- Inventory lists MCP servers, update preference, small model and permissions by
  their effective value. Symlinked or hard-linked configuration checks in as
  inventory-only. Model IDs with a tag such as `provider/model:free` are accepted.
- Management check-in retries until it first succeeds, so a late key or a brief
  Hub outage no longer needs a restart. Retries never apply an action twice, and
  nothing polls after success.
- Find keys saved in OpenCode's credential store for providers defined in a config
  file. A saved key takes priority over one in the config, as in OpenCode itself.
- OpenCode 1: send the Hub only the selected provider's key. Earlier versions could
  send another provider's saved credential. Discovered feeds must be on the
  provider's own origin. A slow Hub delays startup by about 3 seconds at most.
- Request timeouts work on Node 20. An unreadable management state file is moved
  aside instead of disabling management. After a key rotation, Fleet still
  recognizes its earlier edits in the same file.
- `/fleet-doctor` distinguishes a key that is still loading from a missing one.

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
