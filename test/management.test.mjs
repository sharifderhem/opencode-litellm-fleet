import './setup.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, unlink, link, symlink, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { client } from '../src/management/client.js'
import { plan } from '../src/management/actions.js'
import {
  atomic,
  globalDirectory,
  loadConfig,
  parseConfig,
  fleetFile,
  renamedFleet,
  trusted,
  userPaths,
} from '../src/management/config.js'
import {
  startManagement,
  managementFailure,
  eligibleForRename,
  replacementAvailable,
} from '../src/management/index.js'
import { sanitized } from '../src/management/inventory.js'
import { resolveConfig, startupDiscovery } from '../src/config.js'

const original = `{
  // Leave my preferences alone
  "provider": {"hub": {"options":{"baseURL":"https://hub.test/api","apiKey":"secret"}}},
  "model": "hub/personal",
  "plugin": ["opencode-fleet-notify@latest", ["personal", {"token":"secret"}]],
}`
const op = (kind, value, mode = 'additive') => ({ kind, value, mode })

test('management preserves JSONC and developer edits, rejects unsupported commands', () => {
  const state = { owned: {} }
  assert.throws(() => parseConfig('{"a":1,"a":2}'))
  assert.throws(() => parseConfig('{'))
  assert.equal(plan(original, op('shell', 'unknown'), state).status, 'unsupported')
  assert.equal(plan(original, op('plugin', 'unknown@1'), state).status, 'unsupported')
  assert.equal(plan(original, op('model', 'hub/new'), state).status, 'conflict')
  assert.equal(plan(original, op('model', 'hub/new', 'managed'), state).status, 'conflict')
  const edit = plan(original, op('model', 'hub/new', 'force'), state)
  assert.equal(edit.text, original.replace('hub/personal', 'hub/new'))
  const changed = edit.text.replace('hub/new', 'hub/mine')
  assert.equal(plan(changed, op('model', 'hub/new', 'managed'), state).status, 'conflict')
  assert.equal(plan(changed, op('rollback'), state).status, 'conflict')
  assert.equal(plan(edit.text, op('rollback'), state).text, original)
  const added = plan(original, op('autoupdate', false), state)
  assert.equal(parseConfig(added.text).autoupdate, false)
  assert.equal(plan(added.text, op('autoupdate', true, 'managed'), state).status, 'restart_required')
})

test('scoped plugin is appended once and plugin options survive', () => {
  const state = { owned: {} }
  const operation = { ...op('plugin', '1.2.3'), name: '@team/example' }
  const { text } = plan(original, operation, state)
  assert.deepEqual(parseConfig(text).plugin, [...parseConfig(original).plugin, '@team/example@1.2.3'])
  assert.equal(plan(text, operation, state).status, 'unchanged')
})

test('reports only selected identifiers and never sends plugin options, paths or credentials', () => {
  const config = parseConfig(original)
  assert.equal(trusted(config, 'https://other.test'), false)
  config.plugin.push('/home/secret/plugin', 'https://secret', 'sk-secret')
  config.mcp = { shared: { headers: { Authorization: 'secret' } } }
  config.permission = { edit: 'secret' }
  const data = sanitized(config)
  assert.deepEqual(data.plugins, ['opencode-fleet-notify@latest', 'personal'])
  assert.equal(JSON.stringify(data).includes('secret'), false)
})

test('startup sync discovers management, persists a lost report and skips replay', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fleet-management-'))
  const old = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = root
  t.after(() => {
    process.env.XDG_CONFIG_HOME = old
  })
  await mkdir(globalDirectory())
  const file = join(globalDirectory(), 'opencode.jsonc')
  await writeFile(
    file,
    original.replace(
      '"opencode-fleet-notify@latest"',
      '["opencode-fleet-notify@latest", {"provider":"hub"}]',
    ),
  )
  const id = randomUUID()
  let report,
    fail = true,
    syncs = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('fleet-notify'))
      return Response.json({ feed_url: 'https://hub.test/dashboard/api/fleet', management: 'v1' })
    assert.equal(init.body.includes('secret'), false)
    if (url.endsWith('/sync')) {
      syncs++
      return Response.json({
        actions: [{ id, operation: op('model', 'hub/forced', 'force'), recurring: false }],
      })
    }
    report = JSON.parse(init.body)
    return new Response(null, { status: fail ? 503 : 204 })
  })
  const ctx = {
    options: { provider: 'hub' },
    location: { directory: root },
    provider: {
      list: async () => ({
        data: [{ id: 'hub', settings: { baseURL: 'https://hub.test/api', apiKey: 'test' } }],
      }),
    },
  }
  const discover = startupDiscovery()
  assert.equal((await resolveConfig(ctx, discover)).url, 'https://hub.test/dashboard/api/fleet')
  await startManagement(ctx, async () => ({}), new AbortController().signal)
  assert.equal(syncs, 0)
  const run = () => startManagement(ctx, discover, new AbortController().signal)
  await assert.rejects(run(), /report HTTP 503/)
  assert.equal(report.inventory.config.model, 'hub/forced')
  await writeFile(
    file,
    original.replace(
      '"opencode-fleet-notify@latest"',
      '["opencode-fleet-notify@latest", {"provider":"hub"}]',
    ),
  )
  fail = false
  await run()
  assert.equal(parseConfig(await readFile(file, 'utf8')).model, 'hub/personal')
  assert.equal(syncs, 2)
  assert.deepEqual(report.results, [{ id, status: 'restart_required' }])
})

