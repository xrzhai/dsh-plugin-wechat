import './synthetic-user-message.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { AgentBridge } from '../src/agent-bridge.js'
import { readSettledTurns } from '../src/session-reader.js'
import { REMINDER_GRACE_MS } from '../src/schedule-replay.js'
import { scopedLineKey, readLines, writeLines } from '../src/sessions.js'
import { lastEventSeq, sessionTail } from '../src/session-tail.js'

const account = 'test-bot', chat = 'synthetic', id = 'topic'
const key = scopedLineKey(account, chat)
const old = Date.now() - 8 * 86400_000
const input = (kind, text) => ({ source: { kind }, content: [{ type: 'text', text }] })
const context = (kind = 'time-context', form = 'snapshot') => ({
  ...input(kind, 'synthetic context'), source: { kind, form }, role: 'user',
})
const batch = (...times) => input('schedule', [
  '[SCHEDULE REMINDER BATCH]',
  'This is a scheduled message from the user',
  'reminders_json: ' + JSON.stringify(times.map((time, index) => ({
    schedule_id: 'task-' + index, occurrence_at: new Date(time).toISOString(), reminder_prompt: 'drink water',
  }))),
].join('\n'))

function turn(events, text, inputs = [], time = old) {
  const turn = events.length
  const push = (type, data) => events.push({ seq: events.length, type, data, time })
  push('turn/start', { turn })
  for (const message of inputs) {
    push('user/message', { id: 'i-' + events.length, ...message })
    events.at(-1).surfaceOp = 'append'
  }
  push('assistant/message', { message: { content: [{ type: 'text', text }] } })
  push('turn/end', { turn, reason: { kind: 'completed' } })
  return events.length - 1
}

function fixture(t, events, lastDeliveredSeq = -1) {
  const sent = [], scans = [], logs = [], listeners = new Set()
  const session = {
    id, get seq() { return events.length },
    snapshotEvents(from, to) { scans.push([from, to]); return events.slice(from, to) },
  }
  const agent = { session, status: 'idle', followup: message => turn(events, 'direct', [message]) }
  const agents = { get: () => agent }
  const ctx = { get: name => name === 'agents' ? agents : undefined, on: (_, fn) => {
    listeners.add(fn)
    return () => listeners.delete(fn)
  } }
  writeLines({ [key]: { active: id, lines: [{ sessionId: id, lastDeliveredSeq }] } })
  const open = async options => {
    const bridge = new AgentBridge({ ctx, spontaneousPollMs: 60_000, log: line => logs.push(line),
      onSpontaneousReply: reply => sent.push(reply.text), ...options })
    t.after(() => bridge.dispose())
    await bridge.restoreAccount(account)
    return bridge
  }
  return { agent, agents, session, sent, scans, logs, listeners, open, cursor: () => readLines()[key].lines[0].lastDeliveredSeq }
}

test('8 days offline: skip 26 recurring batches with host context, checkpoint through retries, never replay on reload', async t => {
  const events = []
  const checkpoint = turn(events, 'already delivered')
  for (let i = 0; i < 26; i++) {
    const time = old + i * 3600_000
    const inputs = [batch(time), context()]
    if (i === 0 || i === 13) inputs.push(context('runtime-context', 'snapshot'))
    if (i % 6 === 0) inputs.push(context('skill-catalog', 'catalog'))
    if (i === 0 || i === 25) inputs.push(context('agent-instructions', 'instructions'))
    turn(events, 'different wording ' + i, inputs, time)
  }
  const skipped = events.length - 1
  const replay = { through: skipped, cutoff: Date.now() - REMINDER_GRACE_MS }
  const turns = readSettledTurns({ events, afterSeq: checkpoint, replay })
  assert.equal(turns.filter(turn => turn.expiredReminder).length, 26)
  assert.equal(turns.flatMap(turn => turn.inputIds).length, 26 + 26 + 2 + 5 + 2)
  turn(events, 'one-shot result', [input('schedule', '[SCHEDULE REMINDER]\nschedule_id_json: "task-0"'), context()])
  turn(events, 'subtask', [input('subagent-settled', 'done')])
  turn(events, 'regular', [input('user', 'drink water')])
  turn(events, 'fresh', [batch(Date.now()), context()], Date.now())
  const f = fixture(t, events, checkpoint)
  const attempted = []
  let bridge = await f.open({ onSpontaneousReply: reply => {
    attempted.push(reply.text)
    throw new Error('offline')
  } })
  await bridge.testPollSpontaneous()
  assert.deepEqual(attempted, ['one-shot result'])
  assert.equal(f.cursor(), skipped)
  assert.match(f.logs.join(''), /expired recurring reminders skipped .*count=26 /)
  assert.ok(!f.logs.join('').includes('drink water'))
  assert.equal((await bridge.deliver({ conversationId: chat, accountId: account, text: 'question' })).text, 'direct')
  assert.equal(f.cursor(), skipped)
  await bridge.dispose()
  bridge = await f.open()
  await Promise.all([bridge.testPollSpontaneous(), bridge.testPollSpontaneous()])
  assert.equal(f.cursor(), events.length - 1)
  await bridge.dispose()
  bridge = await f.open()
  await bridge.testPollSpontaneous()
  assert.deepEqual(f.sent, ['one-shot result', 'subtask', 'regular', 'fresh'])
})

