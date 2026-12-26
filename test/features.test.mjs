import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, mkdir, symlink, rm, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync, strToU8 } from 'fflate'
import { gatewayURL, selectProvider, modelMetadata, enrichModel, gatewayGet } from '../src/gateway.ts'
import { syncSkills, skillBundles, unpackZip, downloadSource } from '../src/skills.ts'
import { legacyFeatures, withLegacyFeatures } from '../src/legacy-features.ts'
import { MCP_NAME, remoteMcpConfig, sameMcpConfig } from '../src/mcp.ts'
import { startFeatures } from '../src/features.ts'

const gateway = { providerID: 'litellm', baseURL: 'https://gateway.test/prefix/v1', apiKey: 'fixture-key' }
const skill = (body = 'Original instructions') => ({ 'SKILL.md': strToU8(`---\nname: example\ndescription: Example fixture\n---\n${body}\n`), 'references/guide.md': strToU8('Support file') })
const entry = () => ({ name: 'bundle', version: '1', source: { source: 'archive', url: 'https://source.test/bundle.zip' } })
async function fixture(fn) {
  const base = await mkdtemp(join(tmpdir(), 'fleet-unit-')); const root = join(base, 'skills')
  const original = globalThis.fetch; const catalog = [entry()]; let reads = 0
  globalThis.fetch = async (url, options) => {
    assert.equal(url, 'https://gateway.test/prefix/claude-code/plugins')
    assert.equal(options.headers.Authorization, 'Bearer fixture-key')
    assert.equal(options.redirect, 'error')
    return Response.json({ plugins: catalog, count: catalog.length })
  }
  const options = { root, download: async () => { reads++; return skill() } }
  try { await fn({ root, catalog, options, reads: () => reads }) }
  finally { globalThis.fetch = original; await rm(base, { recursive: true, force: true }) }
}

