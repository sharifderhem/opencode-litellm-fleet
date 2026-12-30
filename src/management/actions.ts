import { applyEdits, modify } from 'jsonc-parser'
import { health } from '../health.js'
import { parseConfig, parserText, removeEntry } from './config.js'
import { agentModel, mcpServer, modelReference, object, updatePreference, type Path } from './effective.js'
import type { Config, Operation, Result, State } from './types.js'

const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const release =
  /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const spec = (entry: unknown) => (Array.isArray(entry) ? entry[0] : object(entry) ? entry.package : entry)
type Edit = { path: Path; value: unknown; owned: unknown; also?: Path }
type Conflict = { conflict: string }
type Decision = Edit | Conflict | 'unsupported' | 'unchanged'

const conflict = (reason: string): Conflict => ({ conflict: reason })
const DIFFERENT = "the developer's value differs and this mode preserves it"

function plugin(data: Config, op: Operation, owned: unknown): Decision {
  const { name, intent = 'set', value, mode } = op
  if (
    !name ||
    name.length > 96 ||
    !packageName.test(name) ||
    ['opencode-fleet-notify', 'opencode-litellm-fleet', 'node_modules', 'favicon.ico'].includes(name)
  )
    return 'unsupported'
  // With both lists in the file, edit the one that names the plugin and add new ones to `plugins`.
  const names = (entry: unknown) => {
    const id = spec(entry)
    return typeof id === 'string' && (id === name || id.startsWith(name + '@'))
  }
  const both = data.plugins !== undefined && data.plugin !== undefined
  if (both && !(Array.isArray(data.plugins) && Array.isArray(data.plugin)))
    return conflict('plugin or plugins is not a list')
  const older = both && (data.plugin as unknown[]).some(names)
  if (older && (data.plugins as unknown[]).some(names)) return conflict('the plugin is listed more than once')
  const saved = object(owned) ? owned.disabled : undefined
  const restored = both && saved && object(owned) && owned.key === 'plugin'
  const key = data.plugins !== undefined && !older && !restored ? 'plugins' : 'plugin'
  const list = data[key] === undefined ? [] : data[key]
  if (!Array.isArray(list)) return conflict(key + ' is not a list')
  const matches = list.flatMap((p, i) => (names(p) ? [i] : []))
  if (matches.length > 1) return conflict('the plugin is listed more than once')
  const index = matches[0] ?? -1
  const current = list[index]
  // OpenCode 2 unloads a plugin when a later "-name" or wildcard entry matches it.
  const unloads = (p: unknown) =>
    typeof p === 'string' &&
    (p === '-*' || p === '-' + name || (/^-.+\.\*$/.test(p) && name.startsWith(p.slice(1, -1))))
  // Across two lists the order is not ours to assume, so any such entry in the other one counts.
  const other = both ? (data[key === 'plugins' ? 'plugin' : 'plugins'] as unknown[]) : []
  const removed = (current !== undefined && list.slice(index + 1).some(unloads)) || other.some(unloads)
  const isManaged = typeof owned === 'string' && owned === JSON.stringify(current)
  const append = (entry: unknown): Edit => ({
    path: data[key] === undefined ? [key] : [key, -1],
    value: data[key] === undefined ? [entry] : entry,
    owned: JSON.stringify(entry),
  })
  if (removed && (intent === 'enable' || intent === 'set'))
    return conflict('a later "-" entry in ' + key + ' unloads this plugin')
  if (intent === 'enable') {
    if (current !== undefined) return 'unchanged'
    if (!saved || !object(owned) || owned.key !== key) return conflict('no disabled copy was saved by Fleet')
    return append(saved)
  }
  if (intent === 'disable' || intent === 'remove') {
    if (current === undefined) {
      if (intent === 'remove' && saved) return { path: [], value: undefined, owned: undefined }
      return 'unchanged'
    }
    if (!isManaged && mode !== 'force') return conflict(DIFFERENT)
    return {
      path: [key, index],
      value: undefined,
      owned: intent === 'disable' ? { disabled: current, key } : undefined,
    }
  }
  if (typeof value !== 'string' || value.length > 48 || !release.test(value)) return 'unsupported'
  const target = name + '@' + value
  if (current === undefined) {
    if (saved) return conflict('the plugin is disabled by Fleet, enable it first')
    return append(key === 'plugins' ? { package: target } : target)
  }
  if (spec(current) === target) return 'unchanged'
  if (mode !== 'force' && !(mode === 'managed' && isManaged)) return conflict(DIFFERENT)
  // Change just the package string. Never replace a user's options.
  const path: Edit['path'] = [key, index]
  let next: unknown = target
  if (Array.isArray(current)) {
    path.push(0)
    next = [target, ...current.slice(1)]
  } else if (object(current)) {
    path.push('package')
    next = { ...current, package: target }
  }
  return { path, value: target, owned: JSON.stringify(next) }
}

