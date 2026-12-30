import { randomUUID } from 'node:crypto'
import { access, lstat, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { constants } from 'node:fs'
import { dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  applyEdits,
  createScanner,
  findNodeAtLocation,
  SyntaxKind,
  parseTree,
  getNodeValue,
  type Node,
  type ParseError,
} from 'jsonc-parser'
import { FLEET_NAME, LEGACY_NAME } from '../health.js'
import type { Config } from './types.js'

export function globalDirectory(platform = process.platform, home = homedir(), env = process.env) {
  const paths = platform === 'win32' ? win32 : posix
  const root = env.XDG_CONFIG_HOME || paths.join(home, '.config')
  if (!paths.isAbsolute(root)) throw Error('Configuration directory must be absolute')
  return paths.join(root, 'opencode')
}

// Keep offsets aligned with the original text when it has a UTF-8 BOM.
export const parserText = (text: string) => text.replace(/^\uFEFF/, ' ')

export function parseConfig(text: string): Config {
  const errors: ParseError[] = []
  const root = parseTree(parserText(text), errors, { allowTrailingComma: true })
  if (!root || root.type !== 'object' || errors.length) throw Error('Invalid JSONC')
  function check(node: Node) {
    const keys = new Set()
    for (const child of node.children ?? []) {
      if (child.type === 'property') {
        const key = child.children?.[0].value
        if (keys.has(key) || key === '__proto__') throw Error('Ambiguous JSONC')
        keys.add(key)
      }
      check(child)
    }
  }
  check(root)
  return getNodeValue(root)
}

const filenames = ['opencode.json', 'opencode.jsonc']

// Edits need a plain file. Callers that only read can opt in to links, which are then flagged.
export async function loadFile(path: string, links = false) {
  const entry = await lstat(path).catch((e) => {
    if (e.code !== 'ENOENT') throw e
  })
  if (!entry) return
  const linked = entry.isSymbolicLink() || entry.nlink !== 1
  if (linked && !links) throw Error('Unsafe config')
  const info = linked ? await stat(path).catch(() => undefined) : entry
  if (!info?.isFile() || info.size > 1024 * 1024) throw Error('Unsafe config')
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(path))
  return { path, text, data: parseConfig(text), linked }
}

export async function loadConfig(dir: string) {
  const found = (await Promise.all(filenames.map((name) => loadFile(join(dir, name))))).filter(Boolean)
  if (found.length > 1) throw Error('Multiple configuration files')
  return found[0]
}

type Source = 'standard' | 'home' | 'custom'
type Document = { path: string; text: string; data: Config }
type Location = { directory: string; project?: { directory: string; canonical?: string } }