test('Gateway URL retains deployment prefix and removes only trailing completion v1', () => {
  assert.equal(gatewayURL('https://host/prefix/v1/', '/model/info'), 'https://host/prefix/model/info')
  assert.equal(gatewayURL('https://host/prefix', 'claude-code/plugins'), 'https://host/prefix/claude-code/plugins')
  for (const bad of ['file:///tmp', 'https://user:pass@host', 'https://host/?key=secret']) assert.throws(() => gatewayURL(bad, 'model/info'))
})
test('Gateway selection is independent of notification URL and never guesses unrelated provider', () => {
  const candidates = [{ id: 'other', baseURL: 'https://other.test' }, { id: 'litellm', baseURL: 'https://gateway.test/api' }]
  assert.equal(selectProvider(candidates, {}).id, 'litellm')
  assert.equal(selectProvider([candidates[0]], {}), undefined)
  assert.equal(selectProvider(candidates, { provider: 'other' }).id, 'other')
})
test('Model mapping converts per-token prices, preserves missing fields and avoids ambiguous aliases', () => {
  const map = modelMetadata({ data: [{ model_name: 'model', model_info: { input_cost_per_token: 0.000002, output_cost_per_token: 0.000005, cache_read_input_token_cost: 0, max_input_tokens: 128000, max_output_tokens: null } }] })
  const model = { cost: { input: 1, output: 1, cache: { read: 1, write: 9 } }, limit: { context: 1, output: 2048 } }
  enrichModel(model, map.get('model'), false)
  assert.deepEqual(model.cost, { input: 2, output: 5, cache: { read: 0, write: 9 } })
  assert.equal(model.limit.context, 128000); assert.equal(model.limit.output, 2048)
  assert.equal(modelMetadata({ data: [{ model_name: 'x', model_info: {} }, { model_name: 'x', model_info: {} }] }).size, 0)
  const v2 = { cost: [], limit: { context: 100, output: 10 } }
  enrichModel(v2, { input: 2, output: 5 }, true)
  assert.deepEqual(v2.cost, []) // No fabricated missing cache prices.
  enrichModel(v2, { input: 2, output: 5, read: 0.2, write: 3 }, true)
  assert.equal(v2.cost[0].cache.write, 3)
})
test('Context tier pricing is not flattened; invalid numeric metadata is ignored', () => {
  const model = { cost: [{ input: 10, output: 20, cache: { read: 1, write: 2 }, tier: { type: 'context', size: 100 } }], limit: {} }
  enrichModel(model, { input: 1, context: 200 }, true)
  assert.equal(model.cost[0].input, 10); assert.equal(model.limit.context, 200)
  assert.deepEqual(modelMetadata({ data: [{ model_name: 'x', model_info: { input_cost_per_token: -1, max_input_tokens: 0, output_cost_per_token: '3' } }] }).get('x'), {})
})
test('Archive extraction rejects traversal and excessive inflated size; requires real skill frontmatter', () => {
  assert.throws(() => unpackZip(zipSync({ '../escape': strToU8('bad') })))
  assert.throws(() => unpackZip(zipSync({ 'huge': new Uint8Array(17 * 1024 * 1024) })))
  assert.throws(() => skillBundles({ 'SKILL.md': strToU8('No name') }))
  const wrapped = Object.fromEntries(Object.entries(skill()).map(([name, data]) => ['repo/skills/example/' + name, data]))
  assert.equal(skillBundles(unpackZip(zipSync(wrapped))).get('example')['references/guide.md'].length, 12)
})
test('Skill archive fetch never sends gateway credentials and verifies a declared digest', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    assert.equal(url, 'https://source.test/bundle.zip')
    assert.equal(options.headers, undefined); assert.equal(options.redirect, 'error')
    return new Response(zipSync(skill()))
  }
  try {
    assert.ok((await downloadSource(entry()))['SKILL.md'])
    await assert.rejects(downloadSource({ ...entry(), source: { ...entry().source, sha256: '0'.repeat(64) } }), /digest/)
    await assert.rejects(downloadSource({ ...entry(), source: { source: 'url', url: 'file:///tmp/repo' } }))
  } finally { globalThis.fetch = original }
})
test('Install, skip unchanged without download, then update changed version and supporting files', async () => fixture(async ({ root, catalog, options, reads }) => {
  assert.equal((await syncSkills(gateway, options)).installed, 1)
  assert.equal((await syncSkills(gateway, options)).unchanged, 1); assert.equal(reads(), 1)
  catalog[0].version = '2'; options.download = async () => skill('Updated instructions')
  assert.equal((await syncSkills(gateway, options)).updated, 1)
  assert.match(await readFile(join(root, 'example/SKILL.md'), 'utf8'), /Updated/)
  assert.equal(await readFile(join(root, 'example/references/guide.md'), 'utf8'), 'Support file')
}))
test('Preserve user-owned collisions and local edits, including additional local files', async () => fixture(async ({ root, catalog, options }) => {
  await mkdir(join(root, 'example'), { recursive: true }); await writeFile(join(root, 'example/SKILL.md'), 'Personal')
  assert.deepEqual((await syncSkills(gateway, options)).conflicts, ['example'])
  assert.equal(await readFile(join(root, 'example/SKILL.md'), 'utf8'), 'Personal')
  await rm(join(root, 'example'), { recursive: true }); await syncSkills(gateway, options)
  await writeFile(join(root, 'example/personal.md'), 'Keep me'); catalog[0].version = '2'
  assert.deepEqual((await syncSkills(gateway, options)).conflicts, ['example'])
  assert.equal(await readFile(join(root, 'example/personal.md'), 'utf8'), 'Keep me')
}))
test('Conflicting host skill names and local symlinks never get overwritten', async () => fixture(async ({ root, options }) => {
  assert.deepEqual((await syncSkills(gateway, { ...options, existingNames: new Set(['example']) })).conflicts, ['example'])
  const outside = await mkdtemp(join(tmpdir(), 'fleet-outside-'))
  try {
    await symlink(outside, join(root, 'example'))
    assert.deepEqual((await syncSkills(gateway, options)).conflicts, ['example'])
    assert.deepEqual(await readdir(outside), [])
  } finally { await rm(outside, { recursive: true, force: true }) }
}))
test('Network errors preserve installed skills; failed sources can retry', async () => fixture(async ({ root, options }) => {
  options.download = async () => { throw new Error('offline') }
  assert.deepEqual((await syncSkills(gateway, options)).failed, ['bundle'])
  options.download = async () => skill(); await syncSkills(gateway, options)
  for (const status of [403, 500]) {
    globalThis.fetch = async () => new Response('', { status })
    await assert.rejects(syncSkills(gateway, options), new RegExp(status))
  }
  assert.match(await readFile(join(root, 'example/SKILL.md'), 'utf8'), /Original/)
}))

