// Connection reliability: timeouts, credentials, startup retries and local state recovery.
import { testRoot } from './setup.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

// The plugin's retry timers never keep a process alive, so the test process needs its own handle.
const keepAlive = setInterval(() => {}, 1000)
test.after(() => clearInterval(keepAlive))

const loader = new URL('../scripts/ts-loader.mjs', import.meta.url).href
const src = (file) => new URL('../src/' + file, import.meta.url).href
const isolated = (code, env = {}) =>
  promisify(execFile)(process.execPath, ['--no-warnings', '--loader', loader, '--input-type=module', '-e', code], {
    env: { ...process.env, ...env },
    timeout: 30000,
  })

async function hangingServer(t) {
  const server = createServer(() => {})
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return `http://127.0.0.1:${server.address().port}`
}

test('a gateway request with a caller signal times out against a real hanging socket', async (t) => {
  const baseURL = (await hangingServer(t)) + '/api'
  const { stdout } = await isolated(`
    // Shorten every deadline so the old AbortSignal.any path is measured on the same scale.
    const native = AbortSignal.timeout; AbortSignal.timeout = () => native.call(AbortSignal, 300)
    const real = globalThis.setTimeout
    globalThis.setTimeout = (fn, ms, ...rest) => real(fn, ms === 15000 ? 300 : ms, ...rest)
    const { gatewayGet } = await import(${JSON.stringify(src('gateway.ts'))})
    const collect = real(function churn() { globalThis.gc?.(); real(churn, 50) }, 50)
    const stuck = real(() => { console.log('HUNG'); process.exit() }, 5000)
    await gatewayGet({ providerID: 'l', apiKey: 'k', baseURL: ${JSON.stringify(baseURL)} }, 'model/info', new AbortController().signal)
      .catch(e => console.log(e.name)); process.exit()`, { NODE_OPTIONS: '--expose-gc' }).catch((e) => ({ stdout: String(e) }))
  assert.equal(stdout.trim(), 'TimeoutError')
})

// ---- Which key is used ----
const { providerKey, resolveConfig } = await import('../src/config.ts')
const { missingKey } = await import('../src/gateway.ts')
const { startFeatures } = await import('../src/features.ts')
const { health, stateDir } = await import('../src/health.ts')

const savedCredentials = (saved) => ({
  connection: {
    active: async (id) => (saved[id] ? { id } : undefined),
    resolve: async ({ id }) => ({ type: 'key', key: saved[id] }),
  },
})

test('a saved credential is found when the host leaves integrationID empty', async (t) => {
  const provider = { id: 'litellm', settings: { baseURL: 'https://hub.test/api' } }
  const ctx = {
    options: { url: 'https://hub.test/fleet', mcp: false, skills: false },
    integration: savedCredentials({ litellm: 'saved-key', other: 'other-key' }),
    provider: { list: async () => ({ data: [provider] }), transform: async () => ({ dispose: async () => {} }) },
  }
  assert.equal((await resolveConfig(ctx)).apiKey, 'saved-key')
  const sent = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    sent.push(init.headers.Authorization)
    return Response.json({ data: [] })
  })
  const stop = startFeatures(ctx)
  await until(() => sent.length)
  await stop()
  assert.deepEqual(sent, ['Bearer saved-key'])
  // OpenCode sends model requests with the saved key even when the config has another one.
  const both = { ...provider, settings: { apiKey: 'config-key' } }
  assert.equal(await providerKey(ctx, both), 'saved-key')
  const rejecting = { ...ctx, integration: { connection: { active: async () => { throw Error('unknown integration') } } } }
  assert.equal(await providerKey(rejecting, both), 'config-key')
  await assert.rejects(providerKey(rejecting, provider))
  assert.equal(await providerKey(ctx, { ...provider, id: 'unknown' }), undefined)
  assert.equal(await providerKey({ ...ctx, integration: undefined }, provider), undefined)
})

test('status text separates a key that is still loading from one that is missing', () => {
  assert.match(missingKey('litellm', undefined, 0), /found but no key yet \(retrying\)/)
  assert.match(missingKey('litellm', undefined, 9), /no provider key .* after repeated checks/)
  assert.match(missingKey('litellm', '', 0), /is empty .*restart/)
})

// ---- Startup check-in ----
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
const { runManagement } = await import('../src/management/index.ts')

const pause = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(check, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await pause(10)) {
    const value = await check()
    if (value) return value
  }
  assert.fail('timed out: ' + check)
}

