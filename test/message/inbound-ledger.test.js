import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createInboundPendingStore, InboundPendingError } from '../../src/message/inbound-pending.js'
import { ILinkTransport } from '../../src/transport/ilink.js'

function fixture(t, ids = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-ledger-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const warnings = []
  const create = () => createInboundPendingStore({
    accountId: 'fixture',
    syncBufPath: path.join(root, 'accounts', 'fixture.sync.json'),
    warn: message => warnings.push(message),
  })
  const store = create()
  const ledger = path.join(store.dir, 'completed.json')
  fs.mkdirSync(store.dir, { recursive: true })
  fs.writeFileSync(ledger, JSON.stringify({ schemaVersion: 1, ids }, null, 2), { mode: 0o600 })
  assert.deepEqual(store.recover(), { queued: [], unresolved: 0 })
  const begin = id => {
    const record = store.stage({ id, text: 'fixture' })
    assert.equal(record.status, 'queued')
    assert.ok(store.claim(record.key).ok)
    return record.key
  }
  return { store, create, begin, ledger, warnings, read: () => JSON.parse(fs.readFileSync(ledger, 'utf8')) }
}

const history = () => Array.from({ length: 4096 }, (_, i) => String(i))

test('a full legacy ledger rolls forward in completion order and stays readable across restarts', t => {
  const ids = history()
  const { store, create, begin, ledger, read } = fixture(t, ids)
  const first = begin('one')
  const second = begin('two')
  assert.ok(store.complete(second))
  assert.ok(store.complete(first))
  const expected = [...ids.slice(2), 'two', 'one']
  assert.deepEqual(read(), { schemaVersion: 1, ids: expected })
  if (process.platform !== 'win32') assert.equal(fs.statSync(ledger).mode & 0o777, 0o600)
  for (const current of [store, create()]) {
    for (const id of expected) assert.equal(current.stage({ id }).status, 'completed')
  }
  assert.equal(store.stage({ id: '0' }).status, 'queued')
  assert.equal(create().stage({ id: '1' }).status, 'queued')
})

for (const operation of ['fsyncSync', 'renameSync']) {
  test('failed ' + operation + ' preserves the previous FIFO and started record for recovery', t => {
    const ids = history()
    const { store, create, begin, read } = fixture(t, ids)
    const key = begin('incoming')
    const failure = t.mock.method(fs, operation, () => { throw new Error('disk failure') })
    assert.throws(() => store.complete(key), InboundPendingError)
    failure.mock.restore()
    assert.deepEqual(read().ids, ids)
    assert.equal(fs.readdirSync(store.dir).length, 2)
    for (const current of [store, create()]) {
      assert.equal(current.stage({ id: '0' }).status, 'completed')
      assert.equal(current.stage({ id: 'incoming' }).status, 'started')
      assert.deepEqual(current.recover(), { queued: [], unresolved: 1 })
    }
    assert.ok(store.complete(key))
    assert.deepEqual(read().ids, [...ids.slice(1), 'incoming'])
  })
}

const windows = { skip: process.platform !== 'win32' }
const running = { canRetry: () => true }
const denied = () => Object.assign(new Error('sharing conflict'), { code: 'EPERM', syscall: 'rename' })

test('a transient Windows EPERM yields and syncs a fresh replacement without deleting the original', windows, async t => {
  const { store, begin, create, ledger, read } = fixture(t, ['previous'])
  const key = begin('incoming')
  const syncs = t.mock.method(fs, 'fsyncSync')
  const writes = t.mock.method(fs, 'writeFileSync')
  const unlink = t.mock.method(fs, 'unlinkSync')
  const rename = fs.renameSync
  const sources = []
  t.mock.method(fs, 'renameSync', (from, to) => {
    sources.push(from)
    assert.equal(to, ledger)
    assert.deepEqual(read().ids, ['previous'])
    assert.equal(syncs.mock.callCount(), sources.length)
    assert.equal(unlink.mock.callCount(), 0)
    if (sources.length === 1) throw denied()
    return rename(from, to)
  })
  const finished = store.complete(key, running)
  assert.equal(sources.length, 1)
  assert.equal(await finished, true)
  assert.equal(sources.length, 2)
  assert.notEqual(sources[0], sources[1])
  assert.equal(writes.mock.callCount(), 2)
  assert.equal(syncs.mock.callCount(), 2)
  assert.equal(unlink.mock.callCount(), 1)
  t.mock.restoreAll()
  assert.deepEqual(read().ids, ['previous', 'incoming'])
  assert.equal(create().stage({ id: 'incoming' }).status, 'completed')
})

