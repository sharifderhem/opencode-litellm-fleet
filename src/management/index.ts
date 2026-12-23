import { setTimeout as delay } from 'node:timers/promises'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rmdir, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { locateCacheEntry } from '../refresh.js'
import { FLEET_NAME, LEGACY_NAME, PACKAGE_NAME, health, stateDir } from '../health.js'
import { plan } from './actions.js'
import { client, ManagementError } from './client.js'
import { atomic, parseConfig, renamedFleet, resolveUserConfig } from './config.js'
import { inventory, runtimeInventory } from './inventory.js'
import type { State } from './types.js'

async function loadState(path: string): Promise<State> {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const state = { device: randomUUID(), owned: {}, completed: {} }
    await atomic(path, JSON.stringify(state))
    return state
  }
}

// Startup only. Keep device IDs and local backups scoped to the credential and Hub.
async function manage(
  origin: string,
  key: string,
  ctx: import('@opencode/plugin').Plugin.Context,
  signal: AbortSignal,
  supportsAccess: boolean,
  migrate: boolean,
) {
  const root = join(stateDir(), 'management')
  if (!isAbsolute(root)) return health.set('management', 'skipped:invalid state directory')
  const lock = join(root, 'running')
  const id = createHash('sha256')
    .update(origin + '\0' + key)
    .digest('hex')
  const path = join(root, id + '.json')
  const save = (state: State) => atomic(path, JSON.stringify(state))
  await mkdir(root, { recursive: true, mode: 0o700 })
  try {
    await mkdir(lock)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    if (Date.now() - (await stat(lock)).mtimeMs < 120000)
      return health.set('management', 'skipped:sync running')
    await rmdir(lock)
    await mkdir(lock)
  }
  try {
    const resolveSource = () =>
      resolveUserConfig(ctx.location, origin, String(ctx.options?.provider ?? 'litellm'))
    const source = await resolveSource().catch((error) => {
      const known = [
        'Invalid JSONC',
        'Ambiguous JSONC',
        'Unsafe config',
        'Relative config override',
        'Project config override',
        'Package config override',
      ]
      throw new ManagementError(known.includes(error?.message) ? error.message : 'cannot read user config')
    })
    if (!source)
      return health.set(
        'management',
        'skipped:user provider not verified',
        'check Fleet and the HTTPS provider in user settings',
      )
    const config = source.file
    if (!config && !supportsAccess)
      return health.set('management', 'skipped:Hub lacks inventory-only support')
    const api = client(origin, key, signal)
    let state = await loadState(path)
    let text = config?.text
    if (config) {
      // One device per credential, but never transfer ownership or undo data to a different file.
      const target = createHash('sha256').update(config.path).digest('hex')
      if (state.target !== target) {
        if (state.target || source.mode !== 'standard') {
          // Preserve disabled component settings for a later return to this file.
          const profiles = (state.profiles ??= {})
          if (state.target && /^[a-f0-9]{64}$/.test(state.target))
            profiles[state.target] = { owned: state.owned, backup: state.backup }
          const saved = profiles[target]
          state.owned = saved?.owned ?? {}
          state.backup = saved?.backup
          delete profiles[target]
        }
        state.target = target
        await save(state)
      }
    }
    const runtime = await runtimeInventory(ctx)
    const payload = async () => ({
      device_id: state.device,
      inventory: {
        ...(await inventory(
          text === undefined ? source.snapshot : parseConfig(text),
          ctx.location.directory,
        )),
        ...(supportsAccess ? { config_access: source.mode } : {}),
        ...runtime,
        disabled_plugins: Object.entries(config ? state.owned : {})
          .filter(
            ([key, entry]) =>
              key.startsWith('plugin:') && typeof entry === 'object' && entry && 'disabled' in entry,
          )
          .map(([key]) => key.slice(7))
          .slice(0, 128),
      },
    })
    const actions = await api.sync(await payload())
    const device = 'device ' + state.device.slice(0, 8)
    if (!config || text === undefined)
      return health.set('management', 'ok', device + ', inventory only: ' + source.mode)
    const results = []
    let writeFailed = false
    for (const action of actions) {
      signal.throwIfAborted()
      const { id, operation, recurring } = action
      if (state.completed[id]) {
        results.push({ id, status: state.completed[id] })
        continue
      }
      if (writeFailed) {
        results.push({ id, status: 'failed' })
        continue
      }
      try {
        const next = structuredClone(state)
        const change = plan(text, operation, next)
        if (change.text !== text) {
          const current = await resolveSource()
          if (current?.file?.path !== config.path || current.file.text !== text)
            throw Error('Configuration source changed')
          // Preserve the backup before replacing the file. A failed comparison leaves the original intact.
          await atomic(path + '.backup', text)
          await atomic(config.path, change.text, text)
          text = change.text
        }
        if (!recurring) next.completed[id] = change.status
        if (!recurring || change.status === 'updated' || change.status === 'restart_required')
          await save(next)
        state = next
        results.push({ id, status: change.status })
      } catch {
        // A simultaneous local edit invalidates the remaining plans. Never upload the raw error.
        writeFailed = true
        results.push({ id, status: 'failed' })
      }
    }
    if (results.length) {
      if (writeFailed) {
        const current = await resolveSource().catch(() => undefined)
        if (current?.file?.path === config.path) text = current.file.text
      }
      await api.report({ ...(await payload()), results })
      if (Object.keys(state.completed).length) {
        state.completed = {}
        await save(state)
      }
    }
    // Only an authenticated, writable Hub client running the old npm @latest
    // package can migrate. Neither the server nor a project chooses the destination.
    if (migrate && !writeFailed && PACKAGE_NAME === LEGACY_NAME && eligibleForRename(ctx.options ?? {})) {
      try {
        const updated = renamedFleet(text)
        if (updated && (await replacementAvailable())) {
          const current = await resolveSource()
          if (current?.file?.path !== config.path || current.file.text !== text) throw Error()
          signal.throwIfAborted()
          const backup = state.backup
          const before = backup?.after === text ? renamedFleet(backup.before) : undefined
          await atomic(path + '.backup', text)
          await atomic(config.path, updated, text)
          if (backup && before) {
            state.backup = { ...backup, before, after: updated }
            await save(state)
          }
          health.log(
            'info',
            'Fleet package changed to ' + FLEET_NAME + '@latest. Restart OpenCode to load it.',
          )
        }
      } catch {
        health.log(
          'warn',
          'Fleet package migration incomplete. Check the configured package before restarting.',
        )
      }
    }
    health.set(
      'management',
      writeFailed ? 'failed:configuration write stopped' : 'ok',
      device + ', ' + source.mode + ' config, ' + results.length + ' operations checked',
    )
  } finally {
    await rmdir(lock)
  }
}

