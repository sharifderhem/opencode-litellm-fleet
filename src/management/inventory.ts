import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { health, VERSION } from '../health.js'
import { globalDirectory, loadConfig } from './config.js'
import type { Config } from './types.js'

function identifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[@a-zA-Z0-9_][a-zA-Z0-9_./@+-]{0,95}$/.test(value) &&
    !/(?:^|[/@])(?:sk-|gh[pousr]_|github_pat_|eyJ|AIza|AKIA|xox[baprs]-)/i.test(value)
  )
}
const names = (value: unknown) =>
  Object.keys(value ?? {})
    .filter(identifier)
    .slice(0, 128)
const version = (v?: string) => (v && /^\d+\.\d+\.\d+[-+.a-zA-Z0-9]{0,30}$/.test(v) ? v : undefined)

function modelName(value: unknown) {
  if (identifier(value)) return value
  if (!value || typeof value !== 'object') return undefined
  const parts = value as Config
  if (identifier(parts.providerID) && identifier(parts.model)) {
    const full = parts.providerID + '/' + parts.model
    if (identifier(full)) return full
  }
}

export function sanitized(data: Config) {
  const plugins = data.plugin ?? data.plugins
  const permission = data.permission
  return {
    plugins: Array.isArray(plugins)
      ? plugins
          .map((p) => (Array.isArray(p) ? p[0] : (p?.package ?? p)))
          .filter(identifier)
          .filter((p) => /^(@[\w.-]+\/)?[\w-][\w.-]*(@[\w.+-]+)?$/.test(p))
          .slice(0, 128)
      : [],
    providers: names(data.provider ?? data.providers),
    agents: names(data.agent ?? data.agents),
    mcp: names(data.mcp),
    model: modelName(data.model),
    default_agent: identifier(data.default_agent) ? data.default_agent : undefined,
    small_model: modelName(data.small_model),
    autoupdate:
      typeof data.autoupdate === 'boolean' || data.autoupdate === 'notify' ? data.autoupdate : undefined,
    permission:
      permission === undefined
        ? undefined
        : typeof permission === 'string' && ['ask', 'allow', 'deny'].includes(permission)
          ? permission
          : 'custom',
  }
}

export async function inventory(config: Config, directory: string) {
  const project = await loadConfig(directory).catch(() => undefined)
  const skills = await readdir(join(globalDirectory(), 'skills'), { withFileTypes: true }).catch(() => [])
  return {
    version: VERSION,
    latest: version(health.latest),
    opencode: version(health.host.version),
    platform: process.platform + '-' + process.arch,
    config: {
      ...sanitized(config),
      skills: skills
        .filter((s) => s.isDirectory())
        .map((s) => s.name)
        .filter(identifier)
        .slice(0, 128),
    },
    project: project ? sanitized(project.data) : undefined,
  }
}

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
  const connections = async () =>
    (await ctx.mcp.list()).data
      .filter((m) => identifier(m.name))
      .map((m) => ({ name: m.name, status: m.status.status }))
      .slice(0, 128)
  const skills = async () =>
    (await ctx.skill.list()).data
      .map((s) => s.id)
      .filter(identifier)
      .slice(0, 128)
  const bounded = <T>(read: () => Promise<T>) =>
    Promise.race([
      read().catch(() => undefined),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 1500).unref?.()),
    ])
  const [loaded_plugins, connections_mcp, available_skills] = await Promise.all([
    bounded(plugins),
    bounded(connections),
    bounded(skills),
  ])
  return { loaded_plugins, connections_mcp, available_skills }
}
