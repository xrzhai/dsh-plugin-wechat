import '../isolate-host-state.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { getEventListeners } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import { AgentBridge } from '../../src/agent-bridge.js'
import { createOutbox, outboxFile } from '../../src/message/outbox.js'
import { OutboundPacer } from '../../src/message/rate-limit.js'
import { configureOutbound, sendChunked } from '../../src/outbound.js'
import { readLines, scopedLineKey, writeLines } from '../../src/sessions.js'
import { stateDir } from '../../src/state.js'
import { ILinkTransport } from '../../src/transport/ilink.js'
import { loadGetUpdatesBuf } from '../../vendor/openclaw-weixin/storage/sync-buf.js'

const accountId = 'integrated-bot', chat = 'peer-a'
const route = { accountId, conversationId: chat }
const never = () => new Promise(() => {})
const ok = () => Response.json({ ret: 0 })

// Keep the real vendor request, pacer, delivery lock, files and bridge cursor.
function fixture(t, respond, options = {}) {
  const root = fs.mkdtempSync(path.join(stateDir(), 'integration-'))
  const logs = [], posts = []
  let clock = 0
  const transport = new ILinkTransport({
    accountId, baseUrl: 'https://synthetic.invalid', getUpdates: never,
    notifyStart: async () => {}, notifyStop: async () => {},
    pacer: new OutboundPacer({ minIntervalMs: 100, now: () => clock, sleep: async ms => { clock += ms } }),
    ...options,
  })
  const queue = createOutbox({ stateRoot: root, transportFor: id => id === accountId ? transport : undefined })
  const log = line => logs.push(line)
  configureOutbound({ outbox: queue, log, warn: log })
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    assert.match(String(url), /^https:\/\/synthetic\.invalid\/ilink\/bot\/sendmessage/)
    const { msg } = JSON.parse(body)
    const text = msg.item_list[0].text_item.text
    posts.push([msg.to_user_id, text, clock])
    return respond(text)
  })
  const send = message => sendChunked(transport, { maxMessageLength: 1500 }, message)
  t.after(async () => {
    queue.stop()
    await transport.stop()
    configureOutbound({ outbox: undefined, log() {}, warn() {} })
  })
  return { root, queue, transport, send, posts, logs }
}

test('two chats share one wire FIFO while timer and scoped retries own the same row exactly once', async t => {
  const hold = Promise.withResolvers()
  const f = fixture(t, text => text === 'old' ? hold.promise : ok())
  f.queue.enqueue({ ...route, segments: ['old', 'tail'] })
  const timer = f.queue.flush()
  const manual = f.queue.flush({ ...route, force: true })
  await tick()
  const next = f.send({ ...route, text: 'new' })
  const other = f.send({ conversationId: 'peer-b', text: 'other' })
  await tick()
  assert.deepEqual(f.posts, [[chat, 'old', 0]])
  assert.equal(f.transport.pacer.pending, 2)
  hold.resolve(ok())
  const results = await Promise.all([timer, manual, next, other])
  assert.deepEqual(results.slice(0, 2), Array(2).fill({ sent: 1, failed: 0, remaining: 0 }))
  // The chat lock covers the entire retry, so 'new' can send immediately
  // when it enters the lock and sees the old row has been removed.
  assert.equal(results[2].status, 'accepted')
  assert.equal(results[3].status, 'accepted')
  assert.deepEqual(f.posts, [[chat, 'old', 0], ['peer-b', 'other', 100], [chat, 'tail', 200], [chat, 'new', 300]])
  assert.deepEqual(f.queue.pending(), [])
})

function topic(t, f) {
  const key = scopedLineKey(accountId, chat)
  const events = [], outcomes = []
  const session = {
    id: 'topic', get seq() { return events.length },
    snapshotEvents: (from, to) => events.slice(from, to),
  }
  const agents = { get: () => ({ session, status: 'idle' }) }
  const ctx = { get: name => name === 'agents' ? agents : undefined }
  const time = Date.now() - 2 * 86400_000
  const append = (text, kind, prompt) => {
    const turn = events.length
    const push = (type, data) => events.push({ seq: events.length, time, type, data, surfaceOp: 'append' })
    push('turn/start', { turn })
    push('user/message', { id: String(turn), source: { kind }, content: [{ type: 'text', text: prompt }] })
    push('assistant/message', { message: { content: [{ type: 'text', text }] } })
    push('turn/end', { turn, reason: { kind: 'completed' } })
    return events.length - 1
  }
  const expired = append('expired', 'schedule', '[SCHEDULE REMINDER BATCH]\nRecurring batch\nreminders_json: ' +
    JSON.stringify([{ schedule_id: 'task', reminder_prompt: 'ping', occurrence_at: new Date(time).toISOString() }]))
  const oneShot = append('one-shot', 'schedule', '[SCHEDULE REMINDER]\nschedule_id_json: "task"')
  const end = append('subtask', 'subagent-settled', 'complete')
  assert.equal(writeLines({ [key]: { active: session.id, lines: [{ sessionId: session.id, lastDeliveredSeq: -1 }] } }), true)
  const open = async () => {
    const bridge = new AgentBridge({
      ctx, spontaneousPollMs: 60_000,
      onSpontaneousReply: async reply => outcomes.push(await f.send({ ...reply, source: 'spontaneous reply' })),
    })
    t.after(() => bridge.dispose())
    await bridge.restoreAccount(accountId)
    return bridge
  }
  return { open, expired, oneShot, end, outcomes, cursor: () => readLines()[key].lines[0].lastDeliveredSeq }
}