function within(root: string, path: string) {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

// A repository or package cache must never provide the settings that authorize management.
function checkOverride(file: string, roots: (string | undefined)[], homes: string[]) {
  if (
    roots.some(
      (root) =>
        root &&
        isAbsolute(root) &&
        dirname(root) !== root &&
        !homes.some((home) => relative(root, home) === '') &&
        within(root, file),
    )
  )
    throw Error('Project config override')
  if (file.split(sep).some((part) => ['node_modules', '.cache'].includes(part.toLowerCase())))
    throw Error('Package config override')
}
const projectRoots = (location: Location) => [
  location.directory,
  location.project?.directory,
  location.project?.canonical,
]

// Mirror the user-level sources loaded by OpenCode 2. Never spawn a nested CLI or
// search the repository/cache for matching filenames. An override must be absolute.
export function userPaths(location: Location, home = homedir(), env = process.env) {
  const paths = new Map<string, Source>()
  const add = (path: string, source: Source) => {
    if (!isAbsolute(path)) throw Error('Relative config override')
    const file = resolve(path)
    if (source === 'custom') checkOverride(file, projectRoots(location), [home])
    paths.set(file, source)
  }
  const custom = env.OPENCODE_CONFIG_DIR
  for (const name of filenames)
    add(join(custom || globalDirectory(process.platform, home, env), name), custom ? 'custom' : 'standard')
  if (env.OPENCODE_CONFIG) add(env.OPENCODE_CONFIG, 'custom')
  if (within(home, location.directory) && !/^(true|1)$/i.test(env.OPENCODE_DISABLE_PROJECT_CONFIG ?? '')) {
    for (const name of filenames) add(join(home, '.opencode', name), 'home')
  }
  return paths
}

export type ConfigAccess = Source | 'inline' | 'readonly'

export async function resolveUserConfig(location: Location, origin: string, selected: string) {
  const sources = userPaths(location)
  const docs: (Document & { linked: boolean })[] = []
  for (const [path, source] of sources) {
    const file = await loadFile(path, true)
    if (!file) continue
    const target = await realpath(path)
    const linked = file.linked || relative(target, path) !== ''
    if (linked) {
      if (source === 'custom') {
        const real = (dir?: string) => (dir ? realpath(dir).catch(() => dir) : undefined)
        const roots = projectRoots(location)
        checkOverride(target, [...roots, ...(await Promise.all(roots.map(real)))], [
          homedir(),
          (await real(homedir()))!,
        ])
      }
    }
    docs.push({ ...file, linked })
  }
  const inline = process.env.OPENCODE_CONFIG_CONTENT
  const layers = docs.map((d) => d.data)
  if (inline) layers.push(parseConfig(inline))
  if (!layers.length) return

  // Establish trust only from user-controlled documents. Never infer a trusted
  // origin from the merged runtime, where a repository can replace the provider.
  if (!trustedLayers(layers, origin, selected)) return

  // OpenCode loads every one of these files, in this order, and the last one wins. Edit only that one.
  const file = docs[docs.length - 1]
  let mode: ConfigAccess
  if (inline) mode = 'inline'
  // Dotfile managers own the target of a link. Report it, but never write through or replace it.
  else if (file.linked) mode = 'readonly'
  else {
    mode = sources.get(file.path)!
    try {
      await access(file.path, constants.W_OK)
      await access(dirname(file.path), constants.W_OK)
    } catch {
      mode = 'readonly'
    }
  }
  const writable = mode === 'standard' || mode === 'home' || mode === 'custom'
  return {
    mode,
    file: writable ? file : undefined,
    // The files that load before the edited one. Policies never change them.
    others: docs.slice(0, -1).map((d) => d.data),
    docs,
    snapshot: inline && layers.length > 1 ? [{}] : layers,
  }
}

export async function atomic(path: string, text: string, expected?: string) {
  const tmp = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(tmp, text, { flag: 'wx', mode: 0o600, flush: true })
    // A scanner or editor may briefly lock a Windows destination. Never delete
    // the original to get around a lock. Recheck the file on every attempt.
    for (let attempt = 0; ; attempt++) {
      try {
        if (expected !== undefined) {
          const info = await lstat(path)
          if (!info.isFile() || info.nlink !== 1 || !Buffer.from(expected).equals(await readFile(path)))
            throw Error('Configuration changed')
        }
        await rename(tmp, path)
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (
          process.platform !== 'win32' ||
          attempt >= 4 ||
          !['EBUSY', 'EPERM', 'EACCES'].includes(code ?? '')
        )
          throw error
        await delay(25 * 2 ** attempt)
      }
    }
  } finally {
    await unlink(tmp).catch(() => {})
  }
}

export function trusted(config: Config, origin: string, selected = 'litellm') {
  return trustedLayers([config], origin, selected)
}

function trustedLayers(layers: Config[], origin: string, selected: string) {
  let providerFound = false
  let pluginFound = false
  for (const config of layers) {
    // OpenCode 2 loads both lists. `opencode plugin add` writes `plugins` next to an older `plugin`.
    const lists = [config.plugin, config.plugins].filter((list) => list !== undefined && list !== null)
    if (!lists.every(Array.isArray)) return false
    const entries = lists.flat() as any[]
    const matching = entries.filter((entry) => {
      const spec = Array.isArray(entry) ? entry[0] : (entry?.package ?? entry)
      return (
        typeof spec === 'string' &&
        /(?:^|[/\\])(?:opencode-fleet-notify|opencode-litellm-fleet)(?:@[^/]+)?$/.test(spec)
      )
    })
    if (matching.length > 1) return false
    if (matching.length) {
      const [fleet] = matching
      const options = Array.isArray(fleet) ? fleet[1] : fleet.options
      if (options?.management === false || (options?.provider ?? 'litellm') !== selected) return false
      pluginFound = true
    }
    // Which definition wins would be a guess when both name the selected provider.
    const defined = [config.provider, config.providers].filter(
      (map) => map && typeof map === 'object' && Object.hasOwn(map, selected),
    )
    if (defined.length > 1) return false
    const providers = defined[0]
    if (!providers || typeof providers !== 'object' || !Object.hasOwn(providers, selected)) continue
    const provider = (providers as Record<string, Config>)[selected]
    const base =
      (provider?.options as Config)?.baseURL ?? (provider?.settings as Config)?.baseURL ?? provider?.baseURL
    try {
      if (typeof base !== 'string' || new URL(base).origin !== origin) return false
    } catch {
      return false
    }
    providerFound = true
  }
  return providerFound && pluginFound
}

