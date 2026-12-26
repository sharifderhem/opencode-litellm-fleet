// Edits and reports must describe the setting OpenCode really uses. The precedence below was
// checked against OpenCode 2.6.6: a native key replaces the whole older entry.
import './setup.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, symlink, link, readlink, lstat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { plan } from '../src/management/actions.js'
import { client } from '../src/management/client.js'
import { parseConfig, resolveUserConfig } from '../src/management/config.js'
import { inventory, sanitized } from '../src/management/inventory.js'
import { startManagement } from '../src/management/index.js'

const url = 'https://tools.test/mcp'
const plain = (value) => JSON.parse(JSON.stringify(value)) // Parsed JSONC has null prototypes.
const remote = (extra) => ({ type: 'remote', url: 'https://mine.test/mcp', ...extra })
const run = (config, operation, state = { owned: {} }) => {
  const text = typeof config === 'string' ? config : JSON.stringify(config)
  const result = plan(text, { intent: 'set', mode: 'force', ...operation }, state)
  return { ...result, before: text, data: plain(parseConfig(result.text)) }
}
const untouched = (result, detail) => {
  assert.equal(result.status, 'conflict')
  assert.match(result.detail, detail)
  assert.equal(result.text, result.before)
}

test('MCP edits use mcp.servers and its disabled flag when OpenCode reads the native entry', () => {
  const docs = { kind: 'mcp', name: 'docs' }
  const native = { mcp: { servers: { docs: remote() } } }
  const off = run(native, { ...docs, intent: 'disable' })
  assert.equal(off.status, 'restart_required')
  assert.deepEqual(off.data.mcp, { servers: { docs: remote({ disabled: true }) } })
  const on = run(off.text, { ...docs, intent: 'enable' })
  assert.equal(on.data.mcp.servers.docs.disabled, false)
  // The native entry wins over an older definition with the same name.
  const both = { mcp: { docs: remote({ enabled: true }), servers: { docs: remote() } } }
  assert.deepEqual(run(both, { ...docs, value: url }).data.mcp, {
    docs: remote({ enabled: true }),
    servers: { docs: remote({ url }) },
  })
  // Without that native entry the older one is effective, even next to other native servers.
  const mixed = { mcp: { docs: remote(), servers: { other: remote() } } }
  assert.equal(run(mixed, { ...docs, intent: 'disable' }).data.mcp.docs.enabled, false)
  // OpenCode ignores the other layout's flag.
  const stray = { mcp: { docs: remote({ disabled: true }) } }
  assert.equal(run(stray, { ...docs, intent: 'disable' }).data.mcp.docs.enabled, false)
  // A malformed native entry is skipped by OpenCode.
  const broken = { mcp: { docs: remote(), servers: { docs: { type: 'remote' } } } }
  assert.equal(run(broken, { ...docs, intent: 'disable' }).data.mcp.docs.enabled, false)
  assert.equal(run(native, { ...docs, intent: 'enable' }).status, 'unchanged')
})

test('new MCP servers join the layout in use and cannot replace OpenCode MCP settings', () => {
  const docs = { kind: 'mcp', name: 'docs', value: url, mode: 'additive' }
  assert.deepEqual(run({}, docs).data.mcp, { docs: { type: 'remote', url } })
  assert.deepEqual(run({ mcp: { servers: {} } }, docs).data.mcp.servers.docs, { type: 'remote', url })
  untouched(run({ mcp: { servers: { docs: remote() } } }, docs), /preserves/)
  for (const name of ['servers', 'timeout'])
    assert.equal(run({ mcp: { timeout: { startup: 1 } } }, { ...docs, name }).status, 'unsupported')
})

test('native MCP entries keep ownership, credentials and rollback rules', () => {
  const state = { owned: {} }
  const docs = { kind: 'mcp', name: 'docs', mode: 'managed' }
  const added = run({ mcp: { servers: {} } }, { ...docs, value: url }, state)
  const moved = run(added.text, { ...docs, value: url + '/v2' }, state)
  assert.equal(moved.data.mcp.servers.docs.url, url + '/v2')
  assert.equal(run(moved.text, { kind: 'rollback', mode: 'additive' }, state).text, added.text)
  const edited = added.text.replace(url, 'https://mine.test')
  untouched(run(edited, { ...docs, intent: 'disable' }, state), /preserves/)
  const secret = { mcp: { servers: { docs: remote({ headers: { Authorization: 'private' } }) } } }
  untouched(run(secret, { ...docs, mode: 'force', value: url }), /credentials/)
  const local = { mcp: { servers: { docs: { type: 'local', command: ['sample'] } } } }
  untouched(run(local, { ...docs, mode: 'force', intent: 'disable' }), /only remote/)
})