test('OpenCode 2 object entries preserve developer options and expose only package names', () => {
  const source = JSON.stringify({ plugins: [{ package: 'personal', options: { password: 'private' } }] })
  const operation = { ...op('plugin', '1.2.3'), name: '@team/example' }
  const state = { owned: {} }
  const { text } = plan(source, operation, state)
  const data = parseConfig(text)
  assert.equal(data.plugins[1].package, '@team/example@1.2.3')
  assert.equal(data.plugins[0].options.password, 'private')
  assert.deepEqual(sanitized(data).plugins, ['personal', '@team/example@1.2.3'])
  assert.equal(plan(text, operation, state).status, 'unchanged')
})

const component = (kind, name, intent, value, mode = 'managed') => ({ kind, name, intent, value, mode })

test('different plugin packages remain independent across upgrades, disable, restore and removal', () => {
  const state = { owned: {} }
  let text = original
  const run = (name, intent, value, mode) => {
    const result = plan(text, component('plugin', name, intent, value, mode), state)
    text = result.text
    return result.status
  }
  assert.equal(run('first', 'set', '1.2.3'), 'restart_required')
  assert.equal(run('@org/second', 'set', '1.0.0-beta.1'), 'restart_required')
  assert.equal(run('first', 'set', '2.0.0', 'additive'), 'conflict')
  assert.equal(run('first', 'set', '2.0.0'), 'restart_required')
  assert.equal(run('first', 'disable'), 'restart_required')
  assert.equal(run('first', 'disable'), 'unchanged')
  assert.equal(run('first', 'enable'), 'restart_required')
  assert.equal(run('@org/second', 'remove'), 'restart_required')
  assert.deepEqual(parseConfig(text).plugin, [...parseConfig(original).plugin, 'first@2.0.0'])
  assert.equal(run('personal', 'remove'), 'conflict')
  assert.equal(run('personal', 'set', '1.0.0', 'force'), 'restart_required')
  assert.equal(parseConfig(text).plugin[1][0], 'personal@1.0.0')
  assert.equal(parseConfig(text).plugin[1][1].token, 'secret')
  text = text.replace('token', 'userEdited')
  assert.equal(run('personal', 'disable'), 'conflict')
  assert.equal(run('first', 'disable'), 'restart_required')
  assert.equal(run('first', 'remove'), 'updated')
  assert.equal(run('first', 'enable'), 'conflict')
})

test('rejects package sources, self management and unpinned versions', () => {
  for (const [name, value] of [
    ['opencode-fleet-notify', '1.0.0'],
    ['x', 'latest'],
    ['x', '^1.0.0'],
    ['/tmp/plugin', '1.0.0'],
    ['https://example.com', '1.0.0'],
    ['demo', 'file:local'],
  ]) {
    assert.equal(
      plan(original, component('plugin', name, 'set', value, 'force'), { owned: {} }).status,
      'unsupported',
    )
  }
  const installed = plan('{}', component('plugin', 'example', 'set', '2.0.0'), { owned: {} })
  assert.deepEqual(parseConfig(installed.text).plugin, ['example@2.0.0'])
  assert.equal(
    plan('{"plugin":["example","example@latest"]}', component('plugin', 'example', 'set', '2.0.0', 'force'), {
      owned: {},
    }).status,
    'conflict',
  )
})

