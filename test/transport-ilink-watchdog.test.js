/**
 * Regression tests for the inbound poll loop's hard deadline.
 *
 * The failure these cover (2026-11-13): `getUpdates` reported TLS/DNS errors,
 * then the inbound loop stopped consuming messages while the process stayed
 * alive — the cursor froze, the log went quiet, and messages piled up on the
 * server. Two separate ways the loop could die on a network fault:
 *
 *   1. a request that never settles parked the loop forever on one `await`;
 *   2. a request that failed while the watchdog was aborting it left
 *      `this.abort.signal.aborted` set, so the `while` guard ended the loop
 *      with no log line and no retry.
 *
 * Both must end in "the round counts as a failure and polling continues".
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { setImmediate as tick } from 'node:timers/promises'
import { test } from 'node:test'
import { ILinkTransport } from '../src/transport/ilink.js'

const POLL_DEADLINE_MS = 50

const idlePoll = (abortSignal) => new Promise((resolve) => {
  if (abortSignal.aborted) return resolve({ ret: 0 })
  abortSignal.addEventListener('abort', () => resolve({ ret: 0 }), { once: true })
})

function fixture(t, options = {}) {
  const warnings = []
  const transport = new ILinkTransport({
    accountId: `watchdog-${crypto.randomUUID()}`,
    baseUrl: 'https://invalid.test',
    token: ['synthetic', 'access', 'token'].join('-'),
    notifyStart: async () => ({ ret: 0 }),
    notifyStop: async () => ({ ret: 0 }),
    log: () => {},
    errLog: (line) => warnings.push(line),
    pollDeadlineMs: POLL_DEADLINE_MS,
    ...options,
  })
  t.after(async () => { await transport.stop() })
  return { transport, warnings }
}

/** Wait until `check()` is true, or fail. Keeps tests fast but not flaky. */
async function until(check, label, timeoutMs = 3_000) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (check()) return
    await tick()
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${label}`)
}

test('a poll that never settles is abandoned at the deadline and the loop keeps polling', async (t) => {
  let polls = 0
  let hungSignal
  const f = fixture(t, {
    getUpdates: ({ abortSignal }) => {
      polls += 1
      // First round hangs and ignores the abort signal entirely — this is the
      // request shape that used to park the loop forever.
      if (polls === 1) {
        hungSignal = abortSignal
        return new Promise(() => {})
      }
      return idlePoll(abortSignal)
    },
  })

  await f.transport.start(async () => {})
  await until(() => polls >= 2, 'the loop to poll again after a hung round')

  assert.equal(hungSignal.aborted, true, 'the watchdog must abort the hung round')
  assert.ok(
    f.warnings.some((line) => /watchdog/.test(line) && /exceeded/.test(line)),
    `expected a watchdog line, got: ${JSON.stringify(f.warnings)}`,
  )
})

test('a request that fails while the round is aborted does not leave the loop stopped', async (t) => {
  let polls = 0
  let transport
  const f = fixture(t, {
    getUpdates: async ({ abortSignal }) => {
      polls += 1
      // The exact field shape: the round's controller gets aborted (watchdog /
      // teardown) and the in-flight request surfaces a plain network error
      // instead of a clean AbortError — the logs show `type=tls ... ECONNRESET
      // error=TypeError: fetch failed`, not an AbortError. The old code then
      // left the signal aborted and the `while` guard ended the loop with no
      // log line and no retry.
      if (polls === 1) {
        transport.abort.abort()
        throw new TypeError('fetch failed')
      }
      return idlePoll(abortSignal)
    },
  })
  transport = f.transport

  await f.transport.start(async () => {})
  await until(() => polls >= 2, 'the loop to recover after a failed-and-aborted round')

  assert.ok(
    f.warnings.some((line) => /getUpdates threw/.test(line)),
    `expected the failure to be logged, got: ${JSON.stringify(f.warnings)}`,
  )
  assert.equal(
    f.warnings.some((line) => /inbound loop stopped unexpectedly/.test(line)),
    false,
    'the loop must not have exited',
  )
})

test('a plain network error is retried without stopping the loop', async (t) => {
  let polls = 0
  const f = fixture(t, {
    getUpdates: async ({ abortSignal }) => {
      polls += 1
      if (polls === 1) throw new TypeError('fetch failed')
      return idlePoll(abortSignal)
    },
  })

  await f.transport.start(async () => {})
  await until(() => polls >= 2, 'the loop to keep polling through a network error')

  assert.equal(f.transport.running, true)
  assert.equal(
    f.warnings.some((line) => /inbound loop stopped unexpectedly/.test(line)),
    false,
  )
})

test('the deadline does not fire on a healthy long poll', async (t) => {
  let polls = 0
  const f = fixture(t, {
    getUpdates: async ({ abortSignal }) => {
      polls += 1
      // Answer well inside the deadline, as the real long poll does.
      await new Promise((resolve) => setTimeout(resolve, 5))
      return { ret: 0, msgs: [], get_updates_buf: '' }
    },
  })

  await f.transport.start(async () => {})
  await until(() => polls >= 3, 'three healthy rounds')

  assert.equal(
    f.warnings.some((line) => /watchdog/.test(line)),
    false,
    `a healthy poll must not trip the watchdog, got: ${JSON.stringify(f.warnings)}`,
  )
  assert.equal(f.transport.abort.signal.aborted, false, 'the loop controller must stay un-aborted')
})
