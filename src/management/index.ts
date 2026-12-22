import { setTimeout as delay } from 'node:timers/promises'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rmdir, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { health, stateDir } from '../health.js'
import { plan } from './actions.js'
import { client, ManagementError } from './client.js'
import { atomic, globalDirectory, loadConfig, parseConfig, trusted } from './config.js'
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
    if (process.env.OPENCODE_CONFIG_DIR || process.env.OPENCODE_CONFIG || process.env.OPENCODE_CONFIG_CONTENT)
      return health.set('management', 'skipped:custom OpenCode config environment')
    const config = await loadConfig(globalDirectory()).catch((error) => {
      const known = ['Invalid JSONC', 'Ambiguous JSONC', 'Unsafe config', 'Multiple configuration files']
      throw new ManagementError(known.includes(error?.message) ? error.message : 'cannot read global config')
    })
    if (!config) return health.set('management', 'skipped:missing global opencode.json or opencode.jsonc')
    if (!trusted(config.data, origin, String(ctx.options?.provider ?? 'litellm')))
      return health.set('management', 'skipped:global provider not verified', 'check Fleet and provider in global config')
    const api = client(origin, key, signal)
    let state = await loadState(path)
    let text = config.text
    const runtime = await runtimeInventory(ctx)
    const payload = async () => ({
      device_id: state.device,
      inventory: {
        ...(await inventory(parseConfig(text), ctx.location.directory)),
        ...runtime,
        disabled_plugins: Object.entries(state.owned)
          .filter(
            ([key, entry]) =>
              key.startsWith('plugin:') && typeof entry === 'object' && entry && 'disabled' in entry,
          )
          .map(([key]) => key.slice(7))
          .slice(0, 128),
      },
    })
    const actions = await api.sync(await payload())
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
      if (writeFailed) text = (await loadConfig(globalDirectory()).catch(() => undefined))?.text ?? text
      await api.report({ ...(await payload()), results })
      if (Object.keys(state.completed).length) {
        state.completed = {}
        await save(state)
      }
    }
    health.set(
      'management',
      writeFailed ? 'failed:configuration write stopped' : 'ok',
      'device ' + state.device.slice(0, 8) + ', ' + results.length + ' operations checked',
    )
  } finally {
    await rmdir(lock)
  }
}

export async function startManagement(
  ctx: import('@opencode/plugin').Plugin.Context,
  discover: (origin: string) => Promise<{ management?: unknown }>,
  signal: AbortSignal,
) {
  if (ctx.options?.management === false) return health.set('management', 'skipped:disabled locally')
  // OpenCode can invoke setup before its provider registry is populated.
  const lookup = async () =>
    (await ctx.provider.list().catch(() => {
      throw new ManagementError('provider lookup failed')
    })).data.find((p) => p.id === (ctx.options?.provider ?? 'litellm'))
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
  await manage(origin, key, ctx, signal)
}

export function managementFailure(error: unknown) {
  // Provider exceptions and network responses may contain secrets. Never include their text.
  health.set('management', error instanceof ManagementError ? `failed:${error.message}` : 'failed:startup sync failed')
}