export async function startManagement(
  ctx: import('@opencode/plugin').Plugin.Context,
  discover: (
    origin: string,
  ) => Promise<{ management?: unknown; config_access?: unknown; fleet_package?: unknown }>,
  signal: AbortSignal,
) {
  if (ctx.options?.management === false) return health.set('management', 'skipped:disabled locally')
  // OpenCode can invoke setup before its provider registry is populated.
  const lookup = async () =>
    (
      await ctx.provider.list().catch(() => {
        throw new ManagementError('provider lookup failed')
      })
    ).data.find((p) => p.id === (ctx.options?.provider ?? 'litellm'))
  let provider = await lookup()
  for (const ms of [250, 750, 2000, 4000]) {
    if (provider?.settings?.baseURL) break
    await delay(ms, undefined, { signal, ref: false })
    provider = await lookup()
  }
  const base = provider?.settings?.baseURL
  if (!provider) return health.set('management', 'skipped:provider not found', 'check the Fleet provider ID')
  if (typeof base !== 'string' || !base.startsWith('https://'))
    return health.set('management', 'skipped:no HTTPS provider')
  const origin = new URL(base).origin
  const discovery = await discover(origin).catch(() => {
    throw new ManagementError('Hub discovery failed')
  })
  if (discovery.management !== 'v1') return health.set('management', 'skipped:not advertised')
  signal.throwIfAborted()
  let key = provider.settings?.apiKey
  if (provider.integrationID) {
    try {
      const connection = await ctx.integration.connection.active(provider.integrationID)
      const credential = connection && (await ctx.integration.connection.resolve(connection))
      if (credential?.type === 'key') key = credential.key
    } catch {
      throw new ManagementError('provider credential lookup failed')
    }
  }
  if (typeof key !== 'string' || !key.trim() || key.includes('{'))
    return health.set('management', 'skipped:no provider key')
  await manage(
    origin,
    key,
    ctx,
    signal,
    discovery.config_access === true,
    discovery.fleet_package === FLEET_NAME,
  )
}

export function managementFailure(error: unknown) {
  // Provider exceptions and network responses may contain secrets. Never include their text.
  health.set(
    'management',
    error instanceof ManagementError ? `failed:${error.message}` : 'failed:startup sync failed',
  )
}

export function eligibleForRename(
  options: Record<string, unknown>,
  root = fileURLToPath(new URL('../../', import.meta.url)),
  env = process.env,
) {
  return (
    options.autoRefresh !== false &&
    options.updateCheck !== false &&
    options.management !== false &&
    env.FLEET_NOTIFY_AUTO_REFRESH !== '0' &&
    env.FLEET_NOTIFY_UPDATE_CHECK !== '0' &&
    (!env.npm_config_registry || /^https:\/\/registry\.npmjs\.org\/?$/.test(env.npm_config_registry)) &&
    locateCacheEntry(root, LEGACY_NAME)?.spec === 'latest'
  )
}

export async function replacementAvailable() {
  const registry = 'https://registry.npmjs.org/' + FLEET_NAME
  const init = { signal: AbortSignal.timeout(5000), redirect: 'error' as const }
  const res = await fetch(registry + '/latest', init)
  if (!res.ok) return false
  const pkg = (await res.json()) as { name?: string; version?: string; dist?: { tarball?: string } }
  if (pkg.name !== FLEET_NAME || !/^\d+\.\d+\.\d+$/.test(pkg.version ?? '')) return false
  const url = registry + '/-/' + FLEET_NAME + '-' + pkg.version + '.tgz'
  if (pkg.dist?.tarball !== url) return false
  return (await fetch(url, { ...init, method: 'HEAD' })).ok
}
