import { test } from 'node:test'
import './isolate-host-state.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { configureOutbound, sendChunked } from '../src/outbound.js'
import { BASE_RETRY_MS, createOutbox, outboxFile } from '../src/message/outbox.js'
import { SendMessageRejectedError } from '../vendor/openclaw-weixin/api/api.js'

const scope = { accountId: 'account', conversationId: 'private-chat' }
const config = { richContent: false, maxMessageLength: 5 }
const rejected = () => new SendMessageRejectedError(-2, 'prepare failed token=private-error raw reply')
function fixture(t, send = async () => {}) {
  const stateRoot = fs.mkdtempSync(path.join(process.env.DSH_WEIXIN_STATE_DIR, 'delivery-'))
  const file = outboxFile(stateRoot)
  const logs = [], calls = []
  const record = line => logs.push(line)
  const transport = {
    accountId: scope.accountId,
    async send(message) { calls.push(message.text); await send(message) },
  }
  let at = 1_000_000
  const restart = () => {
    const outbox = createOutbox({ stateRoot, transportFor: () => transport, now: () => at, warn: record, log: record })
    configureOutbound({ outbox, warn: record, log: record })
    return outbox
  }
  const sendText = (text, overrides = {}) => sendChunked(transport, config, { ...scope, text, ...overrides })
  t.after(() => {
    configureOutbound({ outbox: undefined, warn: () => {}, log: () => {} })
    fs.rmSync(stateRoot, { recursive: true, force: true })
  })
  return { stateRoot, file, calls, logs, transport, sendText, restart, box: restart(), advance: ms => { at += ms } }
}

test('API acceptance, suppression, ephemeral failure and uncertain receipt are distinct', async t => {
  const f = fixture(t, async ({ text }) => {
    if (text === 'drop') throw rejected()
    if (text === 'lost') throw Object.assign(new Error('private-error'), { deliveryUncertain: true })
  })
  assert.deepEqual(await f.sendText('hello!'), { status: 'accepted', acceptedChunks: 2 })
  for (const text of ['', '[SILENT]']) assert.equal((await f.sendText(text)).status, 'skipped')
  assert.equal((await f.sendText('drop', { durable: false })).status, 'failed')
  assert.equal((await f.sendText('lost', { durable: false })).status, 'uncertain')
  assert.deepEqual(f.box.pending(), [])
  const result = await f.sendText('lost')
  assert.equal(result.status, 'uncertain')
  assert.equal(result.queueId, f.box.pending()[0].id)
  const restarted = f.restart()
  assert.equal((await restarted.flush()).remaining, 1)
  assert.equal((await f.sendText('new')).status, 'accepted')
  assert.deepEqual(f.calls, ['hello', '!', 'drop', 'lost', 'lost', 'new'])
  assert.doesNotMatch(f.logs.join(' '), /delivered|private-|raw reply/)
})

test('simultaneous sends serialize across all chunks, leaving only the missing suffix before a newer reply', async t => {
  const gate = Promise.withResolvers()
  let fail = true
  const f = fixture(t, async ({ text }) => {
    if (text === 'alpha') await gate.promise
    if (text === 'bravo' && fail) { fail = false; throw new Error('offline') }
  })
  const first = f.sendText('alphabravotail')
  const next = f.sendText('new')
  await tick()
  assert.deepEqual(f.calls, ['alpha'])
  await f.sendText('other', { conversationId: 'different' })
  await sendChunked({ ...f.transport, accountId: 'another' }, config, { ...scope, text: 'other' })
  gate.resolve()
  const [old, fresh] = await Promise.all([first, next])
  assert.equal(old.status, 'queued')
  assert.equal(old.acceptedChunks, 1)
  assert.equal(fresh.status, 'queued')
  assert.equal(fresh.acceptedChunks, 0)
  assert.deepEqual(f.calls, ['alpha', 'other', 'other', 'bravo'])
  assert.deepEqual(f.box.pending().map(row => row.segments), [['bravo', 'tail'], ['new']])
  assert.equal((await f.restart().flush()).sent, 2)
  assert.deepEqual(f.calls.slice(4), ['bravo', 'tail', 'new'])
})

