import './isolate-host-state.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { OutboundPacer, DEFAULT_MAX_PENDING_SENDS } from '../src/message/rate-limit.js'
import { ILinkTransport } from '../src/transport/ilink.js'
import { sendFailure } from '../src/message/outbox.js'

function fixture(t, options = {}) {
  const transport = new ILinkTransport({
    accountId: crypto.randomUUID(),
    baseUrl: 'https://synthetic.invalid',
    getUpdates: () => new Promise(() => {}),
    notifyStart: async () => {},
    notifyStop: async () => {},
    sendIntervalMs: 150,
    ...options,
  })
  t.after(() => transport.stop())
  return transport
}

const send = (transport, text) => transport.send({ conversationId: 'peer', text })
const success = () => Response.json({ ret: 0 })

test('direct concurrent permits use one FIFO and recheck an early wake and extended cooldown', async () => {
  let now = 0
  const waits = []
  const pacer = new OutboundPacer({
    minIntervalMs: 150, windowMs: 1000, windowMax: 2, cooldownMs: 300,
    now: () => now,
    sleep: async ms => {
      waits.push(ms)
      if (waits.length === 1) {
        now += 100
        for (let i = 0; i < 3; i++) pacer.noteFailure()
      } else now += ms
    },
  })
  const permits = await Promise.all(Array.from({ length: 5 }, () => pacer.acquire().then(() => now)))
  assert.deepEqual(permits, [0, 400, 1000, 1400, 2000])
  assert.deepEqual(waits, [150, 300, 600, 400, 600])
  assert.equal(pacer.pending, 0)
  assert.equal(pacer.windowTimes.length, 2)
})

test('one account serializes mixed traffic, including an in-flight failure, without blocking another', async t => {
  let now = 0
  const clock = () => new OutboundPacer({
    minIntervalMs: 150, cooldownMs: 900, now: () => now, sleep: async ms => { now += ms },
  })
  const events = []
  const blocked = Promise.withResolvers()
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    const text = JSON.parse(body).msg.item_list[0].text_item.text
    events.push([text, now])
    if (text === 'hold') await blocked.promise
    return text.startsWith('ok') ? success() : Response.json({ ret: 7 })
  })
  const a = fixture(t, {
    pacer: clock(),
    outbound: {
      mediaSendOptions: p => p,
      sendOutboundMedia: async () => { events.push(['file', now]); return { kind: 'file' } },
    },
  })
  const b = fixture(t, { pacer: clock() })
  const burst = Promise.allSettled([
    send(a, 'hold'), send(a, 'two'), send(a, 'three'),
    a.sendMedia({ filePath: 'fake', conversationId: 'another' }), send(a, 'ok'),
  ])
  await tick()
  await send(b, 'ok-other')
  assert.deepEqual(events, [['hold', 0], ['ok-other', 0]])
  now += 200
  blocked.resolve()
  const results = await burst
  assert.deepEqual(results.slice(0, 3).map(r => r.reason.sendOutcome), Array(3).fill('rejected'))
  assert.deepEqual(results.slice(3).map(r => r.status), ['fulfilled', 'fulfilled'])
  assert.deepEqual(events.slice(2), [['two', 200], ['three', 350], ['file', 1250], ['ok', 1400]])
  assert.equal(a.pacer.consecutiveFailures, 0)
})

test('queue saturation is explicit, only one timer sleeps, and stop clears the wait and forbids late sends', async t => {
  const calls = t.mock.method(globalThis, 'fetch', async () => success())
  const transport = fixture(t, { sendIntervalMs: 60_000 })
  await transport.start(async () => {})
  await send(transport, 'warm')
  const timers = t.mock.method(globalThis, 'setTimeout')
  const burst = Promise.allSettled(Array.from({ length: 1000 }, () => send(transport, 'queued')))
  await tick()
  assert.equal(transport.pacer.pending, DEFAULT_MAX_PENDING_SENDS)
  assert.equal(timers.mock.callCount(), 1)
  const timer = timers.mock.calls[0].result
  const clear = t.mock.method(globalThis, 'clearTimeout')
  const stop = transport.stop()
  assert.equal(stop, transport.stop())
  await stop
  assert.ok(clear.mock.calls.some(c => c.arguments[0] === timer))
  assert.equal(transport.pacer.pending, 0)
  const results = await burst
  assert.equal(results.filter(r => r.reason?.code === 'OUTBOUND_QUEUE_FULL').length, 1000 - DEFAULT_MAX_PENDING_SENDS)
  assert.equal(results.filter(r => r.reason?.name === 'AbortError').length, DEFAULT_MAX_PENDING_SENDS)
  await assert.rejects(send(transport, 'late'), { name: 'AbortError' })
  await assert.rejects(transport.sendMedia({ filePath: 'late' }), { name: 'AbortError' })
  assert.equal(calls.mock.callCount(), 1)
  assert.equal(transport.pacer.consecutiveFailures, 0)
})