// Withdrawal: `bundle` holds the skills one and two, `other` stays in the catalog.
const named = (...names) => Object.fromEntries(names.map(name => [`${name}/SKILL.md`, strToU8(`---\nname: ${name}\ndescription: Example fixture\n---\nBody\n`)]))
const withdrawal = fn => fixture(async f => {
  const bundles = { bundle: named('one', 'two'), other: named('kept') }
  f.catalog.push({ ...entry(), name: 'other' })
  f.options.download = async e => { f.downloads = (f.downloads ?? 0) + 1; return bundles[e.name] }
  const statePath = join(f.root, '.fleet-state.json'); const removed = join(f.root, '../.fleet-removed-skills')
  await mkdir(join(f.root, 'personal'), { recursive: true }); await writeFile(join(f.root, 'personal/SKILL.md'), 'Mine')
  await fn(Object.assign(f, {
    bundles, statePath, removed, sync: () => syncSkills(gateway, f.options),
    skills: async () => (await readdir(f.root)).filter(n => !n.startsWith('.')).sort(),
    aside: async () => (await readdir(removed).catch(() => [])).map(n => n.slice(0, -37)).sort(),
    state: async () => JSON.parse(await readFile(statePath, 'utf8')),
  }))
  assert.equal(await readFile(join(f.root, 'personal/SKILL.md'), 'utf8'), 'Mine')
})
test('A withdrawn entry moves its whole bundle aside, and publishing it again reinstalls it', async () => withdrawal(async f => {
  assert.equal((await f.sync()).installed, 3)
  const [bundle] = f.catalog.splice(0, 1)
  const result = await f.sync()
  assert.equal(result.withdrawn, 2); assert.deepEqual([result.failed, result.conflicts], [[], []])
  assert.deepEqual(await f.skills(), ['kept', 'personal']); assert.deepEqual(await f.aside(), ['one', 'two'])
  assert.deepEqual(Object.keys(await f.state()), ['kept'])
  assert.match(await readFile(join(f.removed, (await readdir(f.removed))[0], 'SKILL.md'), 'utf8'), /Body/)
  f.catalog.push(bundle)
  assert.equal((await f.sync()).installed, 2); assert.deepEqual(await f.skills(), ['kept', 'one', 'personal', 'two'])
}))
test('A catalog that cannot prove absence withdraws nothing', async () => withdrawal(async f => {
  await f.sync()
  const other = f.catalog[1]
  for (const body of [{ plugins: [], count: 0 }, { plugins: [other] }, { plugins: [other], count: 2 }, { plugins: [other, { name: 'broken' }], count: 2 }, { plugins: [other, null], count: 2 }]) {
    globalThis.fetch = async () => Response.json(body)
    assert.equal((await f.sync()).withdrawn, 0, JSON.stringify(body))
  }
  // Another gateway never offered these skills, so it cannot withdraw them.
  globalThis.fetch = async () => Response.json({ plugins: [other], count: 1 })
  assert.equal((await syncSkills({ ...gateway, baseURL: 'https://elsewhere.test/v1' }, f.options)).withdrawn, 0)
  assert.deepEqual(await f.skills(), ['kept', 'one', 'personal', 'two']); assert.deepEqual(await f.aside(), [])
}))
test('Skills installed by an older version are withdrawn only after being seen in the catalog, recorded once', async () => withdrawal(async f => {
  await f.sync()
  const old = await f.state(); for (const row of Object.values(old)) delete row.gateway
  const [bundle] = f.catalog.splice(0, 1); await writeFile(f.statePath, JSON.stringify(old))
  assert.equal((await f.sync()).withdrawn, 0); assert.deepEqual(await f.skills(), ['kept', 'one', 'personal', 'two'])
  assert.equal((await f.state()).one.gateway, undefined)
  f.catalog.push(bundle); await f.sync()
  assert.ok((await f.state()).one.gateway); const { ino } = await stat(f.statePath)
  await f.sync(); assert.equal((await stat(f.statePath)).ino, ino, 'state is not rewritten')
  f.catalog.pop(); assert.equal((await f.sync()).withdrawn, 2)
}))
test('An edited copy of a withdrawn skill stays and is reported', async () => withdrawal(async f => {
  await f.sync(); await writeFile(join(f.root, 'one/notes.md'), 'Keep me'); f.catalog.shift()
  const result = await f.sync()
  assert.equal(result.withdrawn, 1); assert.deepEqual(result.conflicts, ['one'])
  assert.deepEqual(await f.skills(), ['kept', 'one', 'personal'])
}))
test('A skill renamed inside its bundle replaces the old copy without repeated downloads', async () => withdrawal(async f => {
  await f.sync(); f.bundles.bundle = named('one', 'renamed'); f.catalog[0].version = '2'
  const result = await f.sync()
  assert.equal(result.withdrawn, 1); assert.deepEqual(await f.skills(), ['kept', 'one', 'personal', 'renamed'])
  const { downloads } = f; await f.sync(); assert.equal(f.downloads, downloads)
}))
test('An old leftover of a renamed skill is kept as the developer\'s own', async () => withdrawal(async f => {
  await f.sync()
  const old = await f.state(); delete old.two.gateway; await writeFile(f.statePath, JSON.stringify(old))
  f.bundles.bundle = named('one'); f.catalog[0].version = '2'
  assert.equal((await f.sync()).withdrawn, 0); assert.equal((await f.state()).two, undefined)
  const { downloads } = f; await f.sync(); assert.equal(f.downloads, downloads)
  f.catalog.shift(); await f.sync(); assert.deepEqual(await f.skills(), ['kept', 'personal', 'two'])
}))
test('A missing folder is reinstalled while offered and forgotten once withdrawn', async () => withdrawal(async f => {
  await f.sync(); await rm(join(f.root, 'one'), { recursive: true })
  const healed = await f.sync(); assert.equal(healed.installed, 1); assert.deepEqual(healed.failed, [])
  // The same state as a crash between moving the folder and saving.
  await rm(join(f.root, 'one'), { recursive: true }); f.catalog.shift()
  const result = await f.sync(); assert.deepEqual([result.withdrawn, result.failed], [1, []])
  assert.deepEqual(Object.keys(await f.state()), ['kept'])
}))
test('A failed move keeps the skill, does not stop other work, and is retried', async () => withdrawal(async f => {
  await f.sync(); f.catalog.shift(); f.catalog[0].version = '2'; f.bundles.other = named('kept', 'extra')
  await writeFile(f.removed, 'not a folder')
  const result = await f.sync()
  assert.deepEqual(result.failed, ['one', 'two']); assert.equal(result.installed, 1)
  assert.deepEqual(await f.skills(), ['extra', 'kept', 'one', 'personal', 'two'])
  await rm(f.removed); assert.equal((await f.sync()).withdrawn, 2)
}))
test('V1 enriches custom provider config in memory and preserves unrelated models', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async url => { assert.equal(url, 'https://gateway.test/prefix/model/info'); return Response.json({ data: [{ model_name: 'm', model_info: { input_cost_per_token: 0.000003 } }] }) }
  const hooks = await withLegacyFeatures(async () => ({}))({ directory: '/tmp' }, { skills: false })
  const config = { provider: { litellm: { options: { baseURL: gateway.baseURL, apiKey: gateway.apiKey }, models: { m: { limit: { context: 100 }, cost: { output: 7 } }, unrelated: { name: 'keep' } } } } }
  try {
    await hooks.config(config)
    assert.equal(config.provider.litellm.models.m.cost.input, 3)
    assert.equal(config.provider.litellm.models.m.cost.output, 7)
    assert.equal(config.provider.litellm.models.m.limit.context, 100)
    assert.deepEqual(config.provider.litellm.models.unrelated, { name: 'keep' })
  } finally { await hooks.dispose(); globalThis.fetch = original }
})

