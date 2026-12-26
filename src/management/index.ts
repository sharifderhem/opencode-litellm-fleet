import { setTimeout as delay } from 'node:timers/promises'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rmdir, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { locateCacheEntry } from '../refresh.js'
import { providerKey } from '../config.js'
import { missingKey, retryDelayMs } from '../gateway.js'
import { FLEET_NAME, LEGACY_NAME, PACKAGE_NAME, health, stateDir, type FeatureStatus } from '../health.js'
import { MCP_NAME } from '../mcp.js'
import { plan } from './actions.js'
import { client, ManagementError } from './client.js'
import { atomic, fleetFile, parseConfig, renamedFleet, resolveUserConfig } from './config.js'
import { inventory, mcpConnections, runtimeInventory } from './inventory.js'
import type { Result, State, Work } from './types.js'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const isObject = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value)

function parseState(text: string): State | undefined {
  try {
    const state = JSON.parse(text)
    const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
    if (!uuid.test(state.device) || !isObject(state.owned) || !isObject(state.completed)) return
    if (state.profiles !== undefined && !isObject(state.profiles)) return
    return state
  } catch {
    return
  }
}

async function loadState(path: string): Promise<State> {
  const text = await readFile(path, 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
  const saved = text === undefined ? undefined : parseState(text)
  if (saved) return saved
  if (text !== undefined) {
    // An interrupted write (power loss, full disk) must not disable management forever.
    await rename(path, path + '.corrupt')
    health.log('warn', 'Management state was unreadable. It was moved aside; this device checks in with a new ID.')
  }
  const state = { device: randomUUID(), owned: {}, completed: {} }
  await atomic(path, JSON.stringify(state))
  return state
}

// A rotated key starts a new device, but edits Fleet made to this same file for the same Hub
// stay managed and disabled entries stay restorable. Never copy the other key's device ID,
// completed work or undo data.
async function ownershipOf(root: string, hub: string, target: string): Promise<State['owned']> {
  let newest = 0
  let owned: State['owned'] | undefined
  for (const name of await readdir(root)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
    try {
      const file = join(root, name)
      const { mtimeMs } = await stat(file)
      const other = parseState(await readFile(file, 'utf8'))
      if (other?.hub !== hub || mtimeMs <= newest) continue
      const found = other.target === target ? other.owned : other.profiles?.[target]?.owned
      if (!found) continue
      newest = mtimeMs
      owned = found
    } catch {
      // Another key's unreadable state never blocks this one.
    }
  }
  return owned ?? {}
}

// One startup and its retries. `handled` keeps a retry from applying work twice, for example when only the
// report was lost. The Hub gives a recurring policy a new ID on every sync, so that is recognized by content.
type Run = { attempt: number; started: number; handled: Map<string, Result>; followUp?: () => Promise<void> }
const singleRun = (): Run => ({ attempt: 0, started: Infinity, handled: new Map() })
// Two project directories in one host start two runs. The one that waited for the other has nothing left to do.
const checkedIn = new Map<string, number>()

// Returns whether startup work is over (true) or should be retried (false).
const finish = (status: FeatureStatus, note?: string) => (health.set('management', status, note), true)
const again = (status: FeatureStatus, note?: string) => (health.set('management', status, note), false)

// Startup only. Keep device IDs and local backups scoped to the credential and Hub.
async function manage(
  origin: string,
  key: string,
  ctx: import('@opencode/plugin').Plugin.Context,
  signal: AbortSignal,
  supportsAccess: boolean,
  migrate: boolean,
  run: Run,
): Promise<boolean> {
  const root = join(stateDir(), 'management')
  if (!isAbsolute(root)) return finish('skipped:invalid state directory')
  const lock = join(root, 'running')
  const id = digest(origin + '\0' + key)
  const path = join(root, id + '.json')
  const save = (state: State) => atomic(path, JSON.stringify(state))
  await mkdir(root, { recursive: true, mode: 0o700 })
  try {
    await mkdir(lock)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    if (Date.now() - (await stat(lock)).mtimeMs < 120000)
      return again('skipped:sync running', 'retrying')
    await rmdir(lock)
    await mkdir(lock)
  }
  try {
    run.followUp = undefined
    if ((checkedIn.get(path) ?? 0) > run.started) return finish('ok', 'checked in from another project directory')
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
      return again(
        'skipped:user provider not verified',
        'check Fleet and the HTTPS provider in user settings',
      )
    const config = source.file
    if (!config && !supportsAccess)
      return again('skipped:Hub lacks inventory-only support')
    const api = client(origin, key, signal)
    let state = await loadState(path)
    let text = config?.text
    if (config) {
      // One device per credential, but never transfer ownership or undo data to a different file.
      const target = digest(config.path)
      const hub = digest(origin)
      if (state.target !== target || state.hub !== hub) {
        const unused = !state.target && !state.profiles && !Object.keys(state.owned).length
        if (state.target !== target && (state.target || source.mode !== 'standard')) {
          // Preserve disabled component settings for a later return to this file.
          const profiles = (state.profiles ??= {})
          if (state.target && /^[a-f0-9]{64}$/.test(state.target))
            profiles[state.target] = { owned: state.owned, backup: state.backup }
          const saved = profiles[target]
          state.owned = saved?.owned ?? {}
          state.backup = saved?.backup
          delete profiles[target]
        }
        if (unused) state.owned = await ownershipOf(root, hub, target)
        state.target = target
        state.hub = hub
        await save(state)
      }
    }
    let runtime = await runtimeInventory(ctx)
    const payload = async () => ({
      device_id: state.device,
      inventory: {
        ...(await inventory(
          text === undefined ? source.snapshot : [...source.others, parseConfig(text)],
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
    // Check-in usually runs before MCP servers have connected. Report their settled state once.
    run.followUp = async () => {
      const connections_mcp = await settledConnections(ctx, signal)
      if (!connections_mcp || sameConnections(connections_mcp, runtime.connections_mcp)) return
      runtime = { ...(await runtimeInventory(ctx)), connections_mcp }
      if (config) text = (await resolveSource())?.file?.text ?? text
      signal.throwIfAborted()
      await api.report({ ...(await payload()), results: [] })
    }
    // Recognize work per device and file: the key or the user's configuration may change between attempts.
    const handledKey = ({ id, operation, recurring }: Work) =>
      [state.device, state.target, recurring ? JSON.stringify(operation) : id].join()
    const device = 'device ' + state.device.slice(0, 8)
    if (!config || text === undefined) {
      checkedIn.set(path, performance.now())
      return finish('ok', device + ', inventory only: ' + source.mode)
    }
    const results = []
    let writeFailed = false
    for (const action of actions) {
      signal.throwIfAborted()
      const { id, operation, recurring } = action
      const previous = run.handled.get(handledKey(action))
      if (previous) {
        results.push({ id, status: previous })
        continue
      }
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
        const change = plan(text, operation, next, source.others)
        if (change.text !== text) {
          const current = await resolveSource()
          if (
            current?.file?.path !== config.path ||
            current.file.text !== text ||
            JSON.stringify(current.others) !== JSON.stringify(source.others)
          )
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
        run.handled.set(handledKey(action), change.status)
        results.push({ id, status: change.status })
      } catch {
        // A simultaneous local edit invalidates the remaining plans. Never upload the raw error.
        writeFailed = true
        run.handled.set(handledKey(action), 'failed')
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
        // The entry may be in a file that policies never edit. Only this exact name is replaced there.
        const listed = fleetFile((await resolveSource())?.docs ?? [])
        const updated = listed && renamedFleet(listed.text)
        if (updated && (await replacementAvailable())) {
          const current = await resolveSource()
          const latest = fleetFile(current?.docs ?? [])
          if (!current?.file || latest?.path !== listed.path || latest.text !== listed.text) throw Error()
          signal.throwIfAborted()
          const backup = state.backup
          const before = listed.path === config.path && backup?.after === listed.text ? renamedFleet(backup.before) : undefined
          await atomic(path + '.backup', listed.text)
          await atomic(listed.path, updated, listed.text)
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
    checkedIn.set(path, performance.now())
    return finish(
      writeFailed ? 'failed:configuration write stopped' : 'ok',
      device + ', ' + source.mode + ' config, ' + results.length + ' operations checked',
    )
  } finally {
    // Another process may have taken over a lock it considered stale. That must not undo a finished check-in.
    await rmdir(lock).catch(() => {})
  }
}

const SETTLE_LIMIT_MS = 60_000
const SETTLE_CHECK_MS = 2_000

// Reads the host's own status, never the network. Fleet's gateway entry is added and, after a failure,
// reconnected during startup, so its absence or failure counts as final only at the time limit.
async function settledConnections(ctx: import('@opencode/plugin').Plugin.Context, signal: AbortSignal) {
  if (typeof ctx.mcp?.list !== 'function') return
  for (const end = performance.now() + SETTLE_LIMIT_MS; ; ) {
    const servers = await mcpConnections(ctx)
    const gateway = servers?.find((server) => server.name === MCP_NAME)
    const ready = gateway ? gateway.status !== 'failed' : ctx.options?.mcp === false
    if (servers && ready && servers.every((server) => server.status !== 'pending')) return servers
    if (performance.now() >= end) return servers
    await delay(SETTLE_CHECK_MS, undefined, { signal, ref: false })
  }
}

type Connections = Awaited<ReturnType<typeof mcpConnections>>
function sameConnections(a: Connections, b: Connections) {
  const key = (list: Connections) => list?.map((server) => server.name + ' ' + server.status).sort().join()
  return key(a) === key(b)
}

// One check-in attempt. Resolves to true when nothing is left to do in this process.
export async function startManagement(
  ctx: import('@opencode/plugin').Plugin.Context,
  discover: (
    origin: string,
  ) => Promise<{ management?: unknown; config_access?: unknown; fleet_package?: unknown }>,
  signal: AbortSignal,
  run: Run = singleRun(),
): Promise<boolean> {
  if (ctx.options?.management === false) return finish('skipped:disabled locally')
  const provider = (
    await ctx.provider.list().catch(() => {
      throw new ManagementError('provider lookup failed')
    })
  ).data.find((p) => p.id === (ctx.options?.provider ?? 'litellm'))
  const base = provider?.settings?.baseURL
  if (!provider) return again('skipped:provider not found', 'check the Fleet provider ID; retrying')
  if (typeof base !== 'string' || !base.startsWith('https://'))
    return again('skipped:no HTTPS provider')
  const origin = new URL(base).origin
  const discovery = await discover(origin).catch(() => {
    throw new ManagementError('Hub discovery failed')
  })
  if (discovery.management !== 'v1') return finish('skipped:not advertised')
  signal.throwIfAborted()
  const key = await providerKey(ctx, provider).catch(() => {
    throw new ManagementError('provider credential lookup failed')
  })
  if (!key || key.includes('{'))
    return again(`skipped:${missingKey(provider.id, provider.settings?.apiKey, run.attempt)}`)
  return manage(
    origin,
    key,
    ctx,
    signal,
    discovery.config_access === true,
    discovery.fleet_package === FLEET_NAME,
    run,
  )
}

// OpenCode can invoke setup before its provider registry and credentials are ready, and the Hub can be
// briefly unreachable. Retry until the first successful check-in; nothing polls after that.
export async function runManagement(
  ctx: Parameters<typeof startManagement>[0],
  discover: Parameters<typeof startManagement>[1],
  signal: AbortSignal,
) {
  const run = { ...singleRun(), started: performance.now() }
  for (; !signal.aborted; run.attempt++) {
    try {
      if (await startManagement(ctx, discover, signal, run)) {
        // Best effort and never retried: the check-in itself already succeeded.
        await run.followUp?.().catch(() => {
          if (!signal.aborted) health.log('info', 'MCP status update was not delivered to the Hub.')
        })
        return
      }
    } catch (error) {
      if (signal.aborted) return
      // The Hub answered: this key is not accepted, or management is off.
      const rejected = error instanceof ManagementError && [401, 403].includes(error.status ?? 0)
      managementFailure(error, rejected ? 'not retried; restart OpenCode after access is fixed' : 'retrying')
      if (rejected) return
    }
    const ms = run.attempt ? retryDelayMs(run.attempt - 1) : 250
    await delay(ms, undefined, { signal, ref: false }).catch(() => {})
  }
}

export function managementFailure(error: unknown, note?: string) {
  // Provider exceptions and network responses may contain secrets. Never include their text.
  health.set(
    'management',
    error instanceof ManagementError ? `failed:${error.message}` : 'failed:startup sync failed',
    note,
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
