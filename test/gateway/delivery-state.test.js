import { test } from 'node:test'
import '../isolate-host-state.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../../src/index.js'
import { AgentBridge } from '../../src/agent-bridge.js'
import { ILinkTransport } from '../../src/transport/ilink.js'
import { configureWeixinStateDir, configFile, stateDir } from '../../src/state.js'
import { readOutbox } from '../../src/message/outbox.js'
import { saveWeixinAccount, registerWeixinAccountId } from '../../vendor/openclaw-weixin/auth/accounts.js'
import { SendMessageRejectedError } from '../../vendor/openclaw-weixin/api/api.js'
import { logger } from '../../vendor/openclaw-weixin/util/logger.js'

test('gateway checkpoints queued callbacks once, reports API acceptance separately and never claims client delivery', { timeout: 5000 }, async t => {
  configureWeixinStateDir()
  const root = stateDir()
  const accountId = 'delivery-fixture'
  const conversationId = 'synthetic-peer'
  fs.writeFileSync(configFile(), JSON.stringify({ enabled: true }))
  saveWeixinAccount(accountId, { token: 'synthetic-token', userId: conversationId, baseUrl: 'https://example.invalid' })
  registerWeixinAccountId(accountId)
  const ready = Promise.withResolvers()
  const logs = [], attempts = [], media = []
  const capture = line => logs.push(line)
  t.mock.method(logger, 'withAccount', () => ({ info: capture, warn: capture, error: capture, debug: capture }))
  t.mock.method(ILinkTransport.prototype, 'refreshConfig', async () => {})
  t.mock.method(ILinkTransport.prototype, 'start', async inbound => { ready.resolve(inbound) })
  t.mock.method(ILinkTransport.prototype, 'stop', async () => {})
  let fail = true
  t.mock.method(ILinkTransport.prototype, 'send', async ({ text }) => {
    attempts.push(text)
    if (!fail) return
    if (text === 'late') throw Object.assign(new Error('private-error'), { deliveryUncertain: true })
    if (text === 'normal') throw new Error('offline')
    throw new SendMessageRejectedError(-2, 'prepare failed private-error')
  })
  t.mock.method(ILinkTransport.prototype, 'sendMedia', async message => media.push(message))
  let bridge, late
  t.mock.method(AgentBridge.prototype, 'deliver', async function ({ text, onLateReply, onProgress }) {
    bridge = this
    if (text === 'wait') {
      await onProgress('working')
      await onLateReply({ kind: 'timeout-notice' })
      late = await Promise.all([1, 2].map(() => onLateReply({ kind: 'reply', text: 'late' })))
      return { late: true }
    }
    return { text }
  })

  const ctx = new Context()
  ctx.provide('agents', { create: async () => assert.fail('no live host') })
  t.after(() => ctx.fiber.dispose())
  apply(ctx, {
    enabled: true, allowedSenders: [conversationId], notifyEnabled: false, typingIndicator: false,
    mediaEnabled: true, cwd: root, allowedMediaDirs: [root],
  })
  const inbound = await ready.promise
  const receive = (text, id = text) => inbound({
    id, text, senderId: conversationId, conversationId, type: 'text', contextToken: 'synthetic-context', timestamp: Date.now(),
  })
  await receive('wait')
  assert.equal(attempts.length, 3)
  assert.equal(late[0].status, 'uncertain')
  assert.equal(late[0].queueId, late[1].queueId)
  const spontaneous = text => bridge.onSpontaneousReply({ accountId, conversationId, text })
  assert.equal((await spontaneous('spontaneous')).status, 'queued')
  assert.equal((await spontaneous('[SILENT]')).status, 'skipped')
  await receive('normal')
  const file = path.join(root, 'synthetic.pdf')
  fs.writeFileSync(file, 'synthetic')
  assert.equal((await spontaneous(file)).status, 'queued')
  assert.equal(media.length, 0, 'attachment must not overtake a queued reply')
  const rows = readOutbox(root).items
  assert.deepEqual(rows.slice(0, 3).map(item => item.text), ['late', 'spontaneous', 'normal'])
  assert.equal(rows.length, 4)
  assert.match(rows[3].text, /synthetic.pdf/)
  assert.deepEqual(attempts.slice(2), ['late', 'spontaneous', 'normal'])
  await receive('/outbox')
  assert.equal(readOutbox(root).items.length, 4, 'a failed queue receipt is ephemeral')
  fail = false
  await receive('/outbox retry')
  assert.deepEqual(attempts.slice(6, 10), rows.map(item => item.text))
  assert.deepEqual(readOutbox(root).items, [])
  assert.equal((await spontaneous('new')).status, 'accepted')

  const output = logs.join('\n')
  assert.match(output, /late reply: uncertain, persisted/)
  assert.match(output, /spontaneous reply: queued, persisted/)
  assert.match(output, /spontaneous reply: API accepted/)
  assert.match(output, /session command: failed/)
  assert.match(output, /outbox: API accepted 4/)
  assert.match(output, /ret=-2 prepare failed/)
  assert.doesNotMatch(output, /delivered|answered session command|private-error/)
})