for (const code of ['EPERM', 'EIO', 'EACCES']) {
  test('persistent ' + code + ' reports failure and retains the durable started record', async t => {
    const { store, begin, create, warnings, read } = fixture(t, ['previous'])
    const key = begin('incoming')
    const attempts = t.mock.method(fs, 'renameSync', () => {
      throw Object.assign(new Error('disk denied replacement'), { code, syscall: 'rename' })
    })
    await assert.rejects(async () => store.complete(key, running), InboundPendingError)
    const expected = code === 'EPERM' && process.platform === 'win32' ? 4 : 1
    assert.equal(attempts.mock.callCount(), expected)
    attempts.mock.restore()
    assert.equal(warnings.length, expected)
    assert.match(warnings[0], /disk denied replacement/)
    assert.deepEqual(read().ids, ['previous'])
    assert.equal(fs.readdirSync(store.dir).length, 2)
    for (const current of [store, create()]) {
      assert.equal(current.stage({ id: 'incoming' }).status, 'started')
      assert.deepEqual(current.recover(), { queued: [], unresolved: 1 })
    }
  })
}

test('a concurrent completion and a newer disk ledger survive the delayed commit', windows, async t => {
  const { store, begin, create, read } = fixture(t, ['previous'])
  const first = begin('first')
  const second = begin('second')
  const third = begin('third')
  const failure = t.mock.method(fs, 'renameSync', () => { throw denied() })
  const waiting = store.complete(first, running)
  failure.mock.restore()
  assert.equal(store.complete(second), true)
  assert.equal(create().complete(third), true)
  assert.equal(await waiting, true)
  assert.deepEqual(read().ids, ['previous', 'second', 'third', 'first'])
  assert.equal(store.stage({ id: 'third' }).status, 'completed')
})

test('a stopped owner must not commit after reload', windows, async t => {
  const { store, begin, create, read } = fixture(t, ['previous'])
  const first = begin('first')
  const second = begin('second')
  let active = true
  const failure = t.mock.method(fs, 'renameSync', () => { throw denied() })
  const waiting = store.complete(first, { canRetry: () => active })
  failure.mock.restore()
  active = false
  const next = create()
  assert.equal(next.complete(second), true)
  await assert.rejects(waiting, /EPERM/)
  assert.deepEqual(read().ids, ['previous', 'second'])
  assert.equal(create().stage({ id: 'first' }).status, 'started')
})

test('an overdue retry does not start another write even if timers fire late', windows, async t => {
  const { store, begin, create } = fixture(t, ['previous'])
  const key = begin('first')
  let elapsed = 0
  t.mock.method(performance, 'now', () => elapsed)
  const failure = t.mock.method(fs, 'renameSync', () => { throw denied() })
  const waiting = store.complete(key, running)
  elapsed = 251
  await assert.rejects(waiting, /EPERM/)
  assert.equal(failure.mock.callCount(), 1)
  t.mock.restoreAll()
  assert.equal(create().stage({ id: 'first' }).status, 'started')
})

test('a changed claim cannot be committed by a stale completion', windows, async t => {
  const { store, begin, create, read } = fixture(t, ['previous'])
  const key = begin('first')
  const failure = t.mock.method(fs, 'renameSync', () => { throw denied() })
  const waiting = store.complete(key, running)
  failure.mock.restore()
  assert.ok(store.markUncertain(key))
  await assert.rejects(waiting, /claim changed/)
  assert.deepEqual(read().ids, ['previous'])
  assert.equal(create().stage({ id: 'first' }).status, 'uncertain')
})

test('a corrupt ledger during backoff fails closed', windows, async t => {
  const { store, begin, ledger } = fixture(t, ['previous'])
  const key = begin('first')
  const failure = t.mock.method(fs, 'renameSync', () => { throw denied() })
  const waiting = store.complete(key, running)
  failure.mock.restore()
  fs.writeFileSync(ledger, '{')
  await assert.rejects(waiting, /not valid JSON/)
  assert.equal(fs.readFileSync(ledger, 'utf8'), '{')
  assert.equal(store.stage({ id: 'first' }).status, 'started')
})

test('EPERM at fsync is not a replacement conflict', t => {
  const { store, begin } = fixture(t, ['previous'])
  const key = begin('first')
  const failure = t.mock.method(fs, 'fsyncSync', () => { throw denied() })
  assert.throws(() => store.complete(key, running), InboundPendingError)
  assert.equal(failure.mock.callCount(), 1)
})

test('a read-only target is not eligible for Windows sharing recovery', windows, t => {
  const { store, begin, ledger } = fixture(t, ['previous'])
  const key = begin('first')
  fs.chmodSync(ledger, 0o400)
  try {
    const failure = t.mock.method(fs, 'renameSync', () => { throw denied() })
    assert.throws(() => store.complete(key, running), InboundPendingError)
    assert.equal(failure.mock.callCount(), 1)
  } finally {
    fs.chmodSync(ledger, 0o600)
  }
})

