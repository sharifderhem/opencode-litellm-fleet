import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../gui/init.js', import.meta.url), 'utf8')
const info = { id: 'i1', title: 'New model', body: 'Try it', requires_ack: false, seen: false }
const required = { id: 'r1', title: 'Maintenance', body: 'Tonight', requires_ack: true, seen: false }
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)) }

/** One window. Windows given the same `saved` share storage, as in the desktop. */
function open(items, { saved = { value: {} }, ackOk = true, fail = false, blocked = false } = {}) {
  const calls = [], opened = [], toasts = []
  const state = { blocked, now: 1_000_000_000 }
  let dialog, focus, tick, dispose, isOpen = false
  const services = {
    Server: { RpcAsync: async (id, method, input) => {
      calls.push([method, input])
      if (fail) return { ok: false, status: 400 }
      return { ok: true, status: 200, json: { output: method === 'list' ? items : method === 'acknowledge' ? { ok: ackOk } : null } }
    } },
    Dialog: { AnyOpen: () => isOpen || state.blocked, Open: (_, data) => { isOpen = true; opened.push(data.notice.id); state.data = data }, Close: () => { isOpen = false } },
    Toast: { Show: spec => toasts.push(spec.title) },
    Store: { Value: () => ({ Get: () => saved.value, Set: value => { saved.value = value } }) },
  }
  const node = kind => (...args) => ({ kind, args })
  const modules = {
    '@opencode/plugin': { defineWindow: run => run },
    '@opencode/ui': Object.fromEntries(['col', 'row', 'text', 'markdown', 'button'].map(kind => [kind, node(kind)])),
  }
  const module = {}
  new Function('require', 'module', 'task', 'setInterval', 'clearInterval', 'Date', 'console', source)(
    name => modules[name], module, { spawn: run => { void run() } },
    run => { tick = run; return 1 }, () => { tick = undefined }, { now: () => state.now }, { log() {} })
  module.exports({
    GetService: name => services[name], AddDialog: spec => { dialog = spec },
    FocusChanged: { Connect: run => { focus = run } }, Disposing: { Connect: run => { dispose = run } },
  })
  const nodes = value => !value || typeof value !== 'object' ? [] : [value, ...Object.values(value).flatMap(nodes)]
  const render = () => nodes(dialog.render({ Handler: run => run }, { data: state.data }))
  return {
    calls, opened, toasts, state, render, focus: value => focus(value), tick: () => tick(), dispose: () => { dispose(); return tick },
    press: text => render().find(n => n.kind === 'button' && n.args[0].text === text).args[0].onPress(),
    dismiss: () => { isOpen = false; dialog.onDismiss() },
    count: method => calls.filter(c => c[0] === method).length,
  }
}

test('Desktop opens an unseen notice by itself, once', async () => {
  const saved = { value: {} }
  const w = open([info], { saved })
  await settle()
  assert.deepEqual(w.opened, ['i1'])
  w.press('Got it'); await settle(); w.tick(); await settle()
  assert.deepEqual(w.opened, ['i1'])
  assert.deepEqual(w.calls.find(c => c[0] === 'seen')[1], { id: 'i1' })
  assert.equal(w.count('acknowledge'), 0)
  const restarted = open([info], { saved }); restarted.state.now += 60 * 60_000; await settle()
  restarted.tick(); await settle()
  assert.deepEqual(restarted.opened, [])
})
test('A notice left open when the app quits comes back later', async () => {
  const saved = { value: {} }
  open([info], { saved }); await settle()
  const restarted = open([info], { saved }); await settle()
  assert.deepEqual(restarted.opened, [])
  restarted.state.now += 60 * 60_000; restarted.tick(); await settle()
  assert.deepEqual(restarted.opened, ['i1'])
})
test('Desktop does not repeat a notice the terminal already showed', async () => {
  const w = open([{ ...info, seen: true }]); await settle()
  assert.deepEqual(w.opened, [])
})
test('Only the Acknowledge button acknowledges; Later and Esc remind after an hour', async () => {
  for (const close of [w => w.press('Later'), w => w.dismiss()]) {
    const w = open([{ ...required, seen: true }]); await settle()
    close(w); await settle(); w.tick(); await settle()
    assert.equal(w.count('acknowledge'), 0)
    assert.deepEqual(w.opened, ['r1'])
    w.state.now += 60 * 60_000; w.tick(); await settle()
    assert.deepEqual(w.opened, ['r1', 'r1'])
  }
  const w = open([required]); await settle()
  w.press('Acknowledge'); await settle()
  assert.equal(w.count('acknowledge'), 1)
  assert.deepEqual(w.toasts, ['Acknowledgment received'])
  w.state.now += 60 * 60_000; w.tick(); await settle()
  assert.deepEqual(w.opened, ['r1'])
})
test('An unconfirmed acknowledgment is reported as pending', async () => {
  const w = open([required], { ackOk: false }); await settle()
  w.press('Acknowledge'); await settle()
  assert.deepEqual(w.toasts, ['Acknowledgment pending; will retry'])
})
test('Notices follow one another, and a second window does not repeat them', async () => {
  const saved = { value: {} }
  const first = open([info, required], { saved }); await settle()
  const second = open([info], { saved }); await settle()
  assert.deepEqual(second.opened, [])
  first.press('Got it'); await settle()
  assert.deepEqual(first.opened, ['i1', 'r1'])
})
test('Nothing opens in the background or over another dialog', async () => {
  const w = open([info], { blocked: true }); await settle()
  w.focus(false); w.state.blocked = false; w.tick(); await settle()
  assert.deepEqual(w.opened, [])
  w.focus(true); await settle()
  assert.deepEqual(w.opened, ['i1'])
})
test('A server half that is not ready is retried', async () => {
  const w = open([info], { fail: true }); await settle(); w.tick(); await settle()
  assert.deepEqual(w.opened, []); assert.equal(w.count('list'), 2)
  assert.equal(w.dispose(), undefined)
})
test('Only web links are shown', async () => {
  for (const [link, count] of [['https://hub.test/a(b)', 1], ['javascript:alert(1)', 0], [undefined, 0]]) {
    const w = open([{ ...info, link }]); await settle()
    assert.equal(w.render().filter(n => n.kind === 'markdown').length, count)
  }
})
test('Long notices wrap and scroll instead of being cut off', async () => {
  const w = open([info]); await settle()
  const texts = w.render().filter(n => n.kind === 'text')
  assert.deepEqual(texts.map(n => n.args[0]), ['New model', 'Try it'])
  for (const n of texts) assert.equal(n.args[1].wrap, true)
  const body = w.render().find(n => n.kind === 'col' && n.args[0].key === 'body')
  assert.ok(body.args[0].scrollY && body.args[0].maxH > 0)
})