test('a timer send, simultaneous manual retry and new reply share ordering through backoff', async t => {
  const gate = Promise.withResolvers()
  let fail = true
  const f = fixture(t, async () => {
    if (fail) { await gate.promise; fail = false; throw new Error('offline') }
  })
  f.box.enqueue({ ...scope, text: 'old' })
  const timer = f.box.flush()
  await tick()
  const manual = f.box.flush({ ...scope, force: true })
  const next = f.sendText('new')
  gate.resolve()
  assert.equal((await timer).failed, 1)
  assert.equal((await manual).failed, 1)
  assert.equal((await next).status, 'queued')
  assert.equal((await f.sendText('last')).status, 'queued')
  await f.box.flush()
  assert.deepEqual(f.calls, ['old'])
  f.advance(BASE_RETRY_MS)
  await f.box.flush()
  assert.deepEqual(f.calls, ['old', 'old', 'new', 'last'])
})

test('prepare failed parks only the affected suffix, logs a safe reason and permits manual recovery after restart', async t => {
  let fail = true
  const f = fixture(t, async ({ text }) => { if (text === 'bravo' && fail) throw rejected() })
  const old = await f.sendText('alphabravotail', { contextToken: '' })
  assert.equal(old.status, 'queued')
  assert.equal(old.manualOnly, true)
  assert.equal(old.acceptedChunks, 1)
  const box = f.restart()
  const [item] = box.pending()
  assert.equal(item.manualOnly, true)
  assert.equal(item.contextToken, '')
  assert.equal(item.lastError, 'ret=-2 prepare failed')
  assert.equal((await f.sendText('new')).status, 'accepted')
  assert.equal((await box.flush({ ...scope, force: true })).failed, 1)
  f.advance(24 * 60 * 60_000)
  await box.flush()
  assert.deepEqual(f.calls, ['alpha', 'bravo', 'new', 'bravo'])
  assert.match(f.logs.join(' '), /ret=-2 prepare failed.*manual retry required/)
  assert.doesNotMatch(f.logs.join(' '), /private-|raw reply|delivered/)
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /private-error|raw reply/)
  fail = false
  assert.equal((await box.flush({ ...scope, force: true })).sent, 1)
  assert.deepEqual(f.calls.slice(4), ['bravo', 'tail'])
})

test('a parked message reserved by a manual retry is ahead of a simultaneous direct reply', async t => {
  const f = fixture(t)
  f.box.enqueue({ ...scope, text: 'old', deliveryUncertain: true })
  const manual = f.box.flush({ ...scope, force: true })
  const next = f.sendText('next')
  await Promise.all([manual, next])
  await f.box.flush()
  assert.deepEqual(f.calls, ['old', 'next'])
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file, 'utf8')).items, [])
})

test('legacy prepare failure and a newly rejected queued reminder cannot hold up another reply', async t => {
  const f = fixture(t, async ({ text }) => { if (text === 'stale') throw rejected() })
  const row = { ...scope, id: 'old', text: 'legacy', lastError: 'sendMessage ret=-2 errmsg=prepare failed private-error' }
  fs.writeFileSync(f.file, JSON.stringify({ items: [row] }))
  f.box.enqueue({ ...scope, text: 'stale' })
  f.box.enqueue({ ...scope, text: 'reply' })
  assert.equal((await f.box.flush()).sent, 1)
  await f.restart().flush()
  assert.deepEqual(f.calls, ['stale', 'reply'])
  assert.equal((await f.sendText('next')).status, 'accepted')
  assert.ok(f.box.pending().every(item => item.manualOnly && item.lastError === 'ret=-2 prepare failed'))
})

test('no false queue success when saving the suffix fails, next send can enter the same chat', async t => {
  const f = fixture(t, async ({ text }) => { if (text === 'bravo') throw rejected() })
  t.mock.method(fs, 'renameSync', () => { throw new Error('private-error') })
  await assert.rejects(f.sendText('alphabravo'), error => {
    assert.deepEqual(error.outcome, { status: 'failed', acceptedChunks: 1 })
    return true
  })
  assert.deepEqual(f.box.pending(), [])
  assert.equal((await f.sendText('new')).status, 'accepted')
  assert.doesNotMatch(f.logs.join(' '), /private-error|queued for retry|delivered/)
})