test('remote MCP lifecycle protects local commands and credentials', () => {
  const state = { owned: {} }
  const run = (text, intent, value, mode) => plan(text, component('mcp', 'docs', intent, value, mode), state)
  const url = 'https://example.com/mcp'
  const added = run(original, 'set', url)
  assert.equal(parseConfig(added.text).mcp.docs.url, url)
  const disabled = run(added.text, 'disable')
  assert.equal(parseConfig(disabled.text).mcp.docs.enabled, false)
  const enabled = run(disabled.text, 'enable')
  assert.equal(parseConfig(enabled.text).mcp.docs.enabled, true)
  assert.equal(parseConfig(run(enabled.text, 'remove').text).mcp.docs, undefined)
  for (const value of ['http://localhost', 'https://user@host', 'https://host/?token=secret']) {
    assert.equal(run(original, 'set', value).status, 'unsupported')
  }
  for (const docs of [
    { type: 'remote', url: 'https://old.test', headers: { auth: 'private' } },
    { type: 'local', command: ['sample'] },
  ]) {
    assert.equal(run(JSON.stringify({ mcp: { docs } }), 'set', url, 'force').status, 'conflict')
  }
})

test('project options cannot nominate a different global provider or undo an opt-out', () => {
  const data = parseConfig(original)
  data.provider.litellm = { options: { baseURL: 'https://primary.test/api' } }
  assert.equal(trusted(data, 'https://primary.test'), true)
  assert.equal(trusted(data, 'https://hub.test', 'hub'), false)
  data.plugin[0] = ['opencode-fleet-notify@latest', { management: false }]
  assert.equal(trusted(data, 'https://primary.test'), false)
})

test('removing a plugin leaves neighboring JSONC comments in place', () => {
  const source = '{"plugin":["personal", /* important */ "example@1.0.0", // last\n]}'
  const result = plan(source, component('plugin', 'example', 'remove', null, 'force'), { owned: {} })
  assert.deepEqual(parseConfig(result.text).plugin, ['personal'])
  assert.match(result.text, /important/)
  assert.match(result.text, /last/)
})

test('Windows config paths, UTF-8 BOM, CRLF, Unicode and comments survive edit and rollback', async () => {
  assert.equal(globalDirectory('win32', 'C:/Users/Jane Doe', {}), 'C:\\Users\\Jane Doe\\.config\\opencode')
  assert.equal(
    globalDirectory('win32', 'C:/Users/Dev', { XDG_CONFIG_HOME: 'D:/Settings' }),
    'D:\\Settings\\opencode',
  )
  assert.throws(() => globalDirectory('win32', 'C:/Users/Dev', { XDG_CONFIG_HOME: 'project' }))
  const dir = await mkdtemp(join(tmpdir(), 'fleet 专案 '))
  const file = join(dir, 'opencode.jsonc')
  const text = '\uFEFF{\r\n // قاعدة\r\n "plugin": ["personal"],\r\n}\r\n'
  await writeFile(file, text)
  assert.equal((await loadConfig(dir)).text, text)
  const state = { owned: {} }
  const installed = plan(text, component('plugin', 'extra', 'set', '1.0.0'), state)
  assert.equal(installed.text, text.replace('"personal"', '"personal","extra@1.0.0"'))
  await atomic(file, installed.text, text)
  assert.equal(plan(installed.text, component('plugin', 'extra', 'remove'), state).text, text)
  assert.equal(plan(text, op('rollback'), state).text, installed.text)
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600)
})

test('concurrent edits, ambiguous files, links and invalid encodings are preserved', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-edits-'))
  const file = join(dir, 'opencode.json')
  await writeFile(file, original)
  await assert.rejects(atomic(file, '{}', 'old'))
  assert.deepEqual(await readdir(dir), ['opencode.json'])
  await link(file, join(dir, 'other'))
  await assert.rejects(atomic(file, '{}', original))
  await assert.rejects(loadConfig(dir))
  assert.equal(await readFile(file, 'utf8'), original)
  const second = await mkdtemp(join(tmpdir(), 'fleet-json-'))
  await writeFile(join(second, 'opencode.json'), Buffer.from([123, 255, 125]))
  await assert.rejects(loadConfig(second))
  await writeFile(join(second, 'opencode.json'), '{}')
  await writeFile(join(second, 'opencode.jsonc'), '{}')
  await assert.rejects(loadConfig(second))
  if (process.platform !== 'win32') {
    const third = await mkdtemp(join(tmpdir(), 'fleet-link-'))
    await symlink(file, join(third, 'opencode.json'))
    await assert.rejects(loadConfig(third))
  }
})