let profiles = 0
/** Fresh user profile, fake Hub and one plugin instance per call to start(). */
async function managed(t, settings = {}) {
  const root = join(testRoot, 'managed-' + profiles++)
  const old = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME }
  process.env.XDG_CONFIG_HOME = join(root, 'config')
  process.env.XDG_STATE_HOME = join(root, 'state')
  health.e = {} // Other test files point the shared instance at their own directories.
  health.statuses.clear()
  const file = join(root, 'config', 'opencode', 'opencode.json')
  const initial = JSON.stringify({
    plugin: ['opencode-litellm-fleet@latest', ...(settings.plugins ?? [])],
    provider: { litellm: { options: { baseURL: 'https://hub.test/api' } } },
  })
  await mkdir(join(root, 'config', 'opencode'), { recursive: true })
  await writeFile(file, initial)
  const hub = { status: {}, actions: () => [], calls: [], discovery: { management: 'v1', config_access: true } }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const endpoint = String(url).split('/').at(-1)
    const body = init.body ? JSON.parse(init.body) : undefined
    hub.calls.push({ endpoint, body, key: init.headers?.Authorization })
    const status = hub.status[endpoint]
    if (status) return new Response('{}', { status })
    if (endpoint === 'fleet-notify') return Response.json(hub.discovery)
    if (endpoint === 'sync') return Response.json({ actions: hub.actions() })
    return new Response(null, { status: 204 })
  })
  const provider = { id: 'litellm', settings: { baseURL: 'https://hub.test/api', apiKey: 'first-key' } }
  const ctx = { options: {}, location: { directory: root }, provider: { list: async () => ({ data: [provider] }) } }
  const stops = []
  const start = () => {
    const abort = new AbortController()
    const { discover = async (origin) => {
      const res = await fetch(origin + '/.well-known/fleet-notify', {})
      if (!res.ok) throw Error('unavailable')
      return res.json()
    } } = settings
    const done = runManagement(ctx, discover, abort.signal)
    const stop = async () => { abort.abort(); await done }
    stops.push(stop)
    return { done, stop }
  }
  t.after(async () => {
    for (const stop of stops) await stop()
    Object.assign(process.env, old)
  })
  const count = (endpoint) => hub.calls.filter((c) => c.endpoint === endpoint).length
  const last = (endpoint) => hub.calls.filter((c) => c.endpoint === endpoint).at(-1)?.body
  const read = async () => JSON.parse(await readFile(file, 'utf8'))
  const states = join(stateDir(), 'management')
  return { root, file, initial, hub, provider, ctx, start, count, last, read, states }
}
const status = () => health.statuses.get('management')
const work = (operation, recurring = false) => ({
  id: randomUUID(),
  recurring,
  operation: { intent: 'set', mode: 'additive', ...operation },
})

test('a key that appears after startup still leads to one check-in, then silence', async (t) => {
  const m = await managed(t)
  delete m.provider.settings.apiKey
  const { done } = m.start()
  await until(() => /found but no key yet \(retrying\)/.test(status()?.status))
  assert.equal(m.count('sync'), 0)
  m.provider.settings.apiKey = 'late-key'
  await done
  assert.equal(status().status, 'ok')
  await pause(1300)
  assert.equal(m.count('sync'), 1)
})

test('discovery and sync outages are retried until the first successful check-in', async (t) => {
  const m = await managed(t)
  m.hub.status = { 'fleet-notify': 503, sync: 502 }
  const { done } = m.start()
  await until(() => status()?.status === 'failed:Hub discovery failed')
  assert.equal(status().note, 'retrying')
  delete m.hub.status['fleet-notify']
  await until(() => status()?.status === 'failed:sync HTTP 502')
  delete m.hub.status.sync
  await done
  assert.equal(status().status, 'ok')
})

const server = (name, status) => ({ name, status: { status } })
test('MCP states that settle after check-in are reported exactly once', async (t) => {
  const m = await managed(t)
  let servers = [server('jira', 'pending')]
  m.ctx.mcp = { list: async () => ({ data: servers }) }
  m.hub.actions = () => [work({ kind: 'plugin', name: 'extra', value: '1.0.0' })]
  const { done } = m.start()
  await until(() => status()?.status === 'ok')
  assert.equal(m.count('report'), 1)
  // Still connecting: nothing is sent yet.
  servers = [server('jira', 'connected'), server('fleet-litellm', 'pending')]
  await pause(2300)
  assert.equal(m.count('report'), 1)
  servers = [server('jira', 'needs_auth'), server('fleet-litellm', 'connected')]
  await done
  const { device_id, inventory, results } = m.last('report')
  assert.deepEqual(results, [])
  assert.equal(device_id, m.last('sync').device_id)
  assert.equal(inventory.config_access, 'standard')
  assert.ok(inventory.config.plugins.includes('extra@1.0.0'))
  assert.deepEqual(inventory.connections_mcp, [
    { name: 'jira', status: 'needs_auth' }, { name: 'fleet-litellm', status: 'connected' },
  ])
  assert.deepEqual([m.count('sync'), m.count('report')], [1, 2])
})

