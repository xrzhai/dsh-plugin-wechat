import './isolate-host-state.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { ILinkTransport } from '../src/transport/ilink.js'
import { loadGetUpdatesBuf } from '../vendor/openclaw-weixin/storage/sync-buf.js'

const raw = (id, peer = 'peer') => ({
  message_id: id, from_user_id: peer, message_type: 1, message_state: 0,
  item_list: [{ type: 1, text_item: { text: id } }],
})
const never = () => new Promise(() => {})

function fixture(t, options) {
  const transport = new ILinkTransport({
    accountId: crypto.randomUUID(),
    baseUrl: 'https://synthetic.invalid',
    notifyStart: async () => {},
    notifyStop: async () => {},
    getUpdates: never,
    ...options,
  })
  t.after(() => transport.stop())
  return transport
}

test('failed cursor rename preserves the old cursor, committed ledger and FIFO on redelivery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const cursors = []
  const received = []
  const transport = fixture(t, {
    getUpdates: async params => {
      cursors.push(params.get_updates_buf)
      if (cursors.length > 2) return never()
      return { ret: 0, get_updates_buf: 'new', msgs: [raw('one'), raw('two')] }
    },
  })
  const file = transport.syncBufPath
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '{"get_updates_buf":"old"}')
  const rename = fs.renameSync
  const sync = t.mock.method(fs, 'fsyncSync')
  const observations = []
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) {
      observations.push({
        previous: loadGetUpdatesBuf(file),
        temporary: JSON.parse(fs.readFileSync(from, 'utf8')),
        sameDirectory: path.dirname(from) === path.dirname(file),
        stage: transport.pendingStore.recover().queued.map(r => r.message.id),
        fsyncs: sync.mock.callCount(),
      })
      if (observations.length === 1) throw new Error('simulated interruption before rename')
    }
    return rename(from, to)
  })
  await transport.start(async message => received.push([message.id, loadGetUpdatesBuf(file)]))
  await tick()
  assert.deepEqual(observations, [{
    previous: 'old', temporary: { get_updates_buf: 'new' }, sameDirectory: true, stage: ['one', 'two'], fsyncs: 3,
  }])
  assert.deepEqual(received, [])
  assert.equal(loadGetUpdatesBuf(file), 'old')
  assert.equal(fs.readdirSync(path.dirname(file)).some(name => name.endsWith('.tmp')), false)
  t.mock.timers.tick(2000)
  await tick()
  assert.deepEqual(cursors, ['old', 'old', 'new'])
  assert.deepEqual(received, [['one', 'new'], ['two', 'new']])
  assert.equal(observations.length, 2)
  assert.deepEqual(transport.pendingStore.recover(), { queued: [], unresolved: 0 })
})

test('a corrupt stage result blocks advancement even when the other record is queued', async t => {
  const transport = fixture(t, {
    pendingStore: {
      recover: () => ({ queued: [], unresolved: 0 }),
      stage: message => ({ status: message.id === 'bad' ? 'corrupt' : 'queued', key: message.id, message }),
    },
    getUpdates: async () => ({ get_updates_buf: 'forbidden', msgs: [raw('ok'), raw('bad')] }),
  })
  const seen = []
  await transport.start(async message => seen.push(message.id))
  await tick()
  assert.equal(fs.existsSync(transport.syncBufPath), false)
  assert.deepEqual(seen, [])
})

test('stop interrupts a hung startup and poll, clears timers and permits exactly one loop on restart', async t => {
  const timers = t.mock.method(globalThis, 'setTimeout')
  const cleared = t.mock.method(globalThis, 'clearTimeout')
  let starts = 0
  let polls = 0
  let stops = 0
  const transport = fixture(t, {
    notifyStart: async () => { if (++starts === 1) await never() },
    notifyStop: async () => { stops++ },
    getUpdates: () => { polls++; return never() },
  })
  const pending = transport.start(async () => {})
  await transport.stop()
  await pending
  assert.equal(polls, 0)
  for (let i = 0; i < 20; i++) {
    await transport.start(async () => {})
    await transport.stop()
  }
  assert.equal(polls, 20)
  assert.equal(stops, 21)
  const handles = new Set(cleared.mock.calls.map(c => c.arguments[0]))
  assert.equal(timers.mock.calls.every(c => handles.has(c.result)), true)
})

