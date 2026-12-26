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

const pause = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(check, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await pause(10)) {
    const value = await check()
    if (value) return value
  }
  assert.fail('timed out: ' + check)
}