test('an MCP update is skipped when nothing changed and never retried when refused', async (t) => {
  const same = await managed(t)
  same.ctx.mcp = { list: async () => ({ data: [server('fleet-litellm', 'connected')] }) }
  await same.start().done
  assert.deepEqual([same.count('sync'), same.count('report')], [1, 0])
  t.mock.restoreAll()

  const refused = await managed(t)
  let servers = []
  refused.ctx.mcp = { list: async () => ({ data: servers }) }
  refused.hub.status.report = 422
  const { done } = refused.start()
  await until(() => status()?.status === 'ok')
  servers = [server('fleet-litellm', 'connected')]
  await done
  assert.equal(status().status, 'ok')
  assert.deepEqual([refused.count('sync'), refused.count('report')], [1, 1])
})

test('a gateway that stays down is reported as failed at the time limit; closing early sends nothing', async (t) => {
  const down = await managed(t)
  let servers = []
  down.ctx.mcp = { list: async () => ({ data: servers }) }
  const { done } = down.start()
  await until(() => status()?.status === 'ok')
  servers = [server('fleet-litellm', 'failed')]
  await pause(2300)
  assert.equal(down.count('report'), 0)
  const now = performance.now.bind(performance)
  t.mock.method(performance, 'now', () => now() + 60_000)
  await done
  assert.deepEqual(down.last('report').inventory.connections_mcp, [{ name: 'fleet-litellm', status: 'failed' }])
  t.mock.restoreAll()

  const closed = await managed(t)
  closed.ctx.mcp = { list: async () => ({ data: [] }) }
  const run = closed.start()
  await until(() => status()?.status === 'ok')
  const started = Date.now()
  await run.stop()
  assert.ok(Date.now() - started < 500)
  assert.equal(closed.count('report'), 0)
})

test('a rejected key, an unadvertised Hub, an opt-out and disposal all end the retries', async (t) => {
  for (const code of [401, 403]) {
    const m = await managed(t)
    m.hub.status.sync = code
    await m.start().done
    assert.equal(status().status, 'failed:sync HTTP ' + code)
    assert.equal(m.count('sync'), 1)
    t.mock.restoreAll()
  }
  const m = await managed(t)
  m.hub.discovery = {}
  await m.start().done
  assert.equal(status().status, 'skipped:not advertised')
  m.ctx.options.management = false
  await m.start().done
  assert.equal(status().status, 'skipped:disabled locally')
  assert.equal(m.count('sync'), 0)
  m.ctx.options = {}
  m.hub.discovery = { management: 'v1' }
  m.hub.status.sync = 503
  const run = m.start()
  await until(() => m.count('sync') === 1)
  await run.stop()
  await pause(400)
  assert.equal(m.count('sync'), 1)
})

test('a retry after a lost report never applies work twice', async (t) => {
  const m = await managed(t)
  const policy = { kind: 'plugin', name: 'policy', value: '1.0.0' }
  const undo = work({ kind: 'rollback' })
  // The real Hub issues a new ID for a policy on every sync.
  m.hub.actions = () => [work(policy, true), undo]
  m.hub.status.report = 503
  const { done } = m.start()
  await until(() => m.count('report') === 1)
  assert.deepEqual(await m.read(), JSON.parse(m.initial)) // Policy applied, then undone.
  delete m.hub.status.report
  await done
  assert.equal(m.count('sync'), 2)
  assert.deepEqual(await m.read(), JSON.parse(m.initial))
  assert.deepEqual(m.last('report').results.map((r) => r.status), ['restart_required', 'restart_required'])
})

test('two project directories starting together produce one check-in', async (t) => {
  const m = await managed(t)
  await Promise.all([m.start().done, m.start().done])
  assert.equal(m.count('sync'), 1)
  assert.equal(status().status, 'ok')
})

// ---- Local state ----
test('unreadable management state is moved aside and the device checks in again', async (t) => {
  const m = await managed(t)
  await m.start().done
  const [name] = (await readdir(m.states)).filter((f) => f.endsWith('.json'))
  const first = m.last('sync').device_id
  for (const broken of ['', '{"device":"' + first, 'null', '{"device":"' + first + '"}']) {
    await writeFile(join(m.states, name), broken)
    await m.start().done
    assert.equal(status().status, 'ok')
    assert.notEqual(m.last('sync').device_id, first)
    assert.equal(await readFile(join(m.states, name + '.corrupt'), 'utf8'), broken)
  }
  assert.match(await readFile(join(stateDir(), 'fleet-notify.log'), 'utf8'), /Management state was unreadable/)
})

