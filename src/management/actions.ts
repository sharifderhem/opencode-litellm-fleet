import { applyEdits, modify } from 'jsonc-parser'
import { parseConfig, parserText, removeEntry } from './config.js'
import type { Config, Operation, Result, State } from './types.js'

const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const release =
  /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const object = (v: unknown): v is Config => v !== null && typeof v === 'object' && !Array.isArray(v)
const spec = (entry: unknown) => (Array.isArray(entry) ? entry[0] : object(entry) ? entry.package : entry)
type Edit = { path: (string | number)[]; value: unknown; owned: unknown }
type Decision = Edit | 'conflict' | 'unsupported' | 'unchanged'

function plugin(data: Config, op: Operation, owned: unknown): Decision {
  const { name, intent = 'set', value, mode } = op
  if (
    !name ||
    name.length > 96 ||
    !packageName.test(name) ||
    ['opencode-fleet-notify', 'opencode-litellm-fleet', 'node_modules', 'favicon.ico'].includes(name)
  )
    return 'unsupported'
  if (data.plugins !== undefined && data.plugin !== undefined) return 'conflict'
  const key = data.plugins !== undefined ? 'plugins' : 'plugin'
  const list = data[key] === undefined ? [] : data[key]
  if (!Array.isArray(list)) return 'conflict'
  const matches = list.flatMap((p, i) => {
    const id = spec(p)
    return typeof id === 'string' && (id === name || id.startsWith(name + '@')) ? [i] : []
  })
  if (matches.length > 1) return 'conflict'
  const index = matches[0] ?? -1
  const current = list[index]
  const saved = object(owned) ? owned.disabled : undefined
  const isManaged = typeof owned === 'string' && owned === JSON.stringify(current)
  const append = (entry: unknown): Edit => ({
    path: data[key] === undefined ? [key] : [key, -1],
    value: data[key] === undefined ? [entry] : entry,
    owned: JSON.stringify(entry),
  })
  if (intent === 'enable') {
    if (current !== undefined) return 'unchanged'
    if (!saved || !object(owned) || owned.key !== key) return 'conflict'
    return append(saved)
  }
  if (intent === 'disable' || intent === 'remove') {
    if (current === undefined) {
      if (intent === 'remove' && saved) return { path: [], value: undefined, owned: undefined }
      return 'unchanged'
    }
    if (!isManaged && mode !== 'force') return 'conflict'
    return {
      path: [key, index],
      value: undefined,
      owned: intent === 'disable' ? { disabled: current, key } : undefined,
    }
  }
  if (typeof value !== 'string' || value.length > 48 || !release.test(value)) return 'unsupported'
  const target = name + '@' + value
  if (current === undefined) {
    if (saved) return 'conflict' // Restore explicitly before replacing a disabled entry.
    return append(key === 'plugins' ? { package: target } : target)
  }
  if (spec(current) === target) return 'unchanged'
  if (mode !== 'force' && !(mode === 'managed' && isManaged)) return 'conflict'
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
  if (data.mcp !== undefined && !object(data.mcp)) return 'conflict'
  const current = object(data.mcp) ? data.mcp[name] : undefined
  const path = ['mcp', name]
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
  if (current === undefined) return intent === 'remove' ? 'unchanged' : 'conflict'
  if (!object(current) || current.type !== 'remote') return 'conflict'
  const field = intent === 'set' ? 'url' : 'disabled' in current ? 'disabled' : 'enabled'
  const desired = intent === 'set' ? value : field === 'disabled' ? intent === 'disable' : intent === 'enable'
  if (intent !== 'remove' && current[field] === desired) return 'unchanged'
  if (mode !== 'force' && !(mode === 'managed' && owned === JSON.stringify(current))) return 'conflict'
  if (intent === 'remove') return { path, value: undefined, owned: undefined }
  // Never forward existing credentials to a different endpoint, even with force.
  if (intent === 'set' && ('headers' in current || 'oauth' in current)) return 'conflict'
  if ('enabled' in current && 'disabled' in current) return 'conflict'
  return { path: [...path, field], value: desired, owned: JSON.stringify({ ...current, [field]: desired }) }
}

function setting(data: Config, op: Operation, owned: unknown): Decision {
  const { kind, value, mode } = op
  if (kind === 'model' || kind === 'small_model') {
    if (typeof value !== 'string' || value.length > 96 || !/^[\w.-]+\/[\w./+-]{1,90}$/.test(value))
      return 'unsupported'
  } else if (kind === 'default_agent') {
    if (typeof value !== 'string' || !identifier.test(value)) return 'unsupported'
  } else if (kind !== 'autoupdate' || typeof value !== 'boolean') return 'unsupported'
  const current = data[kind]
  if (current === value) return 'unchanged'
  if (current !== undefined && mode !== 'force' && !(mode === 'managed' && owned === current))
    return 'conflict'
  return { path: [kind], value, owned: value }
}

export function plan(text: string, op: Operation, state: State): { status: Result; text: string } {
  const skip = (status: Result) => ({ text, status })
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
    if (state.backup?.after !== text) return skip('conflict')
    const { before, owned } = state.backup
    state.owned = owned
    delete state.backup
    return { status: 'restart_required', text: before }
  }
  const key = component ? kind + ':' + op.name : kind
  const decide = kind === 'plugin' ? plugin : kind === 'mcp' ? mcp : setting
  const edit = decide(data, op, state.owned[key])
  if (typeof edit === 'string') return skip(edit)
  const after = !edit.path.length
    ? text
    : edit.value === undefined
      ? removeEntry(text, edit.path)
      : applyEdits(text, modify(parserText(text), edit.path, edit.value, {}))
  if (Buffer.byteLength(after) > 1024 * 1024) return skip('conflict')
  parseConfig(after)
  state.backup = { before: text, after, owned: { ...state.owned } }
  if (edit.owned === undefined) delete state.owned[key]
  else state.owned[key] = edit.owned
  return { status: after === text ? 'updated' : 'restart_required', text: after }
}