for (const segments of [['one'], ['one', 'two']]) {
  test(`restart after an accepted segment and failed progress write parks ${segments.length} remaining segment(s)`, async t => {
    const f = fixture(t)
    f.box.enqueue({ ...scope, segments })
    f.box.enqueue({ ...scope, text: 'new' })
    const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('simulated full disk') })
    await assert.rejects(f.box.flush(), /could not persist/)
    rename.mock.restore()
    assert.deepEqual(f.calls, ['one'])
    const box = f.restart()
    await box.flush()
    assert.deepEqual(f.calls, ['one', 'new'])
    assert.equal(box.pending()[0].deliveryUncertain, true)
    assert.match(f.logs.join(' '), /interrupted.*manual retry/)
    assert.equal((await box.flush({ ...scope, force: true })).sent, 1)
    assert.deepEqual(f.calls, ['one', 'new', ...segments])
    assert.deepEqual(fs.readdirSync(f.stateRoot), ['outbox.json'])
  })
}

for (const [label, raw] of [
  ['truncated JSON', Buffer.from('{"items":[{"text":"private-error')],
  ['bad UTF-8', Buffer.from([0xff, 0xfe, 0x00])],
  ['bad envelope', Buffer.from('{"items":"private-error"}')],
]) {
  test(label + ' is preserved byte for byte before new messages can be persisted', async t => {
    const f = fixture(t)
    fs.writeFileSync(f.file, raw)
    f.box.enqueue({ ...scope, text: 'new' })
    const backups = fs.readdirSync(f.stateRoot).filter(name => name.startsWith('outbox.json.corrupt-'))
    assert.equal(backups.length, 1)
    assert.deepEqual(fs.readFileSync(path.join(f.stateRoot, backups[0])), raw)
    assert.ok(f.logs.some(line => line.includes(backups[0])))
    assert.doesNotMatch(f.logs.join(' '), /private-error/)
    await f.restart().flush()
    assert.deepEqual(f.calls, ['new'])
  })
}

test('bad and duplicate rows are backed up without replaying ambiguous segments or losing good rows', async t => {
  const f = fixture(t)
  const good = { ...scope, id: 'good', segments: ['confirmed', 'tail'], nextSegment: 1 }
  const duplicate = { ...good, id: 'duplicate', segments: ['duplicate'], nextSegment: 0 }
  const raw = JSON.stringify({ schemaVersion: 3, items: [
    good, duplicate, duplicate, { ...good, id: 'bad', nextSegment: -1 }, { ...good, id: 'done', nextSegment: 2 },
    { ...good, id: 'broken', segments: [null], text: 'do not replay' },
  ] })
  fs.writeFileSync(f.file, raw)
  await f.box.flush()
  assert.deepEqual(f.calls, ['tail'])
  const backup = fs.readdirSync(f.stateRoot).find(name => name.startsWith('outbox.json.corrupt-'))
  assert.equal(fs.readFileSync(path.join(f.stateRoot, backup), 'utf8'), raw)
  assert.deepEqual(f.restart().pending(), [])
})

test('preservation and read failures or future schema prevent overwrite and false success', async t => {
  const f = fixture(t)
  const enqueue = () => f.box.enqueue({ ...scope, text: 'new' })
  fs.writeFileSync(f.file, '{"schemaVersion":999,"items":[]}')
  assert.throws(enqueue, /unsupported/)
  assert.match(fs.readFileSync(f.file, 'utf8'), /999/)
  fs.writeFileSync(f.file, '{bad')
  t.mock.method(fs, 'writeFileSync', () => { throw new Error('private-error') })
  assert.throws(enqueue, /preserve/)
  await assert.rejects(f.box.flush(), /preserve/)
  assert.equal(fs.readFileSync(f.file, 'utf8'), '{bad')
  const read = t.mock.method(fs, 'readFileSync', () => { throw Object.assign(new Error('private-error'), { code: 'EACCES' }) })
  assert.throws(enqueue, /read outbox/)
  read.mock.restore()
  assert.equal(fs.readFileSync(f.file, 'utf8'), '{bad')
  assert.doesNotMatch(f.logs.join(' '), /private-error/)
})