test('Concurrent sync is refused and a crashed-process lock is reclaimed', async () => fixture(async ({ root, options }) => {
  await mkdir(join(root, '.fleet-lock'), { recursive: true }); await writeFile(join(root, '.fleet-lock/pid'), String(process.pid))
  await assert.rejects(syncSkills(gateway, options), /locked/)
  await writeFile(join(root, '.fleet-lock/pid'), '2147483647')
  assert.equal((await syncSkills(gateway, options)).installed, 1)
}))

test('MCP config derives the aggregate route and exact gateway credential', () => {
  const config = remoteMcpConfig(gateway, true)
  assert.equal(config.url, 'https://gateway.test/prefix/mcp')
  assert.deepEqual(config.headers, { 'x-litellm-api-key': 'Bearer fixture-key' })
  assert.equal(config.oauth, false); assert.equal(config.disabled, false)
  assert.equal(remoteMcpConfig(gateway, false).enabled, true)
  assert.equal(sameMcpConfig(config, remoteMcpConfig(gateway, true)), true)
  assert.equal(sameMcpConfig(config, remoteMcpConfig({ ...gateway, apiKey: 'rotated' }, true)), false)
})

async function isolatedV1(options, run) {
  const data = await mkdtemp(join(tmpdir(), 'fleet-auth-')); const previous = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = data
  const hooks = await legacyFeatures({ directory: '/tmp' }, { skills: false, modelMetadata: false, ...options })
  try { await run(hooks) }
  finally {
    await hooks.dispose()
    if (previous === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previous
    await rm(data, { recursive: true, force: true })
  }
}

test('V1 registers and rotates only its managed MCP entry', async () => isolatedV1({}, async hooks => {
  const personal = { type: 'remote', url: 'https://personal.test/mcp', enabled: true }
  const config = { provider: { litellm: { options: { baseURL: gateway.baseURL, apiKey: gateway.apiKey } } }, mcp: { personal } }
  await hooks.config(config)
  assert.equal(config.mcp[MCP_NAME].url, 'https://gateway.test/prefix/mcp')
  assert.equal(config.mcp[MCP_NAME].headers['x-litellm-api-key'], 'Bearer fixture-key')
  assert.equal(config.mcp.personal, personal)
  config.provider.litellm.options.apiKey = 'rotated'
  await hooks.config(config)
  assert.equal(config.mcp[MCP_NAME].headers['x-litellm-api-key'], 'Bearer rotated')
  assert.equal(config.mcp.personal, personal)
}))

test('V1 preserves MCP collisions and supports complete opt-out', async () => {
  await isolatedV1({}, async hooks => {
    const personal = { type: 'remote', url: 'https://personal.test/mcp', enabled: false }
    const collision = { provider: { litellm: { options: { baseURL: gateway.baseURL, apiKey: gateway.apiKey } } }, mcp: { [MCP_NAME]: personal } }
    await hooks.config(collision)
    assert.equal(collision.mcp[MCP_NAME], personal)
  })
  await isolatedV1({ mcp: false }, async hooks => {
    const disabled = { provider: { litellm: { options: { baseURL: gateway.baseURL, apiKey: gateway.apiKey } } } }
    await hooks.config(disabled)
    assert.equal(disabled.mcp, undefined)
  })
})

function v2Fixture(options = {}, initial = []) {
  const settings = { baseURL: gateway.baseURL, apiKey: gateway.apiKey }
  const baseline = new Map(initial); const servers = new Map(initial); const transforms = []; const queue = []; const wake = new Set()
  let reloads = 0; let disposed = 0
  const replay = () => {
    servers.clear(); for (const [name, config] of baseline) servers.set(name, config)
    for (const transform of transforms) transform(editor)
  }
  const editor = { get: name => servers.get(name), set: (name, config) => servers.set(name, config) }
  const ctx = {
    options: { skills: false, modelMetadata: false, ...options }, location: { directory: '/tmp' },
    provider: { list: async () => ({ data: [{ id: 'litellm', settings }] }) },
    integration: { connection: {} },
    mcp: {
      transform: async callback => {
        transforms.push(callback); callback(editor)
        return { dispose: async () => { disposed++; const index = transforms.indexOf(callback); if (index >= 0) transforms.splice(index, 1) } }
      },
      reload: async () => { reloads++; replay() },
    },
    event: {
      subscribe: async function* ({ signal }) {
        while (!signal.aborted) {
          if (queue.length) { yield queue.shift(); continue }
          await new Promise(resolve => {
            const done = () => { wake.delete(done); signal.removeEventListener('abort', done); resolve() }
            wake.add(done); signal.addEventListener('abort', done, { once: true })
          })
        }
      },
    },
  }
  const emit = () => {
    queue.push({ type: 'session.created', data: { parentID: undefined, location: { directory: '/tmp' }, sessionID: 's' } })
    for (const done of [...wake]) done()
  }
  return { ctx, settings, servers, emit, reloads: () => reloads, disposed: () => disposed }
}
async function until(check, description) {
  for (let i = 0; i < 200; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)) }
  throw new Error(`Timed out: ${description}`)
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