function mcp(data: Config, op: Operation, owned: unknown): Decision {
  const { name, intent = 'set', value, mode } = op
  if (!name || !identifier.test(name) || ['constructor', 'prototype', 'fleet-litellm'].includes(name))
    return 'unsupported'
  if (data.mcp !== undefined && !object(data.mcp)) return conflict('mcp is not an object')
  const { path, value: current, field: toggle, shadowed } = mcpServer(data, name)
  // In the older layout these names would replace OpenCode's own MCP settings.
  if (path.length === 2 && ['servers', 'timeout'].includes(name)) return 'unsupported'
  if (intent === 'set') {
    if (
      typeof value !== 'string' ||
      value.length > 384 ||
      !/^https:\/\/[a-zA-Z0-9.-]+(?::[0-9]{1,5})?(?:\/[a-zA-Z0-9._~/-]*)?$/.test(value)
    )
      return 'unsupported'
    try {
      if (new URL(value).port === '0') return 'unsupported'
    } catch {
      return 'unsupported'
    }
    if (current === undefined) {
      const entry = { type: 'remote', url: value }
      return { path, value: entry, owned: JSON.stringify(entry) }
    }
  }
  if (current === undefined)
    return intent === 'remove' ? 'unchanged' : conflict('the server is not configured')
  if (!object(current) || current.type !== 'remote') return conflict('only remote servers can be changed')
  if (intent === 'set' && current.url === value) return 'unchanged'
  // An absent flag means enabled. Each layout has its own flag and OpenCode ignores the other one.
  const enabled = toggle === 'disabled' ? current.disabled !== true : current.enabled !== false
  if ((intent === 'enable' && enabled) || (intent === 'disable' && !enabled)) return 'unchanged'
  if (mode !== 'force' && !(mode === 'managed' && owned === JSON.stringify(current)))
    return conflict(DIFFERENT)
  if (intent === 'remove') {
    // Dropping only the effective entry would bring the other definition back to life.
    if (shadowed && mode !== 'force') return conflict('the server is also defined at ' + shadowed.join('.'))
    return { path, value: undefined, owned: undefined, also: shadowed }
  }
  // Never forward existing credentials to a different endpoint, even with force.
  if (intent === 'set' && ('headers' in current || 'oauth' in current))
    return conflict('the server has credentials for its current URL')
  const field = intent === 'set' ? 'url' : toggle
  const desired = intent === 'set' ? value : (intent === 'enable') === (toggle === 'enabled')
  return { path: [...path, field], value: desired, owned: JSON.stringify({ ...current, [field]: desired }) }
}

function setting(data: Config, op: Operation, owned: unknown): Decision {
  const { kind, value, mode } = op
  if (kind === 'model' || kind === 'small_model') {
    if (typeof value !== 'string' || value.length > 96 || !/^[\w.-]+\/[\w./+:-]{1,90}$/.test(value))
      return 'unsupported'
  } else if (kind === 'default_agent') {
    if (typeof value !== 'string' || !identifier.test(value)) return 'unsupported'
  } else if (kind !== 'autoupdate' || typeof value !== 'boolean') return 'unsupported'
  let path: Path = [kind]
  let current = data[kind]
  let desired: unknown = value
  if (kind === 'small_model') ({ path, value: current } = agentModel(data, 'title'))
  if (kind === 'autoupdate') {
    ;({ path, value: current } = updatePreference(data))
    if (path[0] === 'update') desired = value ? 'auto' : 'disable'
    if (value && /^(true|1)$/i.test(process.env.OPENCODE_DISABLE_AUTOUPDATE ?? ''))
      return conflict('OPENCODE_DISABLE_AUTOUPDATE turns updates off on this device')
  }
  if (kind === 'model') {
    // An agent's own model beats the default. Report that instead of an edit nobody would notice.
    const agent = typeof data.default_agent === 'string' ? data.default_agent : 'build'
    const pinned = agentModel(data, agent)
    const model = modelReference(pinned.value)
    if (model && model.id !== value) return conflict(pinned.path.join('.') + ' sets a different model')
  }
  const reference = object(current) && modelReference(current)
  if (current === desired || (reference && !reference.variant && reference.id === desired)) return 'unchanged'
  if (current !== undefined && mode !== 'force' && !(mode === 'managed' && owned === current))
    return conflict(DIFFERENT)
  return { path, value: desired, owned: desired }
}

