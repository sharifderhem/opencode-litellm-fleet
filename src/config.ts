import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"

function origin(value: unknown): string | undefined {
  try {
    const url = new URL(String(value))
    return ["https:", "http:"].includes(url.protocol) ? url.origin : undefined
  } catch { return undefined }
}

type Provider = Awaited<ReturnType<Plugin.Context["provider"]["list"]>>["data"][number]

/** The key OpenCode holds for one provider. OpenCode 2.6.6 leaves integrationID empty for providers defined in a
 * config file, although a saved (or environment) credential is stored under the provider's own ID. */
export async function providerKey(ctx: Plugin.Context, provider: Provider): Promise<string | undefined> {
  const value = provider.settings?.apiKey
  const configured = typeof value === "string" && value.trim() ? value : undefined
  if (typeof ctx.integration?.connection?.active !== "function") return configured
  try {
    // OpenCode itself prefers a saved credential over a key in the config. Use the same one, so the Hub sees one user.
    const connection = await ctx.integration.connection.active(provider.integrationID ?? provider.id)
    const credential = connection ? await ctx.integration.connection.resolve(connection) : undefined
    if (credential?.type === "key" && credential.key.trim()) return credential.key
  } catch (error) {
    // Hosts may reject an ID that is not an integration. That must not disable a configured key.
    if (provider.integrationID || !configured) throw error
  }
  return configured
}

type Discovery = { feed_url?: unknown; management?: unknown; config_access?: unknown; fleet_package?: unknown }

// Share only the startup discovery request. Each feature selects its own credentials.
export function startupDiscovery() {
  const pending = new Map<string, Promise<Discovery>>()
  return (base: string) => {
    const previous = pending.get(base)
    if (previous) return previous
    const request = fetch(base + "/.well-known/fleet-notify", {
      signal: AbortSignal.timeout(5000), redirect: "error",
    }).then(async response => {
      if (!response.ok) throw Error("Discovery unavailable")
      return await response.json() as Discovery
    }).catch(error => { pending.delete(base); throw error })
    pending.set(base, request)
    return request
  }
}

export async function resolveConfig(ctx: Plugin.Context, discover = startupDiscovery()): Promise<{ url: string; apiKey: string } | undefined> {
  let url = ctx.options.url ?? process.env.FLEET_NOTIFY_URL
  if (!url) {
    try {
      const config = JSON.parse(await readFile(join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode", "fleet-notify.json"), "utf8"))
      url = config.url
    } catch { /* Optional fallback configuration. */ }
  }
  if (typeof url === "string" && origin(url) && process.env.FLEET_NOTIFY_API_KEY) {
    return { url: url.replace(/\/+$/, ""), apiKey: process.env.FLEET_NOTIFY_API_KEY }
  }
  const providers = (await ctx.provider.list()).data
  let candidates = providers.filter((p) => origin(p.settings?.baseURL))
  if (typeof ctx.options.provider === "string") candidates = candidates.filter((p) => p.id === ctx.options.provider)
  let selected: typeof candidates[number] | undefined
  if (!url) {
    for (const provider of candidates) {
      try {
        const doc = await discover(origin(provider.settings?.baseURL)!)
        if (!doc || typeof doc !== "object") continue
        if (typeof doc.feed_url !== "string" || !origin(doc.feed_url)) continue
        // Cross-origin discovery must not forward a provider's credential.
        // A separately hosted feed requires explicit url + provider options.
        if (origin(doc.feed_url) !== origin(provider.settings?.baseURL)) continue
        url = doc.feed_url
        selected = provider
        break
      } catch { /* Try the next configured gateway. */ }
    }
  } else {
    const matches = candidates.filter((p) => origin(p.settings?.baseURL) === origin(url))
    selected = typeof ctx.options.provider === "string" && candidates.length === 1
      ? candidates[0] : matches.length === 1 ? matches[0] : undefined
  }
  if (typeof url !== "string" || !origin(url)) return undefined
  let apiKey = process.env.FLEET_NOTIFY_API_KEY
  if (!apiKey && selected) apiKey = await providerKey(ctx, selected)
  return apiKey ? { url: url.replace(/\/+$/, ""), apiKey } : undefined
}
