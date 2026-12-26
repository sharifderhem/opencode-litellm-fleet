import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { unzipSync } from 'fflate'
import { gatewayGet, gatewayURL, readBytes, withTimeout, type Gateway } from './gateway.js'

const run = promisify(execFile)
const MAX_BYTES = 16 * 1024 * 1024
const MAX_FILES = 512
/** Next to the skills folder, not inside it, so OpenCode does not load what is in it. */
const REMOVED = '.fleet-removed-skills'
const hash = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
type Files = Record<string, Uint8Array>
type Entry = { name: string; version?: string; source: { source: string; repo?: string; url?: string; path?: string; ref?: string; sha256?: string } }
/** `gateway` is set once this version has seen the skill offered there. Without it a skill is never withdrawn. */
type Installed = { owner: string; revision: string; hashes: Record<string, string>; gateway?: string }
type State = Record<string, Installed>
export type SyncResult = { installed: number; updated: number; unchanged: number; withdrawn: number; conflicts: string[]; failed: string[]; reasons?: string[] }
export const defaultSkillsRoot = () => join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'opencode', 'skills')

/** Status detail shared by V1 and V2. */
export const skillsSummary = (r: SyncResult) => `${r.conflicts.length} conflicts preserved${r.withdrawn ? `; ${r.withdrawn} withdrawn, kept in ${REMOVED}` : ''}`

