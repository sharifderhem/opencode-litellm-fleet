# OpenCode LiteLLM Fleet

Give your team shared skills, MCP tools and model information in OpenCode using the LiteLLM provider each developer already has. With a compatible AI Hub, administrators can also see which devices have checked in and roll out plugins and settings to selected developers.

**[Install](#install) · [Manage devices](#manage-devices-with-ai-hub) · [Migrate](#moving-from-opencode-fleet-notify) · [Troubleshoot](#troubleshooting)**

## What the plugin does

| Feature | What developers get | What the server needs |
| --- | --- | --- |
| Skills | Shared skills in OpenCode's skills directory, alongside personal skills | LiteLLM skill catalog at `/claude-code/plugins` |
| MCP tools | One connection named `fleet-litellm` with the tools allowed by the developer's key | LiteLLM's aggregate `/mcp` endpoint |
| Model information | Context limits and prices in OpenCode for existing models | Available fields from `/model/info` |
| Fleet Management | Device inventory, targeted plugin installs, remote MCP entries and settings changes | OpenCode 2 and a compatible AI Hub with management enabled |

The first three features work independently with LiteLLM. A plain LiteLLM proxy does not provide the Fleet Management API. For example, a team can enable shared tools today and add device management later.

## Install

You need OpenCode 2, your Hub's base URL and your personal key. The steps are the same on Windows, macOS and Linux.

**1. Set your key** in the `AI_HUB_API_KEY` environment variable, then open a new terminal.

| System | Command |
| --- | --- |
| Windows | `setx AI_HUB_API_KEY "your-key"` |
| macOS | `echo 'export AI_HUB_API_KEY="your-key"' >> ~/.zshrc` |
| Linux | `echo 'export AI_HUB_API_KEY="your-key"' >> ~/.bashrc` |

**2. Add the provider** to `~/.config/opencode/opencode.json` (on Windows `%USERPROFILE%\.config\opencode\opencode.json`). Skip this if you already have a `litellm` provider. Replace the URL and model with the ones your admin gave you.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "litellm": {
      "name": "AI Hub",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://hub.example.com/api",
        "apiKey": "{env:AI_HUB_API_KEY}"
      },
      "models": { "your-model": { "name": "Your model" } }
    }
  }
}
```

**3. Install the plugin.** It downloads about 2 MB and adds itself to the same file.

```sh
opencode plugin add opencode-litellm-fleet@latest
```

**4. Restart OpenCode.** Close it, run `opencode service stop` so that the background server picks up the key, and open it again.

**5. Check that it worked.** Run `/fleet-doctor` in OpenCode: `skills`, `mcp` and `modelMetadata` should say `ok`. `management` is `ok` only when your Hub uses Fleet Management. In a terminal, `opencode mcp list` should show `fleet-litellm  connected`. The first run can print an empty list while OpenCode is starting, so run it again.

If your provider has another ID, such as `company-gateway`, replace the plugin entry with one that names it:

```json
"plugins": [
  { "package": "opencode-litellm-fleet@latest", "options": { "provider": "company-gateway" } }
]
```

<details>
<summary>OpenCode 1.18.29+ compatibility</summary>

Use the singular `plugin` array and tuple options. OpenCode 1 supports the LiteLLM features. Device management and automatic package migration require OpenCode 2. On its first start with any plugin, OpenCode 1 also installs its own plugin SDK, which can take a minute.

```json
{
  "plugin": [["opencode-litellm-fleet@latest", { "provider": "litellm" }]]
}
```

</details>

## Manage devices with AI Hub

Fleet Management is off by default on the Hub. Enable it only for a trusted administrator. **An administrator can install npm packages that run with the developer's local permissions.** To keep the LiteLLM features and opt out of management, set `"management": false` in the plugin options.

### Roll out a change

1. Turn on Fleet Management in the AI Hub app: tap the person icon to open **Your account** and use the **Fleet Management** switch. At startup, the plugin looks for `"management": "v1"` at the HTTPS provider origin's `/.well-known/fleet-notify` endpoint. It checks the provider against user settings and authenticates with the existing provider key.
2. Open **Manage > Fleet Management**. Search for a developer and check the device's last check-in, plugin version and configuration access. Select one device for a trial or choose a group.
3. Choose an action, such as installing an npm plugin at an exact version, adding an HTTPS MCP server, or setting the default model, small model, default agent or OpenCode auto-update preference. Review the targets and changes before submitting.
4. On the next OpenCode startup, the device checks for work, applies supported changes and reports the result. A saved plugin entry takes effect when OpenCode next loads the configuration. Check runtime inventory to confirm the package loaded.

Management checks run at startup. If the provider, its key or the Hub is not ready yet, the plugin retries with increasing delays (at most hourly) until the first successful check-in, then stops. Once MCP servers have connected, or after about a minute, it sends one more status update if their state changed. It does not retry when the Hub rejects the key, does not offer management, or management is disabled locally. Opening another session in an existing server does not trigger a check. Actions are restricted to supported settings. Arbitrary shell commands, Git packages, local package paths and floating versions are excluded from managed installations.

### How settings are protected

- **Additive changes** preserve existing values. A managed update can replace a value still matching Fleet's previous edit. An explicit force action can replace a developer's setting.
- **The effective setting** is what Fleet edits and reports. OpenCode 2 prefers `mcp.servers`, `update` and `agents.title.model` over the older `mcp.<name>`, `autoupdate` and `small_model` keys, so Fleet uses whichever one your file relies on. If something else overrides a change, such as a model set on your default agent, the Hub gets `conflict` and the reason is written to `fleet-notify.log`.
- **Disable** saves a plugin's entry locally for later restoration. **Remove** drops the entry and leaves the package cache intact. Fleet protects its own package and the automatic MCP connection.
- **Undo** restores the previous configuration only when the file still matches the Fleet edit. The plugin preserves JSONC comments, checks for concurrent changes and tracks ownership separately for each file.
- **Inventory only** means the device can report its status but cannot receive edits. Compatible Hubs use this mode for inline configuration, a read-only file or one reached through a link. With several user files, OpenCode loads all of them and the last one wins, so Fleet reads them all and edits only that last one. It reports a conflict when another file already sets the same thing. Fleet never writes through or replaces a link. Pending work waits for writable access.

Fleet checks the XDG OpenCode directory, its `OPENCODE_CONFIG_DIR` replacement, and an explicit `OPENCODE_CONFIG` file. For projects under the home directory, it also checks `~/.opencode` when project configuration is enabled. Use absolute overrides outside project and package directories. Inline settings from `OPENCODE_CONFIG_CONTENT` cannot be edited. A project file alone cannot authorize management.

### What the Hub sees

Check-in includes a random device ID, platform, versions, selected model and settings, and filtered lists of plugins, providers, MCP servers, skill folders and agents. Available runtime details depend on OpenCode. The project snapshot covers the current directory. Administrators can see component identifiers.

The inventory excludes raw config files, credentials, local paths, logs, code and conversations. The provider key authenticates requests to the verified Hub origin. Local backups under the plugin's `management/` state directory may contain credentials. Keep them private.

## Moving from opencode-fleet-notify

Already using `opencode-fleet-notify@latest`? **Keep one Fleet entry.** Eligible managed OpenCode 2 installations switch automatically.

1. The old package receives its 0.11.0 transition release through the existing update mechanism. A clean exit and restart may be needed to load it.
2. After a successful check-in, the transition release checks that the Hub advertises `"fleet_package": "opencode-litellm-fleet"` and the new release is available from npm. It backs up the file and changes only the package string.
3. Restart OpenCode to load `opencode-litellm-fleet@latest`. Verify the name with `/fleet-doctor`. Your plugin options, device identity and local state stay in place.

With several user files, Fleet replaces only this name in the one file that lists it.

Pinned versions, local paths, duplicate entries, update opt-outs, unmanaged devices and inventory-only configurations are left alone. For a manual migration, replace the old package string in the existing entry with `opencode-litellm-fleet@latest` or a published exact version. Retain the options. To revert, pin `opencode-fleet-notify@0.11.0`.

## Options and updates

Put these fields inside the plugin's `options` object.

| Option | Default | Purpose |
| --- | --- | --- |
| `provider` | `litellm` | Select a provider by ID |
| `skills` | `true` | Sync shared skills |
| `mcp` | `true` | Connect to the LiteLLM MCP gateway |
| `modelMetadata` | `true` | Enrich existing model prices and limits |
| `management` | Allowed when advertised | Set to `false` to disable device check-in and edits |
| `updateCheck` | `true` | Check public npm for plugin updates at startup |
| `autoRefresh` | `true` | Refresh eligible `@latest` installs on clean exit |

The plugin checks npm in the background. When it finds a newer release, it schedules removal of its own stale `@latest` cache entry on exit. OpenCode downloads the update at the next launch. Pins and local checkouts stay in place. Environment opt-outs are `FLEET_NOTIFY_UPDATE_CHECK=0` and `FLEET_NOTIFY_AUTO_REFRESH=0`.

### How LiteLLM sync works

Shared skills, tools and metadata load at startup. Failed connections retry with backoff. Restart the host to pick up catalog changes or a rotated key after a successful sync.

- **Skills** live in `$XDG_CONFIG_HOME/opencode/skills` or `~/.config/opencode/skills`. The plugin imports `SKILL.md` directories and their supporting files from public HTTPS Git repositories or direct ZIP downloads. Git sources require Git on the host. External downloads receive no LiteLLM key. Personal skills and locally modified files are preserved. Removing an entry from the catalog removes its skills from each device at the next start, once this version has seen the entry there. Copies move to `.fleet-removed-skills` next to the `skills` folder and can be moved back; publishing the entry again reinstalls it. Edited copies stay. An empty or incomplete catalog removes nothing, so the last entry cannot be withdrawn this way. A shared skill folder deleted by hand is reinstalled while the catalog offers it. Publishers should change the catalog version or digest when content changes.
- **MCP** uses an in-memory connection with the developer's LiteLLM key. The gateway controls tool access. A developer-owned `fleet-litellm` entry is preserved. The plugin does not copy upstream credentials into the saved configuration.
- **Model information** enriches existing models in memory. Missing data leaves existing values in place. Costs are converted to dollars per million tokens. OpenCode calculates session costs locally, so these figures may differ from gateway billing.

### Optional notifications

A compatible Hub can also publish team notices. Use `/fleet-notices` in the terminal or `/fleet-ack <id>` to acknowledge a notice. OpenCode Desktop 2.6.4 and newer shows notices in a dialog after you choose **Enable** once for "Fleet notices". Closing a notice never acknowledges it; one that needs an acknowledgment returns after an hour. Only the notification feed polls periodically, roughly every 90 seconds.

The plugin discovers a same-origin `feed_url` through `/.well-known/fleet-notify`. For a separate feed, set `options.url` or `FLEET_NOTIFY_URL` and select the provider explicitly. `FLEET_NOTIFY_API_KEY` overrides the feed credential only.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Device missing from Fleet | Restart OpenCode as in [Install](#install). Run `/fleet-doctor` and check the loaded package, v2 mode and management line. Verify the Fleet entry and HTTPS provider are in user settings. |
| Provider found but no key yet | OpenCode is still loading or the provider was never connected. The plugin keeps retrying. |
| No provider key | Connect the provider in OpenCode or set its key. If the key comes from an environment variable, check that OpenCode is started with it. |
| Management: HTTP 401 or 403 | The Hub rejected the key or management is off. Fix access, then restart OpenCode. |
| Hub discovery failed | Check the provider origin's `/.well-known/fleet-notify` response from the machine running OpenCode. Verify HTTPS connectivity and Hub settings. |
| Inventory only | Check for inline settings, symbolic or hard links and file permissions. |
| Hub shows a conflict | Look for `Fleet did not apply` in `fleet-notify.log`. |
| Plugin still on an old version | On OpenCode 2, run `opencode plugin update opencode-litellm-fleet` using the name currently in your config, then restart the host. |
| MCP tools missing | Run `opencode mcp list` twice (the first can be empty) and check the permissions assigned to the developer's key. |

Logs retain the original directory for compatibility. Look for `fleet-notify.log` under `~/.local/state/opencode-fleet-notify` or `%LOCALAPPDATA%\opencode-fleet-notify` on Windows. An explicit `XDG_STATE_HOME` replaces the default state root. Share only the relevant status line and versions. Keep keys, raw configuration and backups private.

## Development

Use Node.js 20.3+ and an OpenCode binary for host tests. The integration tests use temporary profiles, local fixtures and synthetic credentials.

```sh
npm ci
npm run typecheck
npm test
npm run build
OPENCODE_BINARY=/absolute/path/to/opencode npm run test:features:host
OPENCODE_BINARY=/absolute/path/to/opencode npm run test:host
```

[Changelog](https://github.com/sharifderhem/opencode-litellm-fleet/blob/main/CHANGELOG.md) · [MIT license](https://github.com/sharifderhem/opencode-litellm-fleet/blob/main/LICENSE)
