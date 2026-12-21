import { randomUUID } from 'node:crypto'
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, posix, win32 } from 'node:path'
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

export async function loadConfig(dir: string) {
  const found = []
  for (const name of ['opencode.json', 'opencode.jsonc']) {
    const path = join(dir, name)
    const stat = await lstat(path).catch((e) => {
      if (e.code !== 'ENOENT') throw e
    })
    if (!stat) continue
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw Error('Unsafe config')
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(path))
    found.push({ path, text, data: parseConfig(text) })
  }
  if (found.length > 1) throw Error('Multiple configuration files')
  return found[0]
}

export async function atomic(path: string, text: string, expected?: string) {
  const tmp = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(tmp, text, { flag: 'wx', mode: 0o600 })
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
  // A repository's provider override must never grant access to global settings.
  const providers = config.provider ?? config.providers
  if (!providers || typeof providers !== 'object') return false
  const entries = config.plugin ?? config.plugins
  if (!Array.isArray(entries)) return false
  const matching = entries.filter((entry) => {
    const spec = Array.isArray(entry) ? entry[0] : (entry?.package ?? entry)
    return typeof spec === 'string' && /(?:^|[/\\])opencode-fleet-notify(?:@[^/]+)?$/.test(spec)
  })
  if (matching.length !== 1 || (config.plugins && config.plugin) || (config.provider && config.providers))
    return false
  const [fleet] = matching
  const options = Array.isArray(fleet) ? fleet[1] : fleet.options
  if (options?.management === false || (options?.provider ?? 'litellm') !== selected) return false
  return Object.entries(providers).some(([id, provider]) => {
    if (id !== selected) return false
    const base = provider?.options?.baseURL ?? provider?.settings?.baseURL ?? provider?.baseURL
    try {
      return typeof base === 'string' && new URL(base).origin === origin
    } catch {
      return false
    }
  })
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