// Whether one file says anything about the setting an operation changes.
function defines(data: Config, op: Operation, agent: string) {
  if (op.kind === 'plugin')
    return [data.plugin, data.plugins]
      .flatMap((list) => (Array.isArray(list) ? list : []))
      .map(spec)
      .some(
        (id) =>
          typeof id === 'string' &&
          (id === op.name || id.startsWith(op.name + '@') || id === '-*' || id === '-' + op.name ||
            (/^-.+\.\*$/.test(id) && !!op.name?.startsWith(id.slice(1, -1)))),
      )
  if (op.kind === 'mcp') return mcpServer(data, op.name!).value !== undefined
  if (op.kind === 'small_model') return agentModel(data, 'title').value !== undefined
  if (op.kind === 'autoupdate') return updatePreference(data).value !== undefined
  if (op.kind === 'model') return data.model !== undefined || agentModel(data, agent).value !== undefined
  return data[op.kind] !== undefined
}

/** `others` are user files OpenCode loads before this one. They are read, never edited. */
export function plan(
  text: string,
  op: Operation,
  state: State,
  others: Config[] = [],
): { status: Result; text: string; detail?: string } {
  const skip = (status: Result) => ({ text, status })
  // The Hub contract carries only the status, so keep the reason where the developer can read it.
  const conflicted = (detail: string) => {
    const target = op.name ? op.kind + ' ' + op.name : op.kind
    health.log('warn', 'Fleet did not apply ' + target + ': ' + detail)
    return { text, status: 'conflict' as const, detail }
  }
  const data = parseConfig(text)
  const { kind, mode, intent = 'set' } = op
  if (
    !['additive', 'managed', 'force'].includes(mode) ||
    !['set', 'disable', 'enable', 'remove'].includes(intent)
  )
    return skip('unsupported')
  const component = kind === 'plugin' || kind === 'mcp'
  if (component && typeof op.name !== 'string') return skip('unsupported')
  if (!component && (op.name != null || intent !== 'set')) return skip('unsupported')
  if (intent !== 'set' && (op.value != null || mode === 'additive')) return skip('unsupported')
  if ((kind === 'diagnostics' || kind === 'rollback') && (mode !== 'additive' || op.value != null))
    return skip('unsupported')
  if (kind === 'diagnostics') return skip('unchanged')
  if (kind === 'rollback') {
    if (state.backup?.after !== text) return conflicted('the file changed since the last Fleet edit')
    const { before, owned } = state.backup
    state.owned = owned
    delete state.backup
    return { status: 'restart_required', text: before }
  }
  const key = component ? kind + ':' + op.name : kind
  const decide = kind === 'plugin' ? plugin : kind === 'mcp' ? mcp : setting
  const agents = [...others, data].map((d) => d.default_agent).filter((a): a is string => typeof a === 'string')
  const agent = agents[agents.length - 1] ?? 'build'
  const elsewhere = others.filter((d) => defines(d, op, agent))
  if (elsewhere.length) {
    // Already right in the one file that sets it. Otherwise two files would disagree, so leave both alone.
    if (elsewhere.length === 1 && !defines(data, op, agent) && decide(elsewhere[0], op, undefined) === 'unchanged')
      return skip('unchanged')
    return conflicted('another OpenCode configuration file on this device also sets it')
  }
  const edit = decide(data, op, state.owned[key])
  if (typeof edit === 'string') return skip(edit)
  if ('conflict' in edit) return conflicted(edit.conflict)
  let after = !edit.path.length
    ? text
    : edit.value === undefined
      ? removeEntry(text, edit.path)
      : applyEdits(text, modify(parserText(text), edit.path, edit.value, {}))
  if (edit.also) after = removeEntry(after, edit.also)
  if (Buffer.byteLength(after) > 1024 * 1024) return conflicted('the file would exceed 1 MiB')
  parseConfig(after)
  state.backup = { before: text, after, owned: { ...state.owned } }
  if (edit.owned === undefined) delete state.owned[key]
  else state.owned[key] = edit.owned
  return { status: after === text ? 'updated' : 'restart_required', text: after }
}