test('removing an MCP server never revives a shadowed definition', () => {
  const state = { owned: {} }
  const docs = { kind: 'mcp', name: 'docs' }
  const text = JSON.stringify({ mcp: { docs: remote(), servers: { keep: remote() } } })
  const owned = { type: 'remote', url }
  state.owned['mcp:docs'] = JSON.stringify(owned)
  const both = JSON.stringify({ mcp: { docs: remote(), servers: { docs: owned, keep: remote() } } })
  untouched(run(both, { ...docs, mode: 'managed', intent: 'remove' }, state), /also defined at mcp\.docs/)
  const removed = run(both, { ...docs, intent: 'remove' }, state)
  assert.deepEqual(removed.data.mcp, { servers: { keep: remote() } })
  assert.deepEqual(run(text, { ...docs, intent: 'remove' }).data.mcp, { servers: { keep: remote() } })
})

test('update preference is written to the native key when it exists', () => {
  const op = { kind: 'autoupdate' }
  assert.deepEqual(run({ update: 'notify' }, { ...op, value: true }).data, { update: 'auto' })
  assert.deepEqual(run({ autoupdate: true, update: 'auto' }, { ...op, value: false }).data, {
    autoupdate: true,
    update: 'disable',
  })
  assert.equal(run({ autoupdate: true, update: 'disable' }, { ...op, value: false }).status, 'unchanged')
  untouched(run({ update: 'notify' }, { ...op, value: true, mode: 'additive' }), /preserves/)
  assert.deepEqual(run({ autoupdate: true }, { ...op, value: false }).data, { autoupdate: false })
  assert.deepEqual(run({}, { ...op, value: false, mode: 'additive' }).data, { autoupdate: false })
  const state = { owned: {} }
  const added = run({ update: 'notify' }, { ...op, value: true }, state)
  assert.equal(run(added.text, { ...op, value: false, mode: 'managed' }, state).data.update, 'disable')
})

test('a local environment opt-out is reported instead of an applied update setting', (t) => {
  t.after(() => delete process.env.OPENCODE_DISABLE_AUTOUPDATE)
  process.env.OPENCODE_DISABLE_AUTOUPDATE = '1'
  untouched(run({}, { kind: 'autoupdate', value: true }), /OPENCODE_DISABLE_AUTOUPDATE/)
  assert.equal(run({}, { kind: 'autoupdate', value: false }).status, 'restart_required')
})

test('small model is written where the title agent reads it', () => {
  const op = { kind: 'small_model', value: 'hub/new' }
  const small_model = 'hub/small'
  const at = (config, mode) => run({ small_model, ...config }, { ...op, ...(mode ? { mode } : {}) })
  assert.equal(at({}).data.small_model, 'hub/new')
  assert.equal(at({ agent: { title: { temperature: 0 } } }).data.small_model, 'hub/new')
  assert.equal(at({ agent: { title: { model: 'hub/a' } } }).data.agent.title.model, 'hub/new')
  assert.equal(at({ mode: { title: { temperature: 0 } } }).data.mode.title.model, 'hub/new')
  const native = at({ agents: { title: { model: { providerID: 'hub', model: 'b' }, steps: 1 } } })
  assert.deepEqual(native.data.agents.title, { model: 'hub/new', steps: 1 })
  assert.equal(native.data.small_model, small_model)
  // An entry without a model still replaces small_model.
  assert.equal(at({ agents: { title: { steps: 1 } } }).data.agents.title.model, 'hub/new')
  untouched(at({ agents: { title: { model: 'hub/mine' } } }, 'additive'), /preserves/)
  const same = { agents: { title: { model: { providerID: 'hub', model: 'new' } } } }
  assert.equal(at(same).status, 'unchanged')
})

test('a default model hidden by the default agent is a conflict', () => {
  const op = { kind: 'model', value: 'hub/new' }
  untouched(run({ agents: { build: { model: 'hub/mine' } } }, op), /agents\.build\.model/)
  untouched(run({ default_agent: 'ops', agent: { ops: { model: 'hub/mine' } } }, op), /agent\.ops\.model/)
  assert.equal(run({ agents: { plan: { model: 'hub/mine' } } }, op).data.model, 'hub/new')
  assert.equal(run({ agents: { build: { model: 'hub/new' } } }, op).data.model, 'hub/new')
})

test('a plugin unloaded by a later removal entry is a conflict', () => {
  const op = { kind: 'plugin', name: 'example', value: '1.0.0' }
  for (const off of ['-example', '-*'])
    untouched(run({ plugins: ['example@1.0.0', off] }, op), /unloads/)
  assert.equal(run({ plugins: ['-example', 'example@1.0.0'] }, op).status, 'unchanged')
  assert.equal(run({ plugins: ['example@1.0.0', '-other'] }, op).status, 'unchanged')
})