test('only exact appended host context after a recurring batch is eligible', async t => {
  const events = [], expected = []
  const keep = (label, inputs) => {
    expected.push(label)
    turn(events, label, inputs)
  }
  const withContext = [batch(old), context()]
  for (const [kind, form] of [
    ['user', 'snapshot'], ['weixin-dispatch', 'snapshot'], ['subagent-settled', 'notice'],
    ['relay', 'snapshot'], ['agent-message', 'relay'], ['time-context', 'relay'],
    ['time-context', 'catalog'], ['runtime-context', 'instructions'],
    ['skill-catalog', 'snapshot'], ['agent-instructions', 'catalog'], ['unknown', 'snapshot'],
  ]) keep(kind + '/' + form, [...withContext, context(kind, form)])
  keep('missing form', [...withContext, input('time-context', 'opaque')])
  keep('missing source', [...withContext, {}])
  keep('unknown source', [...withContext, input('unknown', 'opaque')])
  keep('conflicting role', [batch(old), { ...context(), role: 'assistant' }])
  keep('relayed batch', [{ ...batch(old), source: { kind: 'schedule', form: 'relay' } }, context()])
  keep('metadata first', [context(), batch(old)])
  keep('metadata only', [context()])
  keep('one shot mixed in', [...withContext, input('schedule', '[SCHEDULE REMINDER]')])
  keep('unknown framing', [input('schedule', 'reminders_json: []'), context()])
  keep('replacement', withContext)
  events.at(-3).surfaceOp = { op: 'replace' }
  keep('replaced batch', withContext)
  events.at(-4).surfaceOp = { op: 'replace' }
  keep('missing surface op', withContext)
  delete events.at(-3).surfaceOp
  const f = fixture(t, events)
  const bridge = await f.open()
  await bridge.testPollSpontaneous()
  assert.deepEqual(f.sent, expected)
  assert.equal(f.cursor(), events.length - 1)
})

test('expiry is strict for both occurrence and completion, and cannot cross the attach boundary', async t => {
  const now = Date.now(), cutoff = now - REMINDER_GRACE_MS
  t.mock.method(Date, 'now', () => now)
  const events = []
  turn(events, 'expired', [batch(cutoff - 1), context()], cutoff - 1)
  turn(events, 'completion boundary', [batch(old), context()], cutoff)
  const lastSettled = turn(events, 'occurrence boundary', [batch(old, cutoff), context()], old)
  turn(events, 'partial on restore', [batch(old), context()])
  const end = events.pop()
  const f = fixture(t, events)
  const bridge = await f.open()
  await bridge.testPollSpontaneous()
  assert.equal(f.cursor(), lastSettled)
  events.push(end)
  await bridge.testPollSpontaneous()
  assert.deepEqual(f.sent, ['completion boundary', 'occurrence boundary', 'partial on restore'])
  assert.equal(f.cursor(), end.seq)
})