test('a stopped transport drains an issued POST, cancels the rest and reopens with no stale sends', async t => {
  const first = Promise.withResolvers()
  const calls = t.mock.method(globalThis, 'fetch', async () => first.promise)
  const transport = fixture(t, { sendIntervalMs: 1 })
  const sent = send(transport, 'first')
  const late = assert.rejects(send(transport, 'late'), { name: 'AbortError' })
  await tick()
  let finished = false
  const stop = transport.stop().then(() => { finished = true })
  await late
  assert.equal(finished, false)
  first.resolve(success())
  await Promise.all([sent, stop])
  await transport.start(async () => {})
  calls.mock.mockImplementation(async () => success())
  await send(transport, 'new')
  assert.equal(calls.mock.callCount(), 2)
})

test('session rejection interrupts a queued cooldown and closes the gate', async t => {
  const response = Promise.withResolvers()
  const transport = fixture(t, { getUpdates: () => response.promise })
  const calls = t.mock.method(globalThis, 'fetch', async () => success())
  await transport.start(async () => {})
  for (let i = 0; i < 3; i++) transport.pacer.noteFailure()
  const result = assert.rejects(send(transport, 'cooldown'), { name: 'AbortError' })
  await tick()
  response.resolve({ errcode: -14 })
  await result
  assert.equal(transport.sessionExpired, true)
  assert.equal(transport.pacer.pending, 0)
  await assert.rejects(send(transport, 'after'), { name: 'AbortError' })
  assert.equal(calls.mock.callCount(), 0)
})

test('paced attachment keeps the vendor timeout distinct from a definite routing rejection', async t => {
  const transport = fixture(t, { sendIntervalMs: 1 })
  const filePath = path.join(process.env.DSH_WEIXIN_STATE_DIR, 'outcome.txt')
  fs.writeFileSync(filePath, 'synthetic')
  let attempts = 0
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes('/getuploadurl')) return Response.json({ upload_full_url: 'https://upload.invalid/' })
    if (String(url).startsWith('https://upload.invalid')) {
      return new Response(null, { headers: { 'x-encrypted-param': 'stub' } })
    }
    if (++attempts === 1) throw new DOMException('synthetic timeout', 'TimeoutError')
    return Response.json({ ret: -2, errmsg: 'prepare failed' })
  })
  const sendFile = () => transport.sendMedia({ filePath, conversationId: 'peer', contextToken: 'context' })
  await assert.rejects(sendFile(), error => sendFailure(error).uncertain === true)
  await assert.rejects(sendFile(), error => sendFailure(error).prepareFailed === true && !sendFailure(error).uncertain)
  assert.equal(attempts, 2)
})

for (const stopAt of ['upload', 'caption', 'never']) {
  test(`real media path paces each sendmessage (stop point: ${stopAt})`, async t => {
    let now = 0
    const events = []
    const transport = fixture(t, {
      pacer: new OutboundPacer({ minIntervalMs: 150, now: () => now, sleep: async ms => { now += ms } }),
    })
    const filePath = path.join(process.env.DSH_WEIXIN_STATE_DIR, 'synthetic.txt')
    fs.writeFileSync(filePath, 'synthetic')
    t.mock.method(globalThis, 'fetch', async (url, { body }) => {
      if (String(url).includes('/getuploadurl')) return Response.json({ upload_full_url: 'https://upload.invalid/' })
      if (String(url).startsWith('https://upload.invalid')) {
        now += 700
        if (stopAt === 'upload') void transport.stop()
        return new Response(null, { headers: { 'x-encrypted-param': 'stub' } })
      }
      const { msg } = JSON.parse(body)
      events.push([msg.item_list[0].type, now, msg.context_token])
      if (stopAt === 'caption') void transport.stop()
      return success()
    })
    const media = transport.sendMedia({ filePath, text: 'caption', conversationId: 'peer', contextToken: 'context' })
    if (stopAt !== 'never') {
      await assert.rejects(media, { name: 'AbortError' })
      assert.deepEqual(events, stopAt === 'upload' ? [] : [[1, 700, 'context']])
    } else {
      const after = send(transport, 'after')
      assert.equal((await media).kind, 'file')
      await after
      assert.deepEqual(events, [[1, 700, 'context'], [4, 850, 'context'], [1, 1000, undefined]])
    }
  })
}