test('failed outbox replacement leaves the turn pending, durable rejection transfers ownership across reload', async t => {
  const f = fixture(t, text => text === 'one-shot' ? Response.json({ ret: -2, errmsg: 'prepare failed' }) : ok())
  const s = topic(t, f)
  const bridge = await s.open()
  const rename = fs.renameSync
  const failure = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === outboxFile(f.root)) throw new Error('synthetic storage failure')
    return rename(from, to)
  })
  await bridge.testPollSpontaneous()
  assert.equal(s.cursor(), s.expired)
  assert.deepEqual(f.queue.pending(), [])
  assert.deepEqual(s.outcomes, [])
  assert.match(f.logs.join('\n'), /failed, not queued/)
  failure.mock.restore()
  await Promise.all([bridge.testPollSpontaneous(), bridge.testPollSpontaneous()])
  await bridge.dispose()
  const reload = await s.open()
  await reload.testPollSpontaneous()
  assert.equal(s.cursor(), s.end)
  assert.deepEqual(s.outcomes.map(r => r.status), ['queued', 'accepted'])
  assert.equal(s.outcomes[0].acceptedChunks, 0)
  assert.deepEqual(f.queue.pending().map(row => [row.id, row.text, row.manualOnly]), [[s.outcomes[0].queueId, 'one-shot', true]])
  assert.deepEqual(await f.queue.flush(), { sent: 0, failed: 0, remaining: 1 })
  assert.deepEqual(f.posts.map(post => post[1]), ['one-shot', 'one-shot', 'subtask'])
  assert.equal(f.logs.filter(line => line.includes('API accepted')).length, 1)
})

test('shutdown with a paced spontaneous reply drains its queue receipt before releasing the session', async t => {
  const f = fixture(t, ok, {
    pacer: new OutboundPacer({ minIntervalMs: 60_000 }),
    getUpdates: ({ abortSignal }) => new Promise(resolve => {
      abortSignal.addEventListener('abort', () => resolve({ ret: 0 }), { once: true })
    }),
  })
  const s = topic(t, f)
  const bridge = await s.open()
  await f.transport.start(async () => {})
  const signal = f.transport.abort.signal
  assert.equal(getEventListeners(signal, 'abort').length, 1)
  await f.send({ conversationId: 'peer-b', text: 'leader' })
  const pass = bridge.testPollSpontaneous()
  await tick()
  assert.equal(f.transport.pacer.pending, 1)
  assert.equal(s.cursor(), s.expired)
  await Promise.all([f.transport.stop(), bridge.dispose(), pass])
  assert.equal(f.transport.pacer.pending, 0)
  assert.equal(signal.aborted, true)
  assert.deepEqual(getEventListeners(signal, 'abort'), [])
  assert.equal(bridge.sessions.size, 0)
  assert.deepEqual(f.queue.pending().map(row => row.text), ['one-shot'])
  assert.equal(s.cursor(), s.oneShot)
  await f.transport.start(async () => {})
  const reload = await s.open()
  await reload.testPollSpontaneous()
  assert.equal(s.cursor(), s.end)
  assert.deepEqual(f.queue.pending().map(row => row.text), ['one-shot', 'subtask'])
  assert.deepEqual(f.posts.map(post => post[1]), ['leader'])
})

test('restart across a failed stage and failed cursor replacement recovers the batch exactly once', async t => {
  const cursors = [], handled = []
  const messages = ['a', 'b', 'c'].map(id => ({
    from_user_id: chat, message_id: id, message_type: 1, message_state: 0,
    item_list: [{ type: 1, text_item: { text: id } }],
  }))
  const create = () => {
    let polled = false
    const transport = new ILinkTransport({
      accountId, baseUrl: 'https://synthetic.invalid', maxQueuePerConversation: 1,
      notifyStart: async () => {}, notifyStop: async () => {},
      getUpdates: async ({ get_updates_buf }) => {
        cursors.push(get_updates_buf)
        if (polled) return never()
        polled = true
        return { ret: 0, get_updates_buf: 'new', msgs: messages }
      },
    })
    t.after(() => transport.stop())
    return transport
  }
  const first = create()
  const file = first.syncBufPath
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '{"get_updates_buf":"old"}')
  const rename = fs.renameSync
  const failures = []
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!failures.length && path.dirname(to) === first.pendingStore.dir && JSON.parse(fs.readFileSync(from, 'utf8')).id === 'b') {
      failures.push('stage')
      throw new Error('synthetic ledger failure')
    }
    if (failures.length === 1 && to === file) {
      failures.push('cursor')
      throw new Error('synthetic cursor failure')
    }
    return rename(from, to)
  })
  const run = async transport => {
    await transport.start(async message => { handled.push(message.id) })
    await tick()
    await transport.stop()
    return transport.pendingStore.recover().queued.map(row => row.message.id)
  }
  assert.deepEqual(await run(first), ['a'])
  assert.deepEqual(handled, [])
  assert.equal(loadGetUpdatesBuf(file), 'old')
  assert.deepEqual(await run(create()), ['b', 'c'])
  assert.deepEqual(handled, ['a'])
  assert.equal(loadGetUpdatesBuf(file), 'old')
  assert.deepEqual(await run(create()), [])
  assert.deepEqual(handled, ['a', 'b', 'c'])
  assert.deepEqual(failures, ['stage', 'cursor'])
  assert.deepEqual(cursors, ['old', 'old', 'old', 'new'])
  assert.equal(loadGetUpdatesBuf(file), 'new')
  for (const dir of [path.dirname(file), first.pendingStore.dir]) {
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')), [])
  }
})
