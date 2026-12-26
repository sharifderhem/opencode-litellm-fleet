import type { Config } from './types.js'

// OpenCode 2 accepts its own keys and the OpenCode 1 keys in the same file. When both
// describe one setting, the native key replaces the whole older entry. Verified on 2.6.6:
//   mcp.servers.<name> {disabled}  over  mcp.<name> {enabled}
//   update "auto"|"notify"|"disable"  over  autoupdate true|"notify"|false
//   agents.title  over  mode.title  over  agent.title.model  over  small_model
// Everything here returns the location the host reads, so edits and reports agree with it.

export type Path = (string | number)[]
export type Entry = { path: Path; value: unknown }

export const object = (v: unknown): v is Config => v !== null && typeof v === 'object' && !Array.isArray(v)
const own = (v: unknown, key: string) => (object(v) && Object.hasOwn(v, key) ? v[key] : undefined)

const isServer = (v: unknown) => object(v) && (v.type === 'local' || v.type === 'remote')
// OpenCode skips a malformed native entry and keeps the older one.
const loads = (v: unknown) => object(v) && (v.type === 'local' || (v.type === 'remote' && !!v.url))

function nativeServers(data: Config) {
  const servers = own(data.mcp, 'servers')
  return object(servers) && !isServer(servers) ? servers : undefined
}

// `servers` and `timeout` are settings unless they hold an OpenCode 1 server definition.
function legacyServer(data: Config, name: string) {
  const entry = own(data.mcp, name)
  return ['servers', 'timeout'].includes(name) && !isServer(entry) ? undefined : entry
}

export function mcpServer(data: Config, name: string) {
  const servers = nativeServers(data)
  const native = { path: ['mcp', 'servers', name], value: own(servers, name), field: 'disabled' as const }
  const legacy = { path: ['mcp', name], value: legacyServer(data, name), field: 'enabled' as const }
  const useNative =
    native.value !== undefined ? loads(native.value) || !loads(legacy.value) : legacy.value === undefined && servers
  const [entry, other] = useNative ? [native, legacy] : [legacy, native]
  return { ...entry, shadowed: other.value === undefined ? undefined : other.path }
}

export function mcpNames(data: Config) {
  const names = [...Object.keys(nativeServers(data) ?? {}), ...Object.keys(object(data.mcp) ? data.mcp : {})]
  return [...new Set(names)].filter((name) => isServer(mcpServer(data, name).value))
}

export function modelReference(value: unknown) {
  if (typeof value === 'string') {
    const [id, variant] = value.split('#')
    return /^[^/]+\/./.test(id) ? { id, variant } : undefined
  }
  if (object(value) && typeof value.providerID === 'string' && typeof value.model === 'string')
    return { id: value.providerID + '/' + value.model, variant: value.variant }
}

// A native or `mode` entry replaces the older agent entry even when it names no model.
export function agentModel(data: Config, name: string): Entry {
  for (const key of ['agents', 'mode']) {
    const agent = own(data[key], name)
    if (object(agent)) return { path: [key, name, 'model'], value: agent.model }
  }
  const model = own(own(data.agent, name), 'model')
  if (name !== 'title' || modelReference(model)) return { path: ['agent', name, 'model'], value: model }
  return { path: ['small_model'], value: data.small_model }
}

export function updatePreference(data: Config): Entry {
  return 'update' in data
    ? { path: ['update'], value: data.update }
    : { path: ['autoupdate'], value: data.autoupdate }
}