test('V2 registers once; new sessions and time do not re-sync', async () => {
  const fixture = v2Fixture({}, [['personal', { type: 'remote', url: 'https://personal.test/mcp' }]])
  let lists = 0
  fixture.ctx.mcp.list = async () => { lists++; return { data: [{ name: MCP_NAME, status: { status: 'connected' } }] } }
  const stop = startFeatures(fixture.ctx)
  try {
    await until(() => fixture.servers.has(MCP_NAME), 'V2 MCP registration')
    assert.equal(fixture.servers.get(MCP_NAME).url, 'https://gateway.test/prefix/mcp')
    assert.equal(fixture.servers.get('personal').url, 'https://personal.test/mcp')
    await sleep(1300); assert.equal(lists, 1)
    fixture.emit(); await sleep(2300)
    assert.equal(lists, 1); assert.equal(fixture.reloads(), 0)
  } finally { await stop() }
  assert.equal(fixture.disposed(), 1)
})

test('V2 reconnects a failed startup connection until it succeeds once, then stops', async () => {
  const fixture = v2Fixture()
  const states = ['failed', 'connected']; let lists = 0
  fixture.ctx.mcp.list = async () => ({ data: [{ name: MCP_NAME, status: { status: states[Math.min(lists++, 1)] } }] })
  const stop = startFeatures(fixture.ctx)
  try {
    await sleep(2600)
    assert.equal(lists, 2); assert.equal(fixture.reloads(), 2)
    assert.equal(fixture.servers.get(MCP_NAME).disabled, false)
    await sleep(1500); assert.equal(lists, 2); assert.equal(fixture.reloads(), 2)
  } finally { await stop() }
})