test('a rotated key keeps ownership of the same file but never the device ID, work or undo data', async (t) => {
  const m = await managed(t, { plugins: [['personal', { mine: 1 }]] })
  m.hub.actions = () => [
    work({ kind: 'plugin', name: 'personal', intent: 'disable', mode: 'force' }),
    work({ kind: 'plugin', name: 'fleetpkg', value: '1.0.0' }),
  ]
  await m.start().done
  const first = m.last('sync').device_id
  const [name] = (await readdir(m.states)).filter((f) => f.endsWith('.json'))
  const original = JSON.parse(await readFile(join(m.states, name), 'utf8'))
  await writeFile(join(m.states, name), JSON.stringify({ ...original, completed: { [randomUUID()]: 'updated' } }))
  m.provider.settings.apiKey = 'rotated-key'
  m.hub.actions = () => []
  await m.start().done
  assert.notEqual(m.last('sync').device_id, first)
  assert.deepEqual(m.last('sync').inventory.disabled_plugins, ['personal'])
  const [other] = (await readdir(m.states)).filter((f) => f.endsWith('.json') && f !== name)
  const rotated = JSON.parse(await readFile(join(m.states, other), 'utf8'))
  assert.deepEqual(rotated.completed, {})
  assert.equal(rotated.backup, undefined)
  m.hub.actions = () => [
    work({ kind: 'plugin', name: 'personal', intent: 'enable', mode: 'force' }),
    work({ kind: 'plugin', name: 'fleetpkg', value: '1.0.1', mode: 'managed' }),
  ]
  await m.start().done
  assert.deepEqual(m.last('report').results.map((r) => r.status), ['restart_required', 'restart_required'])
  assert.deepEqual((await m.read()).plugin, ['opencode-litellm-fleet@latest', 'fleetpkg@1.0.1', ['personal', { mine: 1 }]])
})

test('ownership is not taken from another Hub, another file or state of unknown origin', async (t) => {
  const m = await managed(t)
  await m.start().done
  const [name] = (await readdir(m.states)).filter((f) => f.endsWith('.json'))
  const state = JSON.parse(await readFile(join(m.states, name), 'utf8'))
  const owned = { 'plugin:x': { disabled: 'x@1.0.0', key: 'plugin' } }
  let n = 0
  for (const other of [{ hub: 'f'.repeat(64) }, { hub: undefined }, { target: 'f'.repeat(64) }]) {
    await writeFile(join(m.states, name), JSON.stringify({ ...state, owned, ...other }))
    m.provider.settings.apiKey = 'fresh-key-' + n++
    await m.start().done
    assert.deepEqual(m.last('sync').inventory.disabled_plugins, [])
  }
  // State written by earlier versions keeps its device ID and ownership.
  await writeFile(join(m.states, name), JSON.stringify({ ...state, owned, hub: undefined }))
  m.provider.settings.apiKey = 'first-key'
  await m.start().done
  assert.equal(m.last('sync').device_id, state.device)
  assert.deepEqual(m.last('sync').inventory.disabled_plugins, ['x'])
})