test('three network faults back off for 30s, recover and deliver, and stop cancels retry immediately', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let polls = 0
  const transport = fixture(t, {
    getUpdates: async () => {
      if (++polls === 4) return { get_updates_buf: 'after-recovery', msgs: [raw('recovered')] }
      throw new TypeError('simulated offline')
    },
  })
  const received = []
  await transport.start(async message => received.push(message.id))
  await tick()
  for (const delay of [2000, 2000, 29999]) {
    t.mock.timers.tick(delay)
    await tick()
  }
  assert.equal(polls, 3)
  t.mock.timers.tick(1)
  await tick()
  assert.deepEqual(received, ['recovered'])
  assert.equal(polls, 5)
  await transport.stop()
  t.mock.timers.tick(100_000)
  await tick()
  assert.equal(polls, 5)
})

test('a later stop supersedes a restart waiting for the previous stop handshake', async t => {
  const stopping = Promise.withResolvers()
  let polls = 0
  const transport = fixture(t, {
    getUpdates: () => { polls++; return never() },
    notifyStop: () => stopping.promise,
  })
  await transport.start(async () => {})
  const first = transport.stop()
  const restart = transport.start(async () => {})
  const last = transport.stop()
  stopping.resolve()
  await Promise.all([first, restart, last])
  assert.equal(polls, 1)
  assert.equal(transport.running, false)
})

test('a stop requested inside a recovering handler waits for it and fences its completion on restart', { timeout: 5000 }, async t => {
  const release = Promise.withResolvers()
  const calls = []
  const transport = fixture(t, {})
  const store = transport.pendingStore
  store.stage({ id: 'old', conversationId: 'peer' })
  store.stage({ id: 'next', conversationId: 'peer' })
  const complete = store.complete.bind(store)
  let oldCanRetry
  t.mock.method(store, 'complete', (key, options) => {
    if (!oldCanRetry) oldCanRetry = options.canRetry
    return complete(key, options)
  })
  let restart
  const first = transport.start(async message => {
    calls.push(message.id)
    // Synchronous stop while dispatch is still registering this handler.
    const stop = transport.stop()
    restart = Promise.all([stop, transport.start(async next => { calls.push(next.id) })])
    await release.promise
  })
  try {
    await tick()
    assert.equal(transport.running, false)
    assert.deepEqual(calls, ['old'])
  } finally {
    release.resolve()
  }
  await Promise.all([first, restart])
  await tick()
  assert.equal(transport.running, true)
  assert.equal(oldCanRetry(), false)
  assert.deepEqual(calls, ['old', 'next'])
  assert.deepEqual(JSON.parse(fs.readFileSync(store.ledgerPath, 'utf8')).ids, ['old', 'next'])
})