test('seq is the next offset and snapshot bounds are half-open, including a newly appended last event', () => {
  const events = [], ranges = []
  const session = {
    get seq() { return events.length },
    snapshotEvents(from, to) {
      ranges.push([from, to])
      return events.slice(from, to)
    },
  }
  assert.equal(lastEventSeq(session), -1)
  assert.deepEqual(sessionTail(session, -1), [])
  const checkpoint = turn(events, 'delivered')
  const end = turn(events, 'pending', [batch(old), context()])
  assert.equal(lastEventSeq(session), end)
  assert.deepEqual(sessionTail(session, checkpoint), events.slice(checkpoint + 1))
  assert.deepEqual(sessionTail(session, end - 1), events.slice(checkpoint + 1))
  assert.deepEqual(sessionTail(session, end), [])
  assert.deepEqual(ranges, [[checkpoint + 1, undefined], [end, undefined], [0, end]])
})

test('protect mixed sources, partial turns, unknown times and live appends even when their text matches', async t => {
  const events = []
  turn(events, 'partial', [batch(old)])
  turn(events, 'mixed', [batch(old), input('subagent-settled', 'done')])
  turn(events, 'human', [input('user', 'question'), batch(old)])
  turn(events, 'other source', [{ ...batch(old), source: { kind: 'weixin-dispatch' } }])
  turn(events, 'mixed batch', [batch(old, Date.now())])
  turn(events, 'bare', [input('schedule', 'drink water')])
  turn(events, 'malformed', [input('schedule', batch(old).content[0].text + '!')])
  turn(events, 'invalid time', [input('schedule', batch(old).content[0].text.replace(new Date(old).toISOString(), 'bad'))])
  turn(events, 'missing time', [batch(old)])
  delete events.at(-1).time
  turn(events, 'seconds', [batch(old)], Math.trunc(old / 1000))
  turn(events, 'just settled', [batch(old)], Date.now())
  turn(events, 'just scheduled', [batch(Date.now() - REMINDER_GRACE_MS / 2)])
  turn(events, 'expired', [batch(old, old + 100)])
  turn(events, 'no input')
  const f = fixture(t, events, 1)
  const bridge = await f.open()
  turn(events, 'live', [batch(old)])
  await bridge.testPollSpontaneous()
  assert.deepEqual(f.sent, ['partial', 'mixed', 'human', 'other source', 'mixed batch', 'bare',
    'malformed', 'invalid time', 'missing time', 'seconds', 'just settled', 'just scheduled', 'no input', 'live'])
  assert.equal(f.cursor(), events.length - 1)
})

test('unchanged and unended sessions need no repeated scans, failed sends retry at unchanged head', async t => {
  const events = []
  for (let i = 0; i < 3000; i++) turn(events, 'history', [input('user', 'q')])
  const f = fixture(t, events, events.length - 1)
  const bridge = await f.open()
  for (let i = 0; i < 8; i++) await bridge.testPollSpontaneous()
  assert.equal(f.scans.length, 0)
  turn(events, 'new')
  const end = events.pop()
  for (let i = 0; i < 8; i++) await bridge.testPollSpontaneous()
  assert.deepEqual(f.scans, [[12000, undefined]])
  events.push(end)
  const send = bridge.onSpontaneousReply
  bridge.onSpontaneousReply = undefined
  await bridge.testPollSpontaneous()
  bridge.onSpontaneousReply = () => { throw new Error('not yet') }
  await bridge.testPollSpontaneous()
  bridge.onSpontaneousReply = send
  await bridge.testPollSpontaneous()
  assert.deepEqual(f.sent, ['new'])
  assert.equal((await bridge.deliver({ conversationId: chat, accountId: account, text: 'q' })).text, 'direct')
  assert.ok(f.scans.every(([from]) => from >= 12000))
})

test('range and legacy snapshots preserve pre-cursor inputs of a still open turn', () => {
  const events = []
  turn(events, 'complete')
  const from = events.length
  for (let i = 0; i < 50; i++) events.push({ seq: events.length, type: i === 0 ? 'turn/start' : 'step/start' })
  events.push({ seq: events.length, type: 'user/message', data: { id: 'input' } })
  const expected = events.slice(from)
  for (const session of [
    { snapshotEvents: () => events },
    { seq: events.length, snapshotEvents: () => events },
    { seq: events.length, snapshotEvents: start => events.slice(start) },
    { seq: events.length, snapshotEvents: (start, end) => events.slice(start, end) },
  ]) assert.deepEqual(sessionTail(session, events.length - 2), expected)
})