test('inventory lists native settings by their effective value and never their contents', () => {
  const data = sanitized({
    plugins: [{ package: 'personal@1.0.0', options: { token: 'private' } }],
    agent: { reviewer: {} },
    agents: { title: { model: 'hub/title', system: 'private' } },
    small_model: 'hub/unused',
    autoupdate: true,
    update: 'disable',
    permissions: [{ action: 'shell', resource: 'private', effect: 'deny' }],
    mcp: {
      timeout: { startup: 1000 },
      old: remote({ url: 'https://user:private@host.test' }),
      flag: { enabled: false },
      servers: {
        docs: remote({ headers: { Authorization: 'private' } }),
        shell: { type: 'local', command: ['private'], environment: { KEY: 'private' } },
      },
    },
  })
  assert.deepEqual(data.mcp, ['docs', 'shell', 'old'])
  assert.deepEqual(data.agents, ['reviewer', 'title'])
  assert.equal(data.small_model, 'hub/title')
  assert.equal(data.autoupdate, false)
  assert.equal(data.permission, 'custom')
  assert.doesNotMatch(JSON.stringify(data), /private|host\.test/)
  assert.equal(sanitized({ update: 'auto' }).autoupdate, true)
  assert.equal(sanitized({ update: 'notify' }).autoupdate, 'notify')
})

test('model tags are reported and accepted, URLs and secrets are not', () => {
  assert.equal(sanitized({ model: 'hub/vendor/x:free' }).model, 'hub/vendor/x:free')
  assert.equal(sanitized({ model: { providerID: 'hub', model: 'x:free' } }).model, 'hub/x:free')
  assert.equal(sanitized({ model: 'hub/x#high' }).model, 'hub/x')
  for (const model of ['https://host/x', 'hub/user:pass@host', 'hub/x:sk-secret', 'a:b', 'hub/x free'])
    assert.equal(sanitized({ model }).model, undefined)
  for (const kind of ['model', 'small_model'])
    assert.equal(run({}, { kind, value: 'hub/vendor/x:free' }).data[kind], 'hub/vendor/x:free')
  assert.equal(run({}, { kind: 'model', value: 'https://host/x' }).status, 'unsupported')
})

test('a Hub that rejects model tags still receives the check-in', async (t) => {
  const bodies = []
  let accepts = false
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    bodies.push(JSON.parse(init.body))
    if (!accepts && init.body.includes(':free')) return new Response('{}', { status: 422 })
    return url.endsWith('/sync') ? Response.json({ actions: [] }) : new Response(null, { status: 204 })
  })
  const payload = { inventory: { config: { model: 'hub/x:free', small_model: 'hub/y' } }, results: [] }
  const api = client('https://hub.test', 'fixture', new AbortController().signal)
  await api.sync(payload)
  await api.report(payload)
  assert.deepEqual(bodies.map((b) => b.inventory.config.model), ['hub/x:free', undefined, undefined])
  assert.equal(bodies[2].inventory.config.small_model, 'hub/y')
  bodies.length = 0
  accepts = true
  await client('https://hub.test', 'fixture', new AbortController().signal).sync(payload)
  assert.equal(bodies.length, 1)
  t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 422 }))
  await assert.rejects(client('https://hub.test', 'f', new AbortController().signal).sync(payload), /HTTP 422/)
})