for (const persistent of [false, true]) {
  test('Windows completion contention across chats and redelivery, persistent=' + persistent,
    { skip: process.platform !== 'win32', timeout: 5000 }, async t => {
      const errors = [], calls = []
      const transport = fixture(t, { errLog: line => errors.push(line) })
      const store = transport.pendingStore
      const seed = store.stage({ id: 'history', conversationId: 'chat' })
      assert.ok(store.claim(seed.key).ok)
      assert.equal(store.complete(seed.key), true)
      const batch = [raw('held'), raw('other', 'another'), raw('tail')]
      for (const item of batch) store.stage({ id: item.message_id, conversationId: item.from_user_id })
      const rename = fs.renameSync
      const attempts = []
      t.mock.method(fs, 'renameSync', (from, to) => {
        if (to === store.ledgerPath) {
          const { ids } = JSON.parse(fs.readFileSync(from, 'utf8'))
          if (ids.at(-1) === 'held') {
            attempts.push(ids)
            if (persistent || attempts.length === 1) {
              throw Object.assign(new Error('synthetic sharing conflict'), { code: 'EPERM', syscall: 'rename' })
            }
          }
        }
        return rename(from, to)
      })
      const tail = Promise.withResolvers()
      const handler = async message => {
        calls.push(message.id)
        if (message.id === 'tail') tail.resolve()
      }
      await transport.start(handler)
      await tail.promise
      await transport.stop()
      assert.equal(attempts.length, persistent ? 4 : 2)
      assert.deepEqual(attempts[0], ['history', 'held'])
      for (const ids of attempts.slice(1)) assert.deepEqual(ids, ['history', 'other', 'held'])
      assert.equal(errors.some(line => line.includes('EPERM')), persistent)
      let polls = 0
      const reloaded = fixture(t, {
        accountId: transport.accountId,
        getUpdates: async () => ++polls === 1 ? { msgs: batch, get_updates_buf: 'replayed' } : never(),
      })
      await reloaded.start(handler)
      await tick()
      await reloaded.stop()
      assert.equal(loadGetUpdatesBuf(reloaded.syncBufPath), 'replayed')
      assert.deepEqual(calls, ['held', 'other', 'tail'])
      assert.equal(reloaded.pendingStore.stage({ id: 'held' }).status, persistent ? 'started' : 'completed')
      assert.deepEqual(reloaded.pendingStore.recover(), { queued: [], unresolved: persistent ? 1 : 0 })
      assert.deepEqual(JSON.parse(fs.readFileSync(store.ledgerPath, 'utf8')).ids,
        persistent ? ['history', 'other', 'tail'] : ['history', 'other', 'held', 'tail'])
    })
}

test('overflow beyond a page resumes from disk in order, with redelivery, transient read failure and bypass', { timeout: 30_000 }, async t => {
  const ids = Array.from({ length: 137 }, (_, i) => String(i))
  const held = Promise.withResolvers()
  const spill = Promise.withResolvers()
  const finished = Promise.withResolvers()
  let polls = 0
  const events = []
  const warnings = []
  const transport = fixture(t, {
    maxQueuePerConversation: 1,
    bypassQueue: message => message.text === '/cancel',
    errLog: line => warnings.push(line),
    getUpdates: async () => {
      if (++polls === 1) return { get_updates_buf: 'a', msgs: ids.slice(0, 100).map(id => raw(id)) }
      if (polls === 2) return {
        get_updates_buf: 'b',
        msgs: [raw('40'), raw('92'), ...ids.slice(100).map(id => raw(id)), raw('/cancel'), raw('other', 'second')],
      }
      return never()
    },
  })
  let scans = 0
  const recover = transport.pendingStore.recover.bind(transport.pendingStore)
  t.mock.method(transport.pendingStore, 'recover', () => {
    if (++scans === 2) {
      spill.resolve()
      throw new Error('synthetic transient read failure')
    }
    return recover()
  })
  // A Windows replacement can finish on a later timer. Observe actual
  // completions, including /cancel and the second chat, before reading disk.
  const complete = transport.pendingStore.complete.bind(transport.pendingStore)
  let completed = 0
  t.mock.method(transport.pendingStore, 'complete', async (...args) => {
    try {
      const result = await complete(...args)
      if (++completed === ids.length + 2) finished.resolve()
      return result
    } catch (error) {
      finished.reject(error)
      throw error
    }
  })
  await transport.start(async message => {
    events.push(message.id)
    if (message.id === '0') await held.promise
  })
  await tick()
  const before = [...events]
  const pending = recover().queued.length
  held.resolve()
  await Promise.race([spill.promise, finished.promise])
  assert.deepEqual(before, ['0', '/cancel', 'other'])
  assert.equal(pending, 136)
  assert.equal(warnings.filter(line => line.includes('remains durably queued for')).length, 64)
  assert.equal(scans, 2)
  await finished.promise
  assert.equal(scans, 4)
  assert.deepEqual(events, ['0', '/cancel', 'other', ...ids.slice(1)])
  assert.equal(loadGetUpdatesBuf(transport.syncBufPath), 'b')
  assert.deepEqual(recover(), { queued: [], unresolved: 0 })
})