/** V1 has no skill inventory on the legacy plugin client. Inspect discovery roots. */
export async function localSkillNames(directory: string, extra: string[] = []): Promise<Set<string>> {
  const roots = new Set([defaultSkillsRoot(), join(homedir(), '.agents', 'skills'), join(homedir(), '.claude', 'skills'), ...extra])
  for (let cursor = resolve(directory); ; cursor = dirname(cursor)) {
    for (const folder of ['.opencode', '.agents', '.claude']) roots.add(join(cursor, folder, 'skills'))
    if (dirname(cursor) === cursor) break
  }
  const names = new Set<string>()
  const walk = async (directory: string, depth: number) => {
    if (depth > 6) return
    let entries
    try { entries = await readdir(directory, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      if (entry.isDirectory()) { names.add(entry.name); await walk(join(directory, entry.name), depth + 1) }
      else if (entry.isFile() && entry.name.endsWith('.md')) {
        const text = await readFile(join(directory, entry.name), 'utf8')
        const name = /^name:\s*['"]?([a-z0-9]+(?:-[a-z0-9]+)*)['"]?\s*$/m.exec(text)?.[1]
        if (name) names.add(name)
      }
    }
  }
  for (const root of roots) await walk(root, 0)
  return names
}

function safePath(path: string): boolean {
  return !!path && !path.includes('\\') && !path.includes(':') && !path.includes('\0') && path.split('/').every(p => !!p && p !== '.' && p !== '..' && p !== '.git')
}
function sourceURL(value: string): string {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Skill sources must use credential-free HTTPS')
  return url.href
}

export function unpackZip(bytes: Uint8Array): Files {
  let size = 0; let count = 0
  const files = unzipSync(bytes, { filter(file) {
    if (file.name.endsWith('/')) return false
    if (!safePath(file.name) || ++count > MAX_FILES || (size += file.originalSize) > MAX_BYTES) throw new Error('Unsafe or oversized archive')
    return true
  } })
  // Extraction is performed ourselves as regular files: zip symlinks are never followed.
  return files
}

export async function downloadSource(entry: Entry, signal?: AbortSignal): Promise<Files> {
  const source = entry.source
  if (source.source === 'archive') {
    // Deliberately no gateway Authorization, even when the source host matches.
    const bytes = await withTimeout(30_000, signal, async linked => readBytes(await fetch(sourceURL(source.url ?? ''), { redirect: 'error', signal: linked }), MAX_BYTES))
    if (source.sha256 && (!/^[a-f0-9]{64}$/i.test(source.sha256) || hash(bytes) !== source.sha256.toLowerCase())) throw new Error('Archive digest mismatch')
    return unpackZip(bytes)
  }
  if (!['github', 'url', 'git-subdir'].includes(source.source)) throw new Error('Unsupported skill source')
  if (source.source === 'github' && !/^[\w.-]+\/[\w.-]+$/.test(source.repo ?? '')) throw new Error('Invalid GitHub repository')
  const url = sourceURL(source.source === 'github' ? `https://github.com/${source.repo}.git` : source.url ?? '')
  if (source.ref && (!/^[\w./-]+$/.test(source.ref) || source.ref.startsWith('-'))) throw new Error('Invalid git ref')
  if (source.path && !safePath(source.path)) throw new Error('Invalid source subdirectory')
  const temporary = await mkdtemp(join(tmpdir(), 'fleet-skills-'))
  // No checkout, submodules, hooks, shell expansion, or inherited Git credentials.
  const env = { PATH: process.env.PATH, HOME: temporary, XDG_CONFIG_HOME: temporary, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
  const options = { env, timeout: 60_000, maxBuffer: MAX_BYTES, signal, windowsHide: true }
  try {
    const repo = join(temporary, 'repo')
    await run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=', 'clone', '--depth=1', '--filter=blob:none', '--no-checkout', ...(source.ref ? ['--branch', source.ref] : []), '--', url, repo], options)
    // One batched blob fetch (sparse checkout) instead of one lazy network round-trip per file (25s vs 1s on real sources).
    if (source.path) await run('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', 'sparse-checkout', 'set', '--no-cone', `/${source.path}/`], options)
    await run('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', 'checkout', '-q', 'HEAD'], options)
    const tree = await run('git', ['-C', repo, 'ls-tree', '-rz', '--full-tree', 'HEAD'], options)
    const files: Files = Object.create(null); let size = 0; let count = 0
    for (const line of tree.stdout.split('\0').filter(Boolean)) {
      const match = /^(\d+) blob ([a-f0-9]+)\t(.+)$/.exec(line)
      if (!match) continue
      let path = match[3]
      if (source.path) { if (!path.startsWith(source.path + '/')) continue; path = path.slice(source.path.length + 1) }
      if (!safePath(path) || match[1] === '120000') throw new Error('Unsafe repository file')
      if (++count > MAX_FILES) throw new Error('Too many repository files')
      const blob = await run('git', ['-C', repo, 'cat-file', 'blob', match[2]], { ...options, encoding: 'buffer' })
      size += blob.stdout.length
      if (size > MAX_BYTES) throw new Error('Repository too large')
      files[path] = new Uint8Array(blob.stdout)
    }
    return files
  } finally { await rm(temporary, { recursive: true, force: true }) }
}

/** Only SKILL.md subtrees are installable. Ignore plugin hooks/MCP/commands. */
export function skillBundles(files: Files): Map<string, Files> {
  const result = new Map<string, Files>()
  for (const path of Object.keys(files)) {
    if (!safePath(path)) throw new Error('Unsafe skill path')
    if (path !== 'SKILL.md' && !path.endsWith('/SKILL.md')) continue
    const text = new TextDecoder('utf-8', { fatal: true }).decode(files[path])
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1]
    const name = frontmatter && /^name:\s*['"]?([a-z0-9]+(?:-[a-z0-9]+)*)['"]?\s*$/m.exec(frontmatter)?.[1]
    if (!name || name.length > 64 || !/^description:\s*\S/m.test(frontmatter!)) throw new Error('Skill requires a portable name and description')
    if (result.has(name)) throw new Error('Duplicate skill name')
    const prefix = path.slice(0, -'SKILL.md'.length)
    const bundle: Files = Object.create(null)
    for (const [file, bytes] of Object.entries(files)) {
      if (!file.startsWith(prefix)) continue
      const relative = file.slice(prefix.length)
      if (relative && safePath(relative)) bundle[relative] = bytes
    }
    if (Object.keys(bundle).some(p => p !== 'SKILL.md' && p.endsWith('/SKILL.md'))) throw new Error('Nested skill bundles are ambiguous')
    result.set(name, bundle)
  }
  if (!result.size) throw new Error('No SKILL.md found')
  return result
}

async function safeDirectory(path: string): Promise<void> {
  const absolute = resolve(path)
  if (dirname(absolute) !== absolute) await safeDirectory(dirname(absolute))
  try { const stat = await lstat(absolute); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe skills directory') }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; await mkdir(absolute) }
}
async function hashes(path: string, prefix = ''): Promise<Record<string, string>> {
  const result: Record<string, string> = Object.create(null)
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const name = prefix + entry.name
    if (entry.isSymbolicLink()) throw new Error('Local symlink conflict')
    if (entry.isDirectory()) Object.assign(result, await hashes(join(path, entry.name), name + '/'))
    else if (entry.isFile()) result[name] = hash(await readFile(join(path, entry.name)))
    else throw new Error('Local special-file conflict')
  }
  return result
}
/** undefined: missing. null: not a plain folder, so never touched. */
async function localCopy(path: string): Promise<Record<string, string> | null | undefined> {
  try {
    const stat = await lstat(path)
    return stat.isDirectory() && !stat.isSymbolicLink() ? await hashes(path) : null
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null }
}
/** A catalog that can prove absence: complete, well-formed and not empty (an empty one may be a new or broken gateway). */
const provesAbsence = (catalog: { plugins: Entry[]; count?: unknown }) => catalog.plugins.length > 0 && catalog.count === catalog.plugins.length
  && catalog.plugins.every(e => !!e && typeof e.name === 'string' && !!e.name && !!e.source && typeof e.source === 'object')
const equal = (a: Record<string, string>, b: Record<string, string>) => Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([p, h]) => b[p] === h)

