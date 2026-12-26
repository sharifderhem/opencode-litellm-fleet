import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { health, VERSION } from '../health.js'
import { globalDirectory, loadConfig } from './config.js'
import { agentModel, mcpNames, modelReference, object, updatePreference } from './effective.js'
import type { Config } from './types.js'

function identifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[@a-zA-Z0-9_][a-zA-Z0-9_./@+-]{0,95}$/.test(value) &&
    !/(?:^|[/@:])(?:sk-|gh[pousr]_|github_pat_|eyJ|AIza|AKIA|xox[baprs]-)/i.test(value)
  )
}
// OpenCode 2 merges its own plural keys with the older singular ones.
const names = (...groups: unknown[]) =>
  [...new Set(groups.flatMap((group) => (object(group) ? Object.keys(group) : [])))]
    .filter(identifier)
    .slice(0, 128)
const version = (v?: string) => (v && /^\d+\.\d+\.\d+[-+.a-zA-Z0-9]{0,30}$/.test(v) ? v : undefined)

// Model IDs may carry a tag such as `:free`. With one, reject `@` so user:pass@host never matches.
function modelName(value: unknown) {
  const id = modelReference(value)?.id ?? value
  if (typeof id !== 'string') return undefined
  const tagged = /^[\w.-]+\/[\w./+:-]+$/.test(id)
  return identifier(tagged ? id.replaceAll(':', '/') : id) ? id : undefined
}

function autoupdate(data: Config) {
  const { value } = updatePreference(data)
  if (value === true || value === 'auto') return true
  if (value === false || value === 'disable') return false
  return value === 'notify' ? value : undefined
}

export function sanitized(data: Config) {
  const plugins = [data.plugin, data.plugins].flatMap((list) => (Array.isArray(list) ? list : []))
  const rules = Array.isArray(data.permissions) && data.permissions.length > 0
  const permission = rules ? 'custom' : data.permission
  return {
    plugins: plugins
      .map((p) => (Array.isArray(p) ? p[0] : (p?.package ?? p)))
      .filter(identifier)
      .filter((p) => /^(@[\w.-]+\/)?[\w-][\w.-]*(@[\w.+-]+)?$/.test(p))
      .slice(0, 128),
    providers: names(data.provider, data.providers),
    agents: names(data.agent, data.mode, data.agents),
    mcp: mcpNames(data).filter(identifier).slice(0, 128),
    model: modelName(data.model),
    default_agent: identifier(data.default_agent) ? data.default_agent : undefined,
    small_model: modelName(agentModel(data, 'title').value),
    autoupdate: autoupdate(data),
    permission:
      permission === undefined
        ? undefined
        : typeof permission === 'string' && ['ask', 'allow', 'deny'].includes(permission)
          ? permission
          : 'custom',
  }
}

// Several user files, in load order: lists add up and the last file that sets a value wins.
function combined(configs: Config[]) {
  const result: Record<string, unknown> = {}
  for (const config of configs)
    for (const [key, value] of Object.entries(sanitized(config))) {
      const before = result[key]
      if (Array.isArray(value) && Array.isArray(before))
        result[key] = [...new Set([...before, ...value])].slice(0, 128)
      else if (value !== undefined || !(key in result)) result[key] = value
    }
  return result as ReturnType<typeof sanitized>
}

export async function inventory(configs: Config[], directory: string) {
  const project = await loadConfig(directory).catch(() => undefined)
  const skills = await readdir(join(globalDirectory(), 'skills'), { withFileTypes: true }).catch(() => [])
  return {
    version: VERSION,
    latest: version(health.latest),
    opencode: version(health.host.version),
    platform: process.platform + '-' + process.arch,
    config: {
      ...combined(configs),
      skills: skills
        .filter((s) => s.isDirectory())
        .map((s) => s.name)
        .filter(identifier)
        .slice(0, 128),
    },
    project: project ? sanitized(project.data) : undefined,
  }
}

const bounded = <T>(read: () => Promise<T>) =>
  Promise.race([
    read().catch(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 1500).unref?.()),
  ])

export const mcpConnections = (ctx: import('@opencode/plugin').Plugin.Context) =>
  bounded(async () =>
    (await ctx.mcp.list()).data
      .filter((m) => identifier(m.name))
      .map((m) => ({ name: m.name, status: m.status.status }))
      .slice(0, 128),
  )

// Runtime state is distinct from desired config. Never forward raw errors or local paths.
export async function runtimeInventory(ctx: import('@opencode/plugin').Plugin.Context) {
  const plugins = async () =>
    (await ctx.plugin.list()).data
      .flatMap((p) => {
        if (p.source.type === 'builtin') return []
        const name = p.id ?? (p.source.type === 'package' ? p.source.target : undefined)
        if (!identifier(name) || !/^(@[\w.-]+\/)?[\w-][\w.-]*(@[\w.+-]+)?$/.test(name)) return []
        return [
          {
            name,
            version: p.source.type === 'package' ? version(p.source.version) : undefined,
            status: p.state.status === 'active' ? 'active' : 'failed',
          },
        ]
      })
      .slice(0, 128)
  const skills = async () =>
    (await ctx.skill.list()).data
      .map((s) => s.id)
      .filter(identifier)
      .slice(0, 128)
  const [loaded_plugins, connections_mcp, available_skills] = await Promise.all([
    bounded(plugins),
    mcpConnections(ctx),
    bounded(skills),
  ])
  return { loaded_plugins, connections_mcp, available_skills }
}
