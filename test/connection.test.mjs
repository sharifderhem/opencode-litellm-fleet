// Connection reliability: timeouts, credentials, startup retries and local state recovery.
import { testRoot } from './setup.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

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