// ---- OpenCode 1 ----
async function legacyRun(t, name, { auth, project, global, code = '', options = {} }) {
  const home = join(testRoot, name)
  const cwd = join(home, 'project')
  await mkdir(join(home, '.local/share/opencode'), { recursive: true })
  await mkdir(join(home, '.opencode'), { recursive: true })
  await mkdir(cwd, { recursive: true })
  if (auth) await writeFile(join(home, '.local/share/opencode/auth.json'), JSON.stringify(auth))
  if (project) await writeFile(join(cwd, 'opencode.json'), JSON.stringify({ provider: project }))
  if (global) await writeFile(join(home, '.opencode/opencode.json'), JSON.stringify({ provider: global }))
  const { stdout } = await isolated(`
    process.chdir(${JSON.stringify(cwd)})
    const keep = setInterval(() => {}, 1000)
    const sent = []
    globalThis.reply = async url => url.includes('well-known') ? Response.json({ feed_url: new URL(url).origin + '/fleet' }) : Response.json({ version: 1, items: [], data: [] })
    const real = globalThis.fetch
    globalThis.fetch = async (url, init = {}) => { sent.push([String(url), init.headers?.Authorization]); return globalThis.reply(String(url), init, real) }
    ${code}
    const { default: mod } = await import(${JSON.stringify(src('index.ts'))})
    const client = { app: { log: async () => {} }, tui: { showToast: async () => {} }, session: { list: async () => [] } }
    let at = Date.now(); const hooks = await mod.server({ client, directory: process.cwd() }, ${JSON.stringify(options)}); const server = Date.now() - at
    at = Date.now(); await hooks.config({ provider: ${JSON.stringify(global ?? project ?? {})} }); const config = Date.now() - at
    await new Promise(r => setTimeout(r, globalThis.settle ?? 200))
    console.log('RESULT' + JSON.stringify({ sent, server, config, tool: !!hooks.tool?.fleet_ack, ack: await hooks.tool?.fleet_ack?.execute({ id: 'n1' }) })); process.exit()`,
  { HOME: home, USERPROFILE: home, XDG_STATE_HOME: '', XDG_DATA_HOME: '', XDG_CONFIG_HOME: '', XDG_CACHE_HOME: '' })
  return JSON.parse(stdout.split('RESULT')[1])
}
const hubProvider = (apiKey, baseURL = 'https://hub.test/api') => ({ options: { baseURL, ...(apiKey ? { apiKey } : {}) }, models: {} })
const feedKeys = (run) => run.sent.filter(([url]) => url.includes('/fleet/feed')).map(([, key]) => key)

test('OpenCode 1 sends the Hub only the key of the selected provider', async (t) => {
  const auth = { anthropic: { type: 'oauth', access: 'ANTHROPIC-TOKEN' }, openai: { type: 'api', key: 'OPENAI-KEY' } }
  const openai = { options: { apiKey: 'OPENAI-CONFIG-KEY', baseURL: 'https://openai.test/v1' } }
  const [saved, config, named, none, explicit, foreign] = await Promise.all([
    legacyRun(t, 'v1-saved', { auth: { ...auth, litellm: { type: 'api', key: 'hub-key' } }, global: { openai, litellm: hubProvider() } }),
    legacyRun(t, 'v1-config', { auth, project: { openai, litellm: hubProvider('config-key') } }),
    legacyRun(t, 'v1-named', { auth: { ...auth, company: { type: 'api', key: 'company-key' } }, global: { openai, company: hubProvider() }, options: { provider: 'company' } }),
    legacyRun(t, 'v1-none', { auth, global: { openai, litellm: hubProvider() } }),
    legacyRun(t, 'v1-explicit', { auth: { ...auth, litellm: { type: 'api', key: 'hub-key' } }, options: { url: 'https://hub.test/fleet' } }),
    legacyRun(t, 'v1-foreign', { global: { litellm: hubProvider('hub-key') }, code: `globalThis.reply = async url => Response.json(url.includes('well-known') ? { feed_url: 'https://elsewhere.test/fleet' } : { data: [] })` }),
  ])
  assert.deepEqual(feedKeys(saved), ['Bearer hub-key'])
  assert.deepEqual(feedKeys(config), ['Bearer config-key'])
  assert.deepEqual(feedKeys(named), ['Bearer company-key'])
  assert.deepEqual(feedKeys(none), [])
  assert.deepEqual(feedKeys(explicit), ['Bearer hub-key'])
  assert.deepEqual(feedKeys(foreign), [])
  for (const run of [saved, config, named, none, explicit, foreign]) assert.doesNotMatch(JSON.stringify(run.sent), /ANTHROPIC|OPENAI-/)
})

test('OpenCode 1 startup does not wait on a hanging Hub, and a slow one still connects', async (t) => {
  const base = await hangingServer(t)
  const global = { litellm: hubProvider('hub-key', base + '/api') }
  const [hung, slow] = await Promise.all([
    legacyRun(t, 'v1-hung', { global, code: 'globalThis.reply = (url, init, real) => real(url, init)' }),
    legacyRun(t, 'v1-slow', { global, code: `const quick = globalThis.reply; globalThis.settle = 1500
      globalThis.reply = async url => { if (url.includes('well-known')) await new Promise(r => setTimeout(r, 1800)); return quick(url) }` }),
  ])
  assert.ok(hung.server < 1900, 'server() took ' + hung.server)
  assert.ok(hung.config < 2900, 'config hook took ' + hung.config)
  assert.equal(hung.ack, 'Failed to acknowledge n1')
  assert.ok(slow.server < 1700, 'server() took ' + slow.server)
  assert.deepEqual(feedKeys(slow), ['Bearer hub-key'])
  assert.equal(slow.ack, 'Acknowledged n1')
})
