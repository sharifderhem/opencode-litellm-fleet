import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { locateCacheEntry, planRefresh, purgeStale, armPurge, resetArmed } from '../src/refresh.ts'
import { Health, PACKAGE_NAME, checkForUpdate, updateAdvice } from '../src/health.ts'

const PKG = PACKAGE_NAME
const pkgJson = (dir, version) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: PKG, version })) }

/** Builds both OpenCode cache layouts under <tmp>/opencode and returns the paths. */
function fakeCache({ spec = 'latest', version = '0.6.1', layouts = ['npm', 'packages'] } = {}) {
  const top = mkdtempSync(join(tmpdir(), 'fleet-cache-'))
  const root = join(top, 'opencode')
  const name = `${PKG}@${spec}`
  const out = { top, root, name }
  if (layouts.includes('npm')) { out.npmEntry = join(root, 'npm', name); out.npmPkg = join(out.npmEntry, '1792848013341', 'node_modules', PKG); pkgJson(out.npmPkg, version) }
  if (layouts.includes('packages')) { out.pkgEntry = join(root, 'packages', name); out.pkgPkg = join(out.pkgEntry, 'node_modules', PKG); pkgJson(out.pkgPkg, version) }
  mkdirSync(join(root, 'npm', 'opencode-plugin-litellm@latest'), { recursive: true }) // must never be touched
  return out
}
const registry = version => async () => Response.json({ version })
const tmpState = () => ({ home: mkdtempSync(join(tmpdir(), 'fleet-ref-home-')) })

test('locateCacheEntry finds the entry for both OpenCode cache layouts', () => {
  const c = fakeCache()
  try {
    assert.deepEqual(locateCacheEntry(c.npmPkg, PKG), { entry: c.npmEntry, spec: 'latest', cacheRoot: c.root })
    assert.deepEqual(locateCacheEntry(join(c.pkgPkg, 'dist'), PKG), { entry: c.pkgEntry, spec: 'latest', cacheRoot: c.root })
  } finally { rmSync(c.top, { recursive: true, force: true }) }
})

test('locateCacheEntry refuses anything that is not the OpenCode package cache', () => {
  const top = mkdtempSync(join(tmpdir(), 'fleet-notcache-'))
  try {
    assert.equal(locateCacheEntry(join(top, 'repo', PKG), PKG), undefined)                         // dev checkout
    assert.equal(locateCacheEntry(join(top, 'other', 'npm', `${PKG}@latest`, 'node_modules', PKG), PKG), undefined) // wrong cache root name
    assert.equal(locateCacheEntry(join(top, 'opencode', 'misc', `${PKG}@latest`, 'node_modules', PKG), PKG), undefined) // wrong kind dir
  } finally { rmSync(top, { recursive: true, force: true }) }
})

test('planRefresh: schedules both layouts for @latest, respects pins, local loads and up-to-date', () => {
  const c = fakeCache(), pinned = fakeCache({ spec: '0.6.1' })
  try {
    const plan = planRefresh(c.npmPkg, PKG, '0.6.1', '0.9.1')
    assert.equal(plan.state, 'scheduled'); assert.deepEqual(plan.targets.sort(), [c.npmEntry, c.pkgEntry].sort())
    assert.match(planRefresh(c.npmPkg, PKG, '0.9.1', '0.9.1').reason, /up to date/)
    assert.match(planRefresh(pinned.npmPkg, PKG, '0.6.1', '0.9.1').reason, /pins/)
    assert.match(planRefresh(join(c.top, 'repo'), PKG, '0.6.1', '0.9.1').reason, /not loaded from the OpenCode package cache/)
  } finally { rmSync(c.top, { recursive: true, force: true }); rmSync(pinned.top, { recursive: true, force: true }) }
})

test('purgeStale removes stale entries only, never other plugins, and keeps already-refreshed copies', () => {
  const c = fakeCache()
  try {
    // Another process already installed the latest into the packages entry: keep it.
    pkgJson(c.pkgPkg, '0.9.1')
    const removed = purgeStale([c.npmEntry, c.pkgEntry], PKG, '0.9.1')
    assert.deepEqual(removed, [c.npmEntry])
    assert.equal(existsSync(c.npmEntry), false); assert.equal(existsSync(c.pkgEntry), true)
    assert.equal(existsSync(join(c.root, 'npm', 'opencode-plugin-litellm@latest')), true)
    assert.deepEqual(purgeStale([c.npmEntry], PKG, '0.9.1'), []) // already gone: no throw
  } finally { rmSync(c.top, { recursive: true, force: true }) }
})