test('a legacy host without seq still detects new turns and preserves a fresh retry', async t => {
  const events = []
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  turn(events, 'older host', [input('schedule', batch(old).content[0].text
    .replace('This is a scheduled message from the user', 'Present all due reminders to the user.'))])
  turn(events, 'fresh retry', [batch(now)], now)
  const f = fixture(t, events)
  delete f.session.seq
  const bridge = await f.open()
  const send = bridge.onSpontaneousReply
  bridge.onSpontaneousReply = () => { throw new Error('offline') }
  await bridge.testPollSpontaneous()
  assert.equal(f.cursor(), 3)
  Date.now.mock.mockImplementation(() => now + 2 * REMINDER_GRACE_MS)
  bridge.onSpontaneousReply = send
  await bridge.testPollSpontaneous()
  turn(events, 'append')
  await bridge.testPollSpontaneous()
  assert.deepEqual(f.sent, ['fresh retry', 'append'])
})

test('a late terminal reply releases retained inbox observers without another inbound message', async t => {
  const events = []
  const f = fixture(t, events)
  const bridge = await f.open({ maxWaitMs: 0 })
  const initial = f.listeners.size
  let submitted
  f.agent.followup = message => { submitted = message }
  const result = await bridge.deliver({ conversationId: chat, accountId: account, text: 'q' })
  assert.equal(result.uncertain, true)
  assert.equal(f.listeners.size, initial + 2)
  turn(events, 'late', [submitted])
  await bridge.testPollSpontaneous()
  assert.deepEqual(f.sent, ['late'])
  assert.equal(f.listeners.size, initial)
  assert.equal(bridge.sessions.get(id).unconfirmed, undefined)
})

test('a clear during an in-flight callback prevents subsequent sends from the old snapshot', async t => {
  const events = []
  turn(events, 'first')
  turn(events, 'second')
  const f = fixture(t, events)
  const gate = Promise.withResolvers()
  const bridge = await f.open({ onSpontaneousReply: reply => {
    f.sent.push(reply.text)
    return gate.promise
  } })
  const sending = bridge.testPollSpontaneous()
  await bridge.testPollSpontaneous()
  bridge.handleCommand(chat, '/clear', account)
  gate.resolve()
  await sending
  assert.deepEqual(f.sent, ['first'])
})

test('clear detaches tools and in-flight listeners and stops queued work', async t => {
  const events = []
  const f = fixture(t, events)
  const tools = new Set()
  f.agent.ctx = { tools: { register(tool) { tools.add(tool); return () => tools.delete(tool) } } }
  const bridge = await f.open({ eventPollMs: 5 })
  const initial = f.listeners.size
  assert.ok(tools.size > 0)
  const submitted = Promise.withResolvers()
  f.agent.followup = () => submitted.resolve()
  const request = { conversationId: chat, accountId: account, text: 'q' }
  const first = bridge.deliver(request)
  await submitted.promise
  const queued = Promise.withResolvers()
  const second = bridge.deliver({ ...request, onProgress: queued.resolve })
  await queued.promise
  assert.equal(f.listeners.size, initial + 2)
  bridge.handleCommand(chat, '/clear', account)
  assert.equal(f.listeners.size, initial)
  assert.equal(tools.size, 0)
  assert.equal(bridge.sessionDispatcher.mounts.size, 0)
  assert.equal((await first).cancelled, true)
  assert.equal((await second).notSubmitted, true)
  await bridge.dispose()
  assert.equal(f.listeners.size, 0)
})

test('disposal during a pending resume cannot resurrect or leak the owned session', async t => {
  const f = fixture(t, [])
  const started = Promise.withResolvers(), resume = Promise.withResolvers()
  let disposed = 0
  f.agents.get = () => undefined
  f.agents.resume = () => { started.resolve(); return resume.promise }
  const bridge = new AgentBridge({ ctx: { get: name => name === 'agents' ? f.agents : undefined } })
  const attaching = bridge.attach(chat, account)
  await started.promise
  await bridge.dispose()
  resume.resolve({ agent: f.agent, dispose: async () => { disposed++ } })
  await assert.rejects(attaching, /cleared/)
  assert.equal(disposed, 1)
  assert.equal(bridge.sessions.size, 0)
  assert.equal(bridge.attachPromises.size, 0)
})