test('duplicate deliveries and recurring undo requests are rejected before applying any assignments', async (t) => {
  const api = client('https://hub.test', 'fixture', new AbortController().signal)
  const task = { id: randomUUID(), recurring: false, operation: op('rollback', null) }
  let actions = [task, task]
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    assert.equal(options.redirect, 'error')
    return Response.json({ actions })
  })
  await assert.rejects(api.sync({}), /Invalid assignments/)
  actions = [{ ...task, recurring: true }]
  await assert.rejects(api.sync({}), /Invalid assignments/)
  actions = [task]
  assert.deepEqual(await api.sync({}), actions)
})

test('duplicate Fleet settings cannot bypass a global opt-out', () => {
  const config = {
    provider: { litellm: { options: { baseURL: 'https://hub.test/api' } } },
    plugin: ['opencode-fleet-notify@latest', ['opencode-fleet-notify@latest', { management: false }]],
  }
  assert.equal(trusted(config, 'https://hub.test'), false)
})

test('management reports safe failure stages without keys, raw errors or response bodies', async (t) => {
  const { health } = await import('../src/health.js')
  const signal = new AbortController().signal
  const secret = 'private-fixture-value'
  const api = client('https://hub.test', secret, signal)
  t.mock.method(globalThis, 'fetch', async () => new Response(secret, { status: 401 }))
  await api.sync({}).catch(managementFailure)
  assert.match(health.report(), /failed:sync HTTP 401/)
  assert.equal(health.report().includes(secret), false)
  const ctx = {
    provider: {
      list: async () => ({ data: [{ id: 'litellm', settings: { baseURL: 'https://hub.test' } }] }),
    },
  }
  await startManagement(
    ctx,
    async () => {
      throw Error(secret)
    },
    signal,
  ).catch(managementFailure)
  assert.match(health.report(), /failed:Hub discovery failed/)
  managementFailure(new Error(secret))
  assert.equal(health.report().includes(secret), false)
})

test('home config follows project boundaries and explicit overrides stay outside project and cache', () => {
  const home = join(tmpdir(), 'profile')
  const location = { directory: join(home, 'repo', 'src'), project: { directory: join(home, 'repo') } }
  const file = join(home, '.opencode', 'opencode.json')
  assert.ok(userPaths(location, home, {}).has(file))
  assert.ok(!userPaths(location, home, { OPENCODE_DISABLE_PROJECT_CONFIG: 'true' }).has(file))
  assert.ok(!userPaths({ directory: home + '-other' }, home, {}).has(file))
  for (const path of [
    'relative.json',
    join(home, 'repo', 'opencode.json'),
    join(home, '.cache', 'opencode.json'),
    join(home, 'node_modules', 'opencode.json'),
  ])
    assert.throws(() => userPaths(location, home, { OPENCODE_CONFIG: path }), /override/)
})