function syntheticTransport(t, store, errLog) {
  const transport = new ILinkTransport({
    accountId: 'fixture', baseUrl: 'https://invalid.test', token: 'fixture',
    pendingStore: store, errLog,
    notifyStart: async () => ({}), notifyStop: async () => ({}),
    getUpdates: ({ abortSignal }) => new Promise(resolve => {
      if (abortSignal.aborted) return resolve({ ret: 0 })
      abortSignal.addEventListener('abort', () => resolve({ ret: 0 }), { once: true })
    }),
  })
  t.after(() => transport.stop())
  store.stage({ id: 'first', conversationId: 'fixture', text: 'fixture' })
  return transport
}

for (const stop of [false, true]) {
  test('transport invokes the handler once across a Windows conflict, stop=' + stop, {
    ...windows, timeout: 5000,
  }, async t => {
    const { store, ledger, create } = fixture(t, ['previous'])
    const errors = []
    const transport = syntheticTransport(t, store, line => errors.push(line))
    const firstAttempt = Promise.withResolvers()
    const settled = Promise.withResolvers()
    const rename = fs.renameSync
    let attempts = 0
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === ledger && ++attempts === 1) {
        firstAttempt.resolve()
        throw denied()
      }
      return rename(from, to)
    })
    const complete = store.complete.bind(store)
    t.mock.method(store, 'complete', (...args) => {
      const result = complete(...args)
      Promise.resolve(result).then(settled.resolve, settled.resolve)
      return result
    })
    let handlers = 0
    await transport.start(async () => { handlers++ })
    await firstAttempt.promise
    if (!stop) assert.equal(await settled.promise, true)
    await transport.stop()
    assert.equal(handlers, 1)
    assert.equal(attempts, stop ? 1 : 2)
    assert.equal(errors.some(line => line.includes('EPERM')), stop)
    assert.equal(create().stage({ id: 'first' }).status, stop ? 'started' : 'completed')
  })
}

test('transport accepts only literal true from an injected completion', { timeout: 5000 }, async t => {
  const { store } = fixture(t)
  const failed = Promise.withResolvers()
  const transport = syntheticTransport(t, store, line => failed.resolve(line))
  t.mock.method(store, 'complete', () => Promise.resolve(1))
  await transport.start(async () => {})
  assert.match(await failed.promise, /completion marker could not be persisted/)
})

test('a denied started-marker rename stays queued and does not retry', t => {
  const { store, create } = fixture(t)
  const { key } = store.stage({ id: 'incoming' })
  const attempts = t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('access denied'), { code: 'EPERM' })
  })
  assert.throws(() => store.claim(key), InboundPendingError)
  assert.equal(attempts.mock.callCount(), 1)
  attempts.mock.restore()
  assert.equal(create().stage({ id: 'incoming' }).status, 'queued')
})

test('all three boundaries are fsynced before rename and completion survives failed cleanup', t => {
  const { store, create, begin } = fixture(t)
  const events = []
  for (const op of ['fsyncSync', 'renameSync', 'unlinkSync']) {
    const original = fs[op]
    t.mock.method(fs, op, (...args) => {
      events.push(op)
      if (op === 'unlinkSync') throw new Error('busy')
      return original(...args)
    })
  }
  assert.ok(store.complete(begin('done')))
  t.mock.restoreAll()
  assert.deepEqual(events, [...Array(3).fill(['fsyncSync', 'renameSync']).flat(), 'unlinkSync'])
  assert.equal(fs.readdirSync(store.dir).length, 2)
  const restarted = create()
  assert.deepEqual(restarted.recover(), { queued: [], unresolved: 0 })
  assert.equal(restarted.stage({ id: 'done' }).status, 'completed')
  assert.deepEqual(fs.readdirSync(store.dir), ['completed.json'])
})

test('a duplicated legacy id remains protected when only one occurrence ages out', t => {
  const ids = history()
  ids[1] = ids[0]
  const { store, begin, read } = fixture(t, ids)
  assert.ok(store.complete(begin('incoming')))
  assert.equal(store.stage({ id: '0' }).status, 'completed')
  assert.deepEqual(read().ids, [...ids.slice(1), 'incoming'])
})

test('retrying a completion after a failed unlink moves its one marker to the end', t => {
  const { store, begin, read } = fixture(t, ['previous'])
  const key = begin('retry')
  const failure = t.mock.method(fs, 'unlinkSync', () => { throw new Error('busy') })
  assert.ok(store.complete(key))
  failure.mock.restore()
  assert.ok(store.complete(begin('later')))
  assert.ok(store.complete(key))
  assert.deepEqual(read().ids, ['previous', 'later', 'retry'])
  assert.equal(store.stage({ id: 'retry' }).status, 'completed')
})

test('a missing private directory cannot silently reset the ledger or stage a message', t => {
  const { store } = fixture(t, ['previous'])
  fs.renameSync(store.dir, store.dir + '.saved')
  assert.throws(() => store.stage({ id: 'new' }), InboundPendingError)
  assert.equal(fs.existsSync(store.dir), false)
  assert.equal(store.stage({ id: 'previous' }).status, 'completed')
})
