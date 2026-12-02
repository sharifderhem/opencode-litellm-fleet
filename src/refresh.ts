import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

/**
 * Self-refresh of the OpenCode plugin cache.
 *
 * OpenCode installs `name@latest` once into its cache and never re-resolves it
 * (1.x never; 2.x only from 2.4.0). Nothing in the user's config can change
 * that, so when the plugin learns a newer version exists it removes its OWN
 * stale cache entry when the host process exits. The next OpenCode start then
 * downloads the current release. No developer config change is needed.
 *
 * Safety rules (this deletes files, so it is deliberately narrow):
 * - only a cache entry named exactly `<package>@latest` inside
 *   `<...>/opencode/{npm,packages}/`; exact pins, local paths and dev checkouts
 *   are never touched;
 * - the entry is found from where this code was loaded, not guessed;
 * - it is removed at process exit, so the running session is never disturbed;
 * - an entry that already holds the latest (or a newer) copy is left alone.
 */

/** Compare dotted numeric versions; pre-release suffixes are ignored. */
export function isNewer(latest: string, current: string): boolean {
  const parse = (v: string) => v.replace(/^v/, '').split(/[-+]/)[0].split('.').map(n => Number.parseInt(n, 10))
  const a = parse(latest), b = parse(current)
  if (a.some(Number.isNaN) || b.some(Number.isNaN)) return false
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0, y = b[i] ?? 0
    if (x !== y) return x > y
  }
  return false
}

export type CacheLocation = { entry: string; spec: string; cacheRoot: string }

/**
 * Walks up from the loaded package to the OpenCode cache entry that contains it:
 * `.../opencode/npm/<pkg>@latest/<stamp>/node_modules/<pkg>` (2.x) or
 * `.../opencode/packages/<pkg>@latest/node_modules/<pkg>` (1.x).
 */
export function locateCacheEntry(packageRoot: string, packageName: string): CacheLocation | undefined {
  let dir = resolve(packageRoot)
  for (let i = 0; i < 8; i++) {
    if (basename(dir).startsWith(`${packageName}@`)) {
      const kind = dirname(dir), cacheRoot = dirname(kind)
      if (!['npm', 'packages'].includes(basename(kind)) || basename(cacheRoot) !== 'opencode') return undefined
      return { entry: dir, spec: basename(dir).slice(packageName.length + 1), cacheRoot }
    }
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return undefined
}

/** Versions of the package installed inside one cache entry (either layout). */
export function installedVersions(entry: string, packageName: string): string[] {
  const read = (file: string) => {
    try { const v = JSON.parse(readFileSync(file, 'utf8')).version; return typeof v === 'string' ? [v] : [] } catch { return [] }
  }
  const found = read(join(entry, 'node_modules', packageName, 'package.json'))
  try {
    for (const child of readdirSync(entry, { withFileTypes: true })) {
      if (child.isDirectory() && child.name !== 'node_modules') found.push(...read(join(entry, child.name, 'node_modules', packageName, 'package.json')))
    }
  } catch { /* Entry vanished or unreadable. */ }
  return found
}

export type RefreshPlan =
  | { state: 'scheduled'; targets: string[] }
  | { state: 'not-applicable'; reason: string }

/** Decides what, if anything, may be refreshed. Pure apart from reading the cache. */
export function planRefresh(packageRoot: string, packageName: string, current: string, latest: string): RefreshPlan {
  if (!isNewer(latest, current)) return { state: 'not-applicable', reason: 'already up to date' }
  const location = locateCacheEntry(packageRoot, packageName)
  if (!location) return { state: 'not-applicable', reason: 'not loaded from the OpenCode package cache (local path or dev checkout)' }
  if (location.spec !== 'latest') return { state: 'not-applicable', reason: `config pins "${packageName}@${location.spec}", which is respected` }
  const name = `${packageName}@latest`
  const targets = ['npm', 'packages'].map(kind => join(location.cacheRoot, kind, name)).filter(existsSync)
  return targets.length ? { state: 'scheduled', targets } : { state: 'not-applicable', reason: 'cache entry not found' }
}

/** Removes stale cache entries; skips any that already contain the latest copy. Never throws. */
export function purgeStale(targets: string[], packageName: string, latest: string): string[] {
  const removed: string[] = []
  for (const target of targets) {
    try {
      if (!existsSync(target)) continue
      if (installedVersions(target, packageName).some(v => !isNewer(latest, v))) continue
      rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      removed.push(target)
    } catch { /* Best-effort: retried at the next exit. */ }
  }
  return removed
}

const armed = new Set<string>()

/** Registers the one-time purge for process exit. Idempotent per target set and version. */
export function armPurge(plan: Extract<RefreshPlan, { state: 'scheduled' }>, packageName: string, latest: string, onExit: (fn: () => void) => void, done: (removed: string[]) => void): void {
  const key = `${latest}\0${plan.targets.join('\0')}`
  if (armed.has(key)) return
  armed.add(key)
  onExit(() => { const removed = purgeStale(plan.targets, packageName, latest); if (removed.length) done(removed) })
}

/** Test hook. */
export const resetArmed = () => armed.clear()