test('startup checks in only verified user profiles and scopes undo to one file', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'fleet-layout-'))
  const keys = [
    'HOME',
    'USERPROFILE',
    'XDG_CONFIG_HOME',
    'XDG_STATE_HOME',
    'OPENCODE_CONFIG',
    'OPENCODE_CONFIG_DIR',
    'OPENCODE_CONFIG_CONTENT',
    'OPENCODE_DISABLE_PROJECT_CONFIG',
  ]
  for (const key of keys) {
    const old = process.env[key]
    delete process.env[key]
    t.after(() => {
      if (old === undefined) delete process.env[key]
      else process.env[key] = old
    })
  }
  process.env.HOME = process.env.USERPROFILE = home
  process.env.XDG_CONFIG_HOME = join(home, 'config')
  process.env.XDG_STATE_HOME = join(home, 'state')
  const project = join(home, 'repo')
  for (const dir of [project, globalDirectory(), join(home, '.opencode')])
    await mkdir(dir, { recursive: true })
  const file = join(home, '.opencode', 'opencode.json')
  const standard = join(globalDirectory(), 'opencode.jsonc')
  const custom = join(home, 'custom.json')
  const settings = original.replace('"hub":', '"litellm":')
  const ctx = {
    location: { directory: project },
    provider: {
      list: async () => ({
        data: [{ id: 'litellm', settings: { baseURL: 'https://hub.test/api', apiKey: 'fixture-key' } }],
      }),
    },
  }
  const run = (access = true) =>
    startManagement(
      ctx,
      async () => ({ management: 'v1', config_access: access }),
      new AbortController().signal,
    )
  const requests = []
  let operation = op('autoupdate', false)
  let race = false
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.doesNotMatch(init.body, /fixture-key|secret|fleet-layout-/)
    requests.push(JSON.parse(init.body))
    if (url.endsWith('/sync')) {
      if (race) await writeFile(standard, settings)
      return Response.json({ actions: [{ id: randomUUID(), operation, recurring: false }] })
    }
    return new Response(null, { status: 204 })
  })
  await writeFile(join(project, 'opencode.json'), settings)
  await run()
  assert.equal(requests.length, 0)
  await writeFile(file, settings)
  process.env.OPENCODE_CONFIG_CONTENT = settings.replace('hub.test', 'other.test')
  await run()
  assert.equal(requests.length, 0)
  process.env.OPENCODE_CONFIG_CONTENT = '{}'
  await run(false)
  assert.equal(requests.length, 0)
  await run()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].inventory.config_access, 'inline')
  delete process.env.OPENCODE_CONFIG_CONTENT
  race = true
  await run()
  assert.equal(requests.at(-1).results[0].status, 'failed')
  race = false
  const shared = settings.replace('{', '{ "autoupdate": true,')
  await writeFile(standard, shared)
  await run()
  // Two files: only the last one loaded may be edited, but the other sets this, so neither changes.
  assert.equal(requests.at(-1).inventory.config_access, 'home')
  assert.equal(requests.at(-1).results[0].status, 'conflict')
  assert.equal(await readFile(standard, 'utf8'), shared)
  assert.equal(await readFile(file, 'utf8'), settings)
  await unlink(standard)
  await run()
  assert.equal(requests.at(-1).inventory.config_access, 'home')
  const edited = await readFile(file, 'utf8')
  assert.equal(parseConfig(edited).autoupdate, false)
  operation = op('rollback')
  process.env.OPENCODE_DISABLE_PROJECT_CONFIG = 'true'
  process.env.OPENCODE_CONFIG = custom
  await writeFile(custom, edited)
  await run()
  assert.equal(requests.at(-1).inventory.config_access, 'custom')
  assert.equal(requests.at(-1).results[0].status, 'conflict')
  assert.equal(await readFile(custom, 'utf8'), edited)
  delete process.env.OPENCODE_CONFIG
  delete process.env.OPENCODE_DISABLE_PROJECT_CONFIG
  await run()
  assert.equal(await readFile(file, 'utf8'), settings)
  assert.equal(new Set(requests.map((r) => r.device_id)).size, 1)
})

test('migration changes only the package token in JSONC for all entry formats', () => {
  for (const entry of [
    '"opencode-fleet-notify@latest"',
    '["opencode-fleet-notify@latest", {"provider":"litellm"}]',
    '{"package":"opencode-fleet-notify@latest","options":{"keep":42}}',
  ]) {
    const input =
      '\uFEFF{\r\n // opencode-fleet-notify@latest\r\n "plugins":[' +
      entry +
      ', "personal@1",], "note":"opencode-fleet-notify@latest",}'
    const updated = renamedFleet(input)
    assert.equal(
      updated,
      input.replace(
        entry + ', "personal',
        entry.replace('opencode-fleet-notify', 'opencode-litellm-fleet') + ', "personal',
      ),
    )
    assert.equal(renamedFleet(updated), undefined)
  }
  const next = renamedFleet(original)
  assert.ok(trusted(parseConfig(next), 'https://hub.test', 'litellm') === false)
  const config = parseConfig(next)
  config.provider.litellm = config.provider.hub
  assert.ok(trusted(config, 'https://hub.test'))
  assert.equal(
    plan(next, { ...op('plugin', '1.0.0', 'force'), name: 'opencode-litellm-fleet' }, { owned: {} }).status,
    'unsupported',
  )
})
test('migration skips conflicting entries, explicit opt-outs, local paths and pins', () => {
  const old = 'opencode-fleet-notify@latest'
  for (const plugin of [
    ['opencode-fleet-notify'],
    ['opencode-fleet-notify@0.10.2'],
    ['./' + old],
    [old, old],
    [old, 'opencode-litellm-fleet@latest'],
    [[old, { management: false }]],
    [[old, { autoRefresh: false }]],
    [{ package: old, options: { updateCheck: false } }],
    [{ package: old, enabled: false }],
  ]) {
    assert.equal(renamedFleet(JSON.stringify({ plugin })), undefined)
  }
  const root = join(tmpdir(), 'opencode', 'npm', old, '123', 'node_modules', 'opencode-fleet-notify')
  assert.equal(eligibleForRename({}, root, {}), true)
  assert.equal(eligibleForRename({ autoRefresh: false }, root, {}), false)
  assert.equal(eligibleForRename({}, root, { FLEET_NOTIFY_UPDATE_CHECK: '0' }), false)
  assert.equal(eligibleForRename({}, root.replace('@latest', '@1.0.0'), {}), false)
  assert.equal(eligibleForRename({}, tmpdir(), {}), false)
})
test('migration defers if the new package or tarball is unavailable and never follows registry overrides', async (t) => {
  const name = 'opencode-litellm-fleet'
  const tarball = 'https://registry.npmjs.org/' + name + '/-/' + name + '-0.11.0.tgz'
  let url = 'https://other.test/pkg',
    available = false
  t.mock.method(globalThis, 'fetch', async (target, init) => {
    assert.equal(init.redirect, 'error')
    assert.equal(init.headers, undefined)
    if (init.method === 'HEAD') {
      assert.equal(target, tarball)
      return new Response(null, { status: available ? 200 : 404 })
    }
    assert.equal(target, 'https://registry.npmjs.org/' + name + '/latest')
    return Response.json({ name, version: '0.11.0', dist: { tarball: url } })
  })
  assert.equal(await replacementAvailable(), false)
  url = tarball
  assert.equal(await replacementAvailable(), false)
  available = true
  assert.equal(await replacementAvailable(), true)
})