// Remove only the selected entry and one separator. Preserve neighboring JSONC
// comments, including those between the last item and the closing bracket.
export function removeEntry(text: string, path: (string | number)[]) {
  const root = parseTree(parserText(text), [], { allowTrailingComma: true })
  const value = root && findNodeAtLocation(root, path)
  const node = value?.parent?.type === 'property' ? value.parent : value
  if (!node?.parent) throw Error('Missing entry')
  const edits = [{ offset: node.offset, length: node.length, content: '' }]
  const scanner = createScanner(text, true)
  scanner.setPosition(node.offset + node.length)
  if (scanner.scan() === SyntaxKind.CommaToken) {
    edits.push({ offset: scanner.getTokenOffset(), length: 1, content: '' })
  } else {
    const siblings = node.parent.children ?? []
    const previous = siblings[siblings.indexOf(node) - 1]
    if (previous) {
      scanner.setPosition(previous.offset + previous.length)
      if (scanner.scan() !== SyntaxKind.CommaToken) throw Error('Missing separator')
      edits.push({ offset: scanner.getTokenOffset(), length: 1, content: '' })
    }
  }
  return applyEdits(text, edits)
}

// Change exactly one package token. Never rewrite comments, option values, or other plugins.
/** The only user file that lists Fleet. Undefined when none or several do, or when it is a link. */
export function fleetFile<T extends { data: Config; linked: boolean }>(docs: T[]): T | undefined {
  const listed = docs.filter(({ data }) =>
    [data.plugin, data.plugins]
      .flatMap((list) => (Array.isArray(list) ? list : []))
      .map((entry) => (Array.isArray(entry) ? entry[0] : (entry?.package ?? entry)))
      .some((spec) => typeof spec === 'string' && /^(?:opencode-fleet-notify|opencode-litellm-fleet)(?:@|$)/.test(spec)),
  )
  return listed.length === 1 && !listed[0].linked ? listed[0] : undefined
}

export function renamedFleet(text: string): string | undefined {
  const data = parseConfig(text)
  if ('plugin' in data && 'plugins' in data) return
  const key = 'plugins' in data ? 'plugins' : 'plugin'
  const entries = data[key]
  if (!Array.isArray(entries)) return
  let path: (string | number)[] | undefined
  for (const [index, entry] of entries.entries()) {
    const tuple = Array.isArray(entry)
    const spec = tuple ? entry[0] : (entry?.package ?? entry)
    if (typeof spec !== 'string' || !/^(?:opencode-fleet-notify|opencode-litellm-fleet)(?:@|$)/.test(spec))
      continue
    if (path || spec !== LEGACY_NAME + '@latest') return
    const options = tuple ? entry[1] : entry.options
    if (
      options?.management === false ||
      options?.autoRefresh === false ||
      options?.updateCheck === false ||
      entry.enabled === false ||
      entry.version !== undefined
    )
      return
    path = [key, index]
    if (tuple) path.push(0)
    else if (typeof entry === 'object') path.push('package')
  }
  if (!path) return
  const node = findNodeAtLocation(parseTree(parserText(text), [], { allowTrailingComma: true })!, path)
  if (!node || node.type !== 'string' || node.value !== LEGACY_NAME + '@latest') return
  return (
    text.slice(0, node.offset) +
    JSON.stringify(FLEET_NAME + '@latest') +
    text.slice(node.offset + node.length)
  )
}