test('V1 reconnects only a failed MCP connection, then stops; sessions do not re-sync', async () => {
  const states = ['failed', 'connected']; let checks = 0; let connects = 0
  const data = await mkdtemp(join(tmpdir(), 'fleet-v1-'))
  const previous = process.env.XDG_DATA_HOME; process.env.XDG_DATA_HOME = data
  const client = { mcp: {
    status: async () => ({ data: { [MCP_NAME]: { status: states[Math.min(checks++, 1)] } } }),
    connect: async () => { connects++; return {} }, disconnect: async () => ({}),
  } }
  const hooks = await legacyFeatures({ directory: '/tmp', client }, { skills: false, modelMetadata: false })
  try {
    await hooks.config({ provider: { litellm: { options: { baseURL: gateway.baseURL, apiKey: gateway.apiKey } } } })
    await sleep(2600); assert.equal(checks, 2); assert.equal(connects, 1)
    await hooks.event?.({ event: { type: 'session.created' } })
    await sleep(1500); assert.equal(checks, 2); assert.equal(connects, 1)
  } finally {
    await hooks.dispose()
    if (previous === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previous
    await rm(data, { recursive: true, force: true })
  }
})

test('V2 preserves developer MCP collisions and honors opt-out', async () => {
  const personal = { type: 'remote', url: 'https://personal.test/mcp' }
  const collision = v2Fixture({}, [[MCP_NAME, personal]])
  const stopCollision = startFeatures(collision.ctx)
  try {
    await until(() => collision.servers.size === 1, 'V2 collision check')
    assert.equal(collision.servers.get(MCP_NAME), personal)
  } finally { await stopCollision() }
  assert.equal(collision.servers.get(MCP_NAME), personal)
  const disabled = v2Fixture({ mcp: false })
  const stopDisabled = startFeatures(disabled.ctx)
  try { await new Promise(resolve => setTimeout(resolve, 50)); assert.equal(disabled.servers.size, 0) }
  finally { await stopDisabled() }
})

test('model metadata replaces cost and limits the host has frozen', () => {
  const cost = Object.freeze({ input: 1, output: 1, cache: Object.freeze({ read: 0.5, write: 0.5 }) })
  const model = { limit: Object.freeze({ context: 1, output: 1 }), cost: Object.freeze([cost]) }
  enrichModel(model, { input: 2, read: 0.2, context: 200, outputLimit: 20 }, true)
  assert.deepEqual(model.cost, [{ input: 2, output: 1, cache: { read: 0.2, write: 0.5 } }])
  assert.deepEqual(model.limit, { context: 200, input: 200, output: 20 })
})
