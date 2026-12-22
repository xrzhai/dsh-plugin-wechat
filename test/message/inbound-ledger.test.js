import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createInboundPendingStore, InboundPendingError } from '../../src/message/inbound-pending.js'

function fixture(t, ids = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-ledger-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const create = () => createInboundPendingStore({
    accountId: 'fixture',
    syncBufPath: path.join(root, 'accounts', 'fixture.sync.json'),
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
  return { store, create, begin, ledger, read: () => JSON.parse(fs.readFileSync(ledger, 'utf8')) }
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