async function acquireLock(lock: string): Promise<void> {
  try { await mkdir(lock) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    if (!(await lstat(lock)).isDirectory() || (await lstat(lock)).isSymbolicLink()) throw new Error('Unsafe sync lock')
    // A recovery marker serializes contenders reclaiming a crashed process's lock.
    const lockTime = (await lstat(lock)).mtimeMs
    const recovery = join(lock, 'recovery')
    try { await mkdir(recovery) } catch { throw new Error('Skills sync already locked') }
    let stale = false
    try {
      try {
        const pid = Number(await readFile(join(lock, 'pid'), 'utf8'))
        if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid sync lock')
        try { process.kill(pid, 0) } catch (e) { stale = (e as NodeJS.ErrnoException).code === 'ESRCH' }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
        stale = Date.now() - lockTime > 300_000
      }
      if (!stale) throw new Error('Skills sync already locked')
      await rm(lock, { recursive: true })
      // Another process may win the new lock. Never remove its lock on failure.
      await mkdir(lock)
    } finally { if (!stale) await rm(recovery, { recursive: true, force: true }) }
  }
  await writeFile(join(lock, 'pid'), String(process.pid), { flag: 'wx', mode: 0o600 })
}

export async function syncSkills(gateway: Gateway, options: {
  root?: string; signal?: AbortSignal; existingNames?: Set<string>;
  download?: typeof downloadSource;
} = {}): Promise<SyncResult> {
  const root = options.root ?? defaultSkillsRoot()
  await safeDirectory(root)
  const statePath = join(root, '.fleet-state.json'); const lock = join(root, '.fleet-lock')
  await acquireLock(lock)
  const result: SyncResult = { installed: 0, updated: 0, unchanged: 0, withdrawn: 0, conflicts: [], failed: [] }
  try {
    // Read under the lock: an older list must not undo what another process just installed.
    const response = await gatewayGet(gateway, 'claude-code/plugins', options.signal) as { plugins: Entry[]; count?: unknown }
    if (!response || !Array.isArray(response.plugins) || response.plugins.length > 200) throw new Error('Invalid skill catalog')
    let state: State = {}
    try {
      if ((await lstat(statePath)).isSymbolicLink()) throw new Error('Unsafe state')
      state = JSON.parse(await readFile(statePath, 'utf8'))
      if (!state || typeof state !== 'object' || Array.isArray(state) || Object.entries(state).some(([name, v]) => !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || !v || typeof v.owner !== 'string' || typeof v.revision !== 'string' || !v.hashes || typeof v.hashes !== 'object')) throw new Error('Invalid state')
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Cannot read managed skill state') }
    const save = async () => { const temp = join(root, `.fleet-state-${randomUUID()}`); await writeFile(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600 }); await rename(temp, statePath) }
    const fail = (name: string, error: unknown) => { result.failed.push(name); (result.reasons ??= []).push(`${name}: ${String((error as Error)?.message ?? error).replace(/\s+/g, ' ').slice(0, 160)}`) }
    const base = gatewayURL(gateway.baseURL, ''); const origin = hash(base); const ownerOf = (name: string) => hash(base + '\0' + name)
    const complete = provesAbsence(response)
    const existing = new Set(options.existingNames)
    /** Move an unedited copy out of the skills folder. An edited one stays. */
    const withdraw = async (name: string) => {
      const target = join(root, name); const current = await localCopy(target)
      if (current !== undefined) {
        if (!current || !equal(current, state[name].hashes)) { result.conflicts.push(name); return }
        const removed = join(dirname(root), REMOVED); await safeDirectory(removed)
        await rename(target, join(removed, `${name}-${randomUUID()}`)); result.withdrawn++
      }
      delete state[name]; existing.delete(name); await save()
    }
    const markSeen = async (names: string[]) => {
      const fresh = complete ? names.filter(name => state[name]?.gateway !== origin) : []
      for (const name of fresh) state[name].gateway = origin
      if (fresh.length) await save()
    }
    if (complete) {
      const offered = new Set(response.plugins.map(e => ownerOf(e.name)))
      for (const [name, row] of Object.entries(state)) {
        if (options.signal?.aborted) break
        if (row.gateway === origin && !offered.has(row.owner)) try { await withdraw(name) } catch (error) { fail(name, error) }
      }
    }
    for (const entry of response.plugins) {
      if (options.signal?.aborted) break
      if (!entry || typeof entry.name !== 'string' || !entry.source || typeof entry.source !== 'object') { result.failed.push('invalid entry'); continue }
      const owner = ownerOf(entry.name)
      const revision = hash(JSON.stringify({ version: entry.version, source: entry.source }))
      const managed = Object.entries(state).filter(([, v]) => v.owner === owner)
      try {
        const stableRevision = !!entry.version || !!entry.source.sha256
        if (stableRevision && managed.length && managed.every(([, v]) => v.revision === revision)) {
          const copies = await Promise.all(managed.map(([name]) => localCopy(join(root, name))))
          // A missing folder is installed again below, like any other offered skill.
          if (!copies.includes(undefined)) {
            managed.forEach(([name, previous], i) => { if (copies[i] && equal(copies[i]!, previous.hashes)) result.unchanged++; else result.conflicts.push(name) })
            await markSeen(managed.map(([name]) => name))
            continue
          }
        }
        const bundles = skillBundles(await (options.download ?? downloadSource)(entry, options.signal))
        for (const [name, files] of bundles) {
          const target = join(root, name); const previous = Object.hasOwn(state, name) ? state[name] : undefined
          const current = await localCopy(target)
          if (current === null || (current && (!previous || previous.owner !== owner || !equal(current, previous.hashes))) || (!current && existing.has(name))) { result.conflicts.push(name); continue }
          const next = Object.fromEntries(Object.entries(files).map(([p, bytes]) => [p, hash(bytes)]))
          if (current && equal(current, next)) { state[name] = { owner, revision, hashes: next, gateway: previous?.gateway }; await save(); result.unchanged++; continue }
          const stage = await mkdtemp(join(root, '.fleet-stage-')); const backup = join(root, `.fleet-backup-${randomUUID()}`)
          try {
            for (const [path, bytes] of Object.entries(files)) { await mkdir(dirname(join(stage, path)), { recursive: true }); await writeFile(join(stage, path), bytes, { flag: 'wx', mode: 0o600 }) }
            if (current) {
              if (!equal(await hashes(target), current)) { result.conflicts.push(name); continue }
              await rename(target, backup)
            } else {
              // Refuse a collision created while the archive was staged.
              try { await lstat(target); result.conflicts.push(name); continue } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
            }
            try { await rename(stage, target) } catch (error) { if (current) await rename(backup, target); throw error }
            state[name] = { owner, revision, hashes: next, gateway: previous?.gateway }; await save()
            if (current) { await rm(backup, { recursive: true }); result.updated++ } else result.installed++
          } finally { await rm(stage, { recursive: true, force: true }) }
        }
        await markSeen([...bundles.keys()].filter(name => state[name]?.owner === owner))
        // Skills renamed or dropped inside the bundle. What may not be withdrawn becomes the developer's own.
        if (complete) for (const [name, row] of managed) {
          if (bundles.has(name)) continue
          if (row.gateway === origin) await withdraw(name)
          if (state[name]) { delete state[name]; await save() }
        }
      } catch (error) { fail(entry.name, error) }
    }
    return result
  } finally { await rm(lock, { recursive: true, force: true }) }
}