test('linked configuration checks in as read-only and is never written', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlink privileges')
  const home = await mkdtemp(join(tmpdir(), 'fleet-linked-'))
  const old = process.env.XDG_CONFIG_HOME
  t.after(() => {
    process.env.XDG_CONFIG_HOME = old
    delete process.env.OPENCODE_CONFIG
  })
  const text = JSON.stringify({
    plugins: ['opencode-litellm-fleet@latest'],
    providers: { litellm: { settings: { baseURL: 'https://hub.test/api' } } },
  })
  const dotfiles = join(home, 'dotfiles')
  const target = join(dotfiles, 'opencode.json')
  const project = join(home, 'repo')
  for (const dir of [dotfiles, project]) await mkdir(dir)
  await writeFile(target, text)
  const profile = async (name) => {
    process.env.XDG_CONFIG_HOME = join(home, name)
    await mkdir(process.env.XDG_CONFIG_HOME)
    return join(process.env.XDG_CONFIG_HOME, 'opencode')
  }
  const resolve = () => resolveUserConfig({ directory: project }, 'https://hub.test', 'litellm')
  const readonly = async () => {
    const source = await resolve()
    assert.equal(source.mode, 'readonly')
    assert.equal(source.file, undefined)
    assert.deepEqual(plain(source.snapshot), [JSON.parse(text)])
  }
  await symlink(dotfiles, await profile('linked-directory'))
  await readonly()
  const hard = await profile('hard')
  await mkdir(hard)
  await link(target, join(hard, 'opencode.json'))
  await readonly()
  const dir = await profile('linked-file')
  await mkdir(dir)
  const file = join(dir, 'opencode.json')
  await symlink(target, file)
  await readonly()

  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push(url)
    assert.equal(JSON.parse(init.body).inventory.config_access, 'readonly')
    const operation = { kind: 'model', value: 'litellm/x', mode: 'force' }
    return Response.json({ actions: [{ id: randomUUID(), recurring: false, operation }] })
  })
  const settings = { baseURL: 'https://hub.test/api', apiKey: 'fixture' }
  const ctx = {
    location: { directory: project },
    provider: { list: async () => ({ data: [{ id: 'litellm', settings }] }) },
  }
  const signal = new AbortController().signal
  await startManagement(ctx, async () => ({ management: 'v1' }), signal)
  assert.equal(requests.length, 0) // An older Hub cannot represent this device.
  await startManagement(ctx, async () => ({ management: 'v1', config_access: true }), signal)
  assert.deepEqual(requests, ['https://hub.test/dashboard/api/fleet-management/sync'])
  assert.equal(await readlink(file), target)
  assert.equal(await readFile(target, 'utf8'), text)
  assert.ok((await lstat(file)).isSymbolicLink())

  // An explicit override cannot use a link to trust a file inside the project.
  await profile('empty')
  const custom = join(home, 'custom.json')
  await writeFile(join(project, 'opencode.json'), text)
  await symlink(join(project, 'opencode.json'), custom)
  process.env.OPENCODE_CONFIG = custom
  await assert.rejects(resolve(), /Project config override/)
  const dangling = join(home, 'dangling.json')
  await symlink(join(home, 'missing'), dangling)
  process.env.OPENCODE_CONFIG = dangling
  await assert.rejects(resolve(), /Unsafe config/)
})

test('with several user files only the winning one is edited, and never against another file', () => {
  const state = () => ({ owned: {}, completed: {} })
  const go = (data, operation, others) =>
    plan(JSON.stringify(data), { mode: 'managed', ...operation }, state(), others)
  const memory = { kind: 'plugin', name: 'opencode-ai-hub-memory', value: '0.3.0' }
  const base = { plugins: ['opencode-litellm-fleet@latest'], model: 'litellm/a' }

  const added = go({}, memory, [base])
  assert.equal(added.status, 'restart_required')
  assert.match(added.text, /opencode-ai-hub-memory@0\.3\.0/)
  assert.equal(go({}, memory, [{ plugins: ['opencode-ai-hub-memory@0.3.0'] }]).status, 'unchanged')
  for (const entry of ['opencode-ai-hub-memory@0.2.0', '-*', '-opencode-ai-hub-memory'])
    assert.equal(go({}, memory, [{ plugins: [entry] }]).status, 'conflict', entry)
  assert.equal(go({ plugins: ['opencode-ai-hub-memory@0.3.0'] }, memory, [{ plugins: ['opencode-ai-hub-memory@0.2.0'] }]).status, 'conflict')

  assert.equal(go({}, { kind: 'model', value: 'litellm/a' }, [base]).status, 'unchanged')
  for (const mode of ['additive', 'managed', 'force'])
    assert.equal(go({}, { kind: 'model', value: 'litellm/b', mode }, [base]).status, 'conflict')
  assert.equal(go({}, { kind: 'model', value: 'litellm/b' }, [{ default_agent: 'plan', agents: { plan: { model: 'x/y' } } }]).status, 'conflict')
  const server = { kind: 'mcp', name: 'docs', value: 'https://a.test/mcp' }
  assert.equal(go({}, server, [{ mcp: { docs: { type: 'remote', url: 'https://b.test/mcp' } } }]).status, 'conflict')
  assert.equal(go({}, server, [base]).status, 'restart_required')
})

test('inventory adds up lists and reports the last value set across files', async () => {
  const { config } = await inventory(
    [
      { plugins: ['one@1.0.0'], model: 'litellm/a', default_agent: 'plan' },
      { plugins: ['two@1.0.0'], model: 'litellm/b' },
    ],
    '/nonexistent',
  )
  assert.deepEqual([config.plugins, config.model, config.default_agent], [['one@1.0.0', 'two@1.0.0'], 'litellm/b', 'plan'])
})