test('armPurge runs only at exit and only once per version', () => {
  resetArmed()
  const c = fakeCache(); const hooks = []
  try {
    const plan = planRefresh(c.npmPkg, PKG, '0.6.1', '0.9.1')
    armPurge(plan, PKG, '0.9.1', fn => hooks.push(fn), () => {}); armPurge(plan, PKG, '0.9.1', fn => hooks.push(fn), () => {})
    assert.equal(hooks.length, 1); assert.equal(existsSync(c.npmEntry), true) // nothing deleted while running
    hooks[0](); assert.equal(existsSync(c.npmEntry), false); assert.equal(existsSync(c.pkgEntry), false)
  } finally { resetArmed(); rmSync(c.top, { recursive: true, force: true }) }
})

test('Update check arms the refresh, rechecks on startup, and reports it in the doctor output', async () => {
  resetArmed()
  const c = fakeCache(); const { home } = tmpState(); const hooks = []; let clock = 1_000_000
  const h = new Health({ home, env: { XDG_STATE_HOME: join(home, 'state') }, now: () => clock, fetch: registry('0.9.1'), packageRoot: c.npmPkg, onExit: fn => hooks.push(fn) })
  try {
    const first = await checkForUpdate(h, {}, '0.6.1')
    assert.equal(first.newer, true); assert.equal(h.refresh.state, 'scheduled'); assert.equal(hooks.length, 1)
    assert.match(h.updateNotice, /restart OpenCode/); assert.doesNotMatch(h.updateNotice, /pin the exact version/)
    assert.match(h.report(), /cache refresh: scheduled for when OpenCode exits/)
    // Simulate a process killed before exit. Offline startup must retain the working copy.
    resetArmed(); const hooks2 = []
    const offline = new Health({ ...h.e, fetch: async () => { throw Error('offline') }, onExit: fn => hooks2.push(fn) })
    assert.match((await checkForUpdate(offline, {}, '0.6.1')).reason, /offline/)
    assert.equal(offline.latest, '0.9.1')
    assert.equal(hooks2.length, 0)
    assert.equal(existsSync(c.npmEntry), true)
    // The next online start rechecks and re-arms without waiting a day.
    const h2 = new Health({ home, env: { XDG_STATE_HOME: join(home, 'state') }, now: () => clock + 1000, fetch: registry('0.9.1'), packageRoot: c.npmPkg, onExit: fn => hooks2.push(fn) })
    assert.equal((await checkForUpdate(h2, {}, '0.6.1')).newer, true); assert.equal(hooks2.length, 1)
    hooks2[0](); assert.equal(existsSync(c.npmEntry), false); assert.equal(existsSync(c.pkgEntry), false)
    assert.match(readFileSync(join(home, 'state', 'opencode-fleet-notify', 'fleet-notify.log'), 'utf8'), /cache refresh: removed 2 stale cache entries/)
  } finally { resetArmed(); rmSync(c.top, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }) }
})

test('Update check does not refresh when opted out, pinned, or running from a checkout', async () => {
  for (const [label, opts, env, spec, root] of [
    ['option', { autoRefresh: false }, {}, 'latest'],
    ['env', {}, { FLEET_NOTIFY_AUTO_REFRESH: '0' }, 'latest'],
    ['pinned', {}, {}, '0.6.1'],
    ['checkout', {}, {}, 'latest', 'checkout'],
  ]) {
    resetArmed()
    const c = fakeCache({ spec }); const { home } = tmpState(); const hooks = []
    const h = new Health({ home, env: { XDG_STATE_HOME: join(home, 'state'), ...env }, fetch: registry('0.9.1'), packageRoot: root ? join(c.top, 'repo') : c.npmPkg, onExit: fn => hooks.push(fn) })
    try {
      assert.equal((await checkForUpdate(h, opts, '0.6.1')).newer, true, label)
      assert.equal(hooks.length, 0, label); assert.notEqual(h.refresh?.state, 'scheduled', label)
      assert.equal(existsSync(c.npmEntry), true, label)
      if (label !== 'option' && label !== 'env') assert.match(h.updateNotice, /pin the exact version/, label) // old advice still shown
    } finally { resetArmed(); rmSync(c.top, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }) }
  }
})

test('updateAdvice explains the automatic path only when it is scheduled', () => {
  assert.match(updateAdvice('0.9.1', '0.9.0', {}, { state: 'scheduled', targets: [] }), /no config change is needed/)
  assert.match(updateAdvice('0.9.1', '0.9.0', {}, { state: 'not-applicable', reason: 'x' }), /Automatic cache refresh is off: x/)
})