test('the Fleet entry is found in whichever single user file holds it', () => {
  const doc = (plugins, linked = false) => ({ data: { plugins }, linked })
  const old = doc(['x@1.0.0', { package: 'opencode-fleet-notify@latest' }])
  assert.equal(fleetFile([old, doc([])]), old)
  assert.equal(fleetFile([doc([]), old]), old)
  assert.equal(fleetFile([old, doc(['opencode-litellm-fleet@latest'])]), undefined)
  assert.equal(fleetFile([doc(['opencode-fleet-notify@latest'], true), doc([])]), undefined)
  assert.equal(fleetFile([doc(['opencode-fleet-notify-extra@latest'])]), undefined)
})

test('a file with both plugin lists stays manageable', () => {
  const provider = { litellm: { options: { baseURL: 'https://hub.test/api' } } }
  const fleet = 'opencode-litellm-fleet@latest'
  const ok = (config) => trusted({ provider, ...config }, 'https://hub.test')
  // What `opencode plugin add` leaves behind in an OpenCode 1 file.
  assert.equal(ok({ plugin: ['personal'], plugins: [fleet] }), true)
  assert.equal(ok({ plugin: [fleet], plugins: [{ package: 'personal' }] }), true)
  assert.equal(ok({ plugin: ['opencode-fleet-notify@latest'], plugins: [fleet] }), false)
  assert.equal(ok({ plugin: [[fleet, { management: false }]], plugins: [] }), false)
  assert.equal(ok({ plugin: 'personal', plugins: [fleet] }), false)
  // Two provider maps are fine unless both define the selected provider.
  assert.equal(ok({ plugins: [fleet], providers: { other: {} } }), true)
  assert.equal(ok({ plugins: [fleet], providers: provider }), false)
})

test('plugin actions edit the list that names the plugin', () => {
  const source = JSON.stringify({ plugin: ['old@1.0.0'], plugins: ['opencode-litellm-fleet@latest'] })
  const state = { owned: {} }
  let text = source
  const run = (name, intent, value, mode = 'managed') => {
    const result = plan(text, component('plugin', name, intent, value, mode), state)
    text = result.text
    return result.status
  }
  assert.equal(run('new', 'set', '1.0.0'), 'restart_required')
  assert.equal(run('old', 'set', '2.0.0', 'force'), 'restart_required')
  assert.deepEqual(parseConfig(text).plugin, ['old@2.0.0'])
  assert.equal(JSON.stringify(parseConfig(text).plugins), '["opencode-litellm-fleet@latest",{"package":"new@1.0.0"}]')
  assert.equal(run('old', 'disable', null), 'restart_required')
  assert.deepEqual(parseConfig(text).plugin, [])
  assert.equal(run('old', 'enable', null), 'restart_required')
  assert.deepEqual(parseConfig(text).plugin, ['old@2.0.0'])
  text = JSON.stringify({ plugin: ['twice@1.0.0'], plugins: ['twice@1.0.0'] })
  assert.equal(run('twice', 'set', '2.0.0', 'force'), 'conflict')
  text = JSON.stringify({ plugin: ['-blocked'], plugins: [] })
  assert.equal(run('blocked', 'set', '1.0.0'), 'conflict')
})
