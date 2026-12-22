/**
 * The outbox: a reply that was written but not yet delivered.
 *
 * Today a send is fire-and-forget. If the socket is down at that moment — the
 * laptop slept, the phone is on a train, the server hiccups — the reply the
 * model already produced is simply gone, and the user is left talking to a bot
 * that "ignored" them.
 *
 * So a failed text send is persisted here and retried with backoff. This is not
 * a general queue: it holds outbound text per conversation, in order, and tries
 * again until it lands or the operator drops it. Media is deliberately not
 * queued — a file that missed its moment is worse resent late than not at all,
 * and the file may be gone from disk.
 *
 * Delivery is at-least-once. WeChat's API has no idempotency key we can rely on,
 * so a send that succeeded but whose response was lost can be delivered twice.
 * When the transport flags that uncertainty, only a manual retry may replay it.
 *
 * @module dsh-weixin/message/outbox
 */

import { statePath } from '../state-layout.js'
import fs from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { atomicWriteJson } from '../atomic.js'
import { chunkText } from './chunker.js'

/**
 * How long an inbound `context_token` is worth echoing.
 *
 * Local routing heuristic inherited from #9. This is neither a Weixin delivery
 * deadline nor evidence of why an individual request was refused.
 */
export const CONTEXT_TOKEN_TTL_MS = 8 * 60_000

/** Attempts before an item is parked (kept, but no longer retried by the timer). */
export const MAX_ATTEMPTS = 8
/** First retry delay, doubling per attempt, capped. */
export const BASE_RETRY_MS = 30_000
export const MAX_RETRY_MS = 30 * 60_000
/** How many undelivered items are kept before the oldest are dropped. */
export const MAX_ITEMS = 50
/** Timer period. */
export const FLUSH_INTERVAL_MS = 30_000
/** Legacy queue rows predate a stored cap; match the plugin's config default. */
export const DEFAULT_OUTBOX_MAX_MESSAGE_LENGTH = 1_500

const OUTBOX_SCHEMA_VERSION = 3

// Never persist or log the raw server response. It may echo a token, a peer or
// the reply itself. A routing rejection gives no safe new route for a timer.
const PREPARE_FAILED = 'ret=-2 prepare failed'
const legacyPrepareFailure = /^sendMessage ret=-2 errmsg=prepare failed\b/i
export function sendFailure(error) {
  const uncertain = error?.deliveryUncertain === true || error?.sendOutcome === 'uncertain'
  const prepareFailed = error?.ret === -2 && typeof error.errmsg === 'string' && /\bprepare failed\b/i.test(error.errmsg)
    || error?.ret === undefined && legacyPrepareFailure.test(error?.message)
  const reason = prepareFailed ? PREPARE_FAILED
    : Number.isSafeInteger(error?.ret) ? `ret=${error.ret}`
    : uncertain ? 'delivery uncertain'
    : error?.message === 'offline' ? 'offline' : 'send failed'
  return { uncertain, prepareFailed, reason }
}

// Parked rows remain visible to /outbox and explicit retries. They must not
// turn one lost acknowledgement or stale notification into a permanent fence.
function parked(item) {
  return item.deliveryUncertain === true || item.manualOnly === true || item.attempts >= MAX_ATTEMPTS
}

// A crash or a failed progress write after POST must not replay the old
// segment automatically. The marker is empty. Hash the row id so even a
// legacy or malformed id can never become a path or leak into a file name.
function sendMarker(file, id, index) {
  const key = createHash('sha256').update(id).digest('hex')
  return `${file}.sending-${key}-${index}`
}

function normalizeMaxMessageLength(value) {
  const limit = Math.floor(Number(value))
  return Number.isFinite(limit) && limit > 0 ? limit : DEFAULT_OUTBOX_MAX_MESSAGE_LENGTH
}

function splitSegments(segments, maxMessageLength) {
  return segments.flatMap((segment) => segment === '' ? [''] : chunkText(segment, maxMessageLength))
}

function persistOutboxFile(file, value, { warn }) {
  if (!atomicWriteJson(file, value)) {
    const message = `could not persist ${path.basename(file)}`
    warn(message)
    throw new Error(message)
  }
  return true
}

/**
 * Normalise current and legacy queue rows into the segmented in-memory shape.
 * Legacy rows are split at the plugin's default cap. Current rows are
 * defensively re-split if their segments exceed their queue-time cap.
 *
 * The cap is stored with each item. Config changes therefore apply to newly
 * queued rows; already queued rows remain bounded by the cap they were created
 * under, which is the only safe value available during a restart.
 */
function normalizeOutboxItem(item, version) {
  if (item === null || typeof item !== 'object') return undefined
  if (![item.id, item.accountId, item.conversationId].every(value => typeof value === 'string' && value.length)) return undefined
  if (item.contextToken !== undefined && typeof item.contextToken !== 'string') return undefined
  for (const field of ['manualOnly', 'deliveryUncertain']) {
    if (field in item && typeof item[field] !== 'boolean') return undefined
  }
  for (const field of ['attempts', 'createdAt', 'notBefore', 'nextSegment']) {
    if (field in item && (!Number.isSafeInteger(item[field]) || item[field] < 0)) return undefined
  }
  if ('maxMessageLength' in item && (!Number.isSafeInteger(item.maxMessageLength) || item.maxMessageLength < 1)) return undefined
  if ('lastError' in item && typeof item.lastError !== 'string') return undefined
  if (version >= 3 && (!('nextSegment' in item) || !('segments' in item))) return undefined
  let sourceSegments
  if (Array.isArray(item.segments) && item.segments.length > 0 && item.segments.every((segment) => typeof segment === 'string')) {
    sourceSegments = [...item.segments]
  } else if (!('segments' in item) && typeof item.text === 'string') {
    sourceSegments = [item.text]
  } else {
    return undefined
  }
  const oldNextSegment = item.nextSegment ?? 0
  if (oldNextSegment > sourceSegments.length) return undefined
  if (oldNextSegment === sourceSegments.length) return null // already acknowledged
  const maxMessageLength = normalizeMaxMessageLength(item.maxMessageLength)
  const segments = []
  let nextSegment = 0
  for (let index = 0; index < sourceSegments.length; index += 1) {
    const pieces = splitSegments([sourceSegments[index]], maxMessageLength)
    if (index < oldNextSegment) nextSegment += pieces.length
    segments.push(...pieces)
  }
  return {
    ...item,
    // Older builds kept the entire vendor error on retry. Recognise that exact
    // failure too, without making a time-based guess about old reminders.
    ...(legacyPrepareFailure.test(item.lastError)
      ? { manualOnly: true, lastError: PREPARE_FAILED } : {}),
    text: typeof item.text === 'string' ? item.text : segments.join(''),
    segments,
    nextSegment,
    maxMessageLength,
  }
}

/** @param {string} stateRoot */
export function outboxFile(stateRoot) {
  return statePath(stateRoot, 'outbox')
}

/**
 * @param {string} stateRoot
 * @param {{ warn?: (message: string) => void }} [options]
 * @returns {{ items: any[] }}
 */
export function readOutbox(stateRoot, { warn = () => {} } = {}) {
  const file = outboxFile(stateRoot)
  let raw
  try {
    raw = fs.readFileSync(file)
  } catch (error) {
    if (error.code === 'ENOENT') return { items: [] }
    warn('outbox.json unreadable, refusing to overwrite')
    throw new Error('could not read outbox.json', { cause: error })
  }
  let parsed
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
  } catch { /* handled below, without logging a snippet of private JSON */ }
  const version = parsed?.schemaVersion ?? 0
  if (!Number.isSafeInteger(version) || version < 0 || version > OUTBOX_SCHEMA_VERSION) {
    warn('unsupported outbox.json schema, refusing to overwrite')
    throw new Error('unsupported outbox.json schema')
  }
  const rows = Array.isArray(parsed?.items) ? parsed.items : []
  const counts = new Map()
  for (const row of rows) counts.set(row?.id, (counts.get(row?.id) ?? 0) + 1)
  const items = []
  let invalid = 0
  for (const row of rows) {
    const item = counts.get(row?.id) === 1 ? normalizeOutboxItem(row, version) : undefined
    if (item === undefined) invalid++
    else if (item !== null) items.push(item)
  }
  const corrupt = !Array.isArray(parsed?.items) || invalid > 0
  if (corrupt) {
    // Keep the exact bytes, including malformed UTF-8. If preservation fails,
    // abort before any migration, enqueue, flush or drop can replace the source.
    const backup = `${file}.corrupt-${randomUUID()}`
    try {
      fs.writeFileSync(backup, raw, { flag: 'wx', mode: 0o600, flush: true })
    } catch (error) {
      warn('corrupt outbox.json: backup failed, refusing to overwrite')
      throw new Error('could not preserve corrupt outbox.json', { cause: error })
    }
    warn(`corrupt outbox.json: original saved as ${path.basename(backup)}, recovered ${items.length} row(s), invalid ${invalid}`)
  }
  const store = { schemaVersion: OUTBOX_SCHEMA_VERSION, items }
  if (corrupt || version < OUTBOX_SCHEMA_VERSION) persistOutboxFile(file, store, { warn })
  return store
}

/**
 * Should the local routing policy stop using this stored token?
 *
 * Only items that actually carry a token are affected; the age is measured from
 * when it was queued, which is a slightly conservative stand-in for when the
 * inbound message arrived (the reply is written seconds later, never earlier).
 *
 * @param {{ contextToken?: string, createdAt?: number }} item
 * @param {number} at
 */
export function tokenExpired(item, at = Date.now()) {
  if (typeof item?.contextToken !== 'string' || item.contextToken === '') return false
  const born = Number(item.createdAt ?? 0)
  if (!Number.isFinite(born) || born <= 0) return false
  return at - born >= CONTEXT_TOKEN_TTL_MS
}

/** @param {number} attempts */
export function retryDelayMs(attempts) {
  const delay = BASE_RETRY_MS * 2 ** Math.max(0, attempts - 1)
  return Math.min(MAX_RETRY_MS, delay)
}

/**
 * A durable outbox bound to one state root.
 *
 * @param {object} options
 * @param {string} options.stateRoot
 * @param {(accountId: string) => { send: (message: any) => Promise<void> } | undefined} options.transportFor
 * @param {(message: string) => void} [options.warn]
 * @param {(message: string) => void} [options.log]
 * @param {() => number} [options.now]
 */
export function createOutbox({ stateRoot, transportFor, warn = () => {}, log = () => {}, now = () => Date.now() }) {
  /** @param {{ items: any[] }} store */
  const file = outboxFile(stateRoot)
  const save = (store) => persistOutboxFile(file, { schemaVersion: OUTBOX_SCHEMA_VERSION, ...store }, { warn })

  /**
   * Persist one undelivered text. Returns the item id.
   *
   * `segments` lets the sender preserve the exact messages that still need to
   * go out. `text` remains the human-readable full body and is also the legacy
   * one-segment input. The queue-time message cap is persisted so retries and
   * restarts keep the same boundary even if live configuration later changes.
   *
   * @param {{ accountId: string, conversationId: string, text?: string, segments?: string[], contextToken?: string, maxMessageLength?: number, deliveryUncertain?: boolean, failure?: ReturnType<typeof sendFailure> }} entry
   */
  const enqueue = (entry) => {
    if (![entry.accountId, entry.conversationId].every(value => typeof value === 'string' && value.length)) {
      throw new TypeError('outbox entry requires an account and conversation')
    }
    let sourceSegments
    if (Array.isArray(entry.segments) && entry.segments.length > 0 && entry.segments.every((segment) => typeof segment === 'string')) {
      sourceSegments = [...entry.segments]
    } else if (typeof entry.text === 'string') {
      sourceSegments = [entry.text]
    } else {
      throw new TypeError('outbox entry needs text or non-empty string segments')
    }
    const maxMessageLength = normalizeMaxMessageLength(entry.maxMessageLength)
    const segments = splitSegments(sourceSegments, maxMessageLength)
    if (segments.length === 0) throw new TypeError('outbox entry did not contain any text')
    const store = readOutbox(stateRoot, { warn })
    const at = now()
    const item = {
      id: randomUUID(),
      accountId: entry.accountId,
      conversationId: entry.conversationId,
      text: typeof entry.text === 'string' ? entry.text : segments.join(''),
      segments,
      nextSegment: 0,
      maxMessageLength,
      ...(typeof entry.contextToken === 'string' ? { contextToken: entry.contextToken } : {}),
      createdAt: at,
      attempts: 0,
      ...(entry.deliveryUncertain === true ? { deliveryUncertain: true } : {}),
      ...(entry.failure?.prepareFailed ? { manualOnly: true } : {}),
      notBefore: at,
      lastError: entry.failure?.reason ?? (entry.deliveryUncertain === true ? 'delivery uncertain' : ''),
    }
    store.items.push(item)
    // Oldest first: the newest message is the one the user is waiting on.
    if (store.items.length > MAX_ITEMS) {
      store.items.splice(0, store.items.length - MAX_ITEMS)
      warn('outbox: capacity reached, oldest pending messages evicted')
    }
    save(store)
    log(`outbox: queued ${store.items.length} pending message(s)`)
    return item.id
  }

  // Merge only the attempted entry into the latest durable queue. Never put
  // back an entry dropped (or evicted by MAX_ITEMS) while its send was pending.
  const updateItem = (id, mutate) => {
    const store = readOutbox(stateRoot, { warn })
    const item = store.items.find((entry) => entry.id === id)
    if (item === undefined) return false
    mutate(item)
    save(store)
    return true
  }

  const freshItem = (id) => readOutbox(stateRoot, { warn }).items.find((entry) => entry.id === id)

  const withoutExpiredToken = (id) => {
    const item = freshItem(id)
    if (item === undefined || !tokenExpired(item, now())) return item
    updateItem(id, (current) => {
      delete current.contextToken
    })
    return freshItem(id)
  }

  // Direct sends and retries share the same per-chat critical section. Include
  // the pending check, the whole multipart send and its durable suffix write.
  const sending = new Map()
  const serialize = (accountId, conversationId, task) => {
    const key = JSON.stringify([accountId, conversationId])
    const previous = sending.get(key) ?? Promise.resolve()
    const result = previous.then(() => task(), () => task())
    const release = () => { if (sending.get(key) === result) sending.delete(key) }
    sending.set(key, result)
    result.then(release, release)
    return result
  }
  const hasPending = (accountId, conversationId) => pending().some(item => {
    if (item.accountId !== accountId || item.conversationId !== conversationId) return false
    if (!parked(item)) return true
    // A manual retry may have reserved this row but still be waiting for an
    // earlier timer pass. Don't let a new reply jump that explicit request.
    for (const pass of passes.values()) {
      const slot = pass.slots.get(item.id)
      if (pass.force && slot && !slot.outcome) return true
    }
    return false
  })

  let stopped = false
  const attempt = async (id, slot, force) => {
    let item = freshItem(id)
    if (item === undefined) return
    if (!force && parked(item)) return
    if (!force && Number(item.notBefore ?? 0) > now()) {
      return 'blocked'
    }
    item = withoutExpiredToken(id)
    const transport = transportFor(item.accountId)
    if (transport === undefined) {
      updateItem(id, (current) => { current.lastError = 'no live transport' })
      slot.outcome = 'unavailable'
      return 'blocked'
    }

    // Until success is durably recorded, a request already waiting behind
    // this pass must not replay a segment (even if the progress write throws).
    slot.outcome = 'interrupted'
    while (item !== undefined) {
      if (stopped || transportFor(item.accountId) !== transport) break
      const index = item.nextSegment
      const marker = sendMarker(file, id, index)
      try {
        fs.writeFileSync(marker, '', { mode: 0o600, flag: 'wx', flush: true })
      } catch (error) {
        if (error.code !== 'EEXIST') {
          warn('outbox: unable to record pending send, request not started')
          throw new Error('could not record pending outbox send', { cause: error })
        }
        updateItem(id, current => {
          current.deliveryUncertain = true
          current.lastError = 'interrupted send, manual retry required'
        })
        warn('outbox: previous send interrupted, delivery uncertain, manual retry required')
        fs.unlinkSync(marker)
        // Even a forced pass that first detects the interruption must not
        // guess whether a manual attempt in another process just succeeded.
        slot.parked = true
        slot.outcome = 'failed'
        break
      }
      try {
        await transport.send({
          conversationId: item.conversationId,
          type: 'text',
          text: item.segments[index],
          contextToken: item.contextToken,
        })
      } catch (error) {
        const failure = sendFailure(error)
        const failedAt = now()
        updateItem(id, (current) => {
          current.attempts = Number(current.attempts ?? 0) + 1
          if (failure.uncertain) current.deliveryUncertain = true
          if (failure.prepareFailed) current.manualOnly = true
          current.lastError = failure.reason
          current.notBefore = failedAt + retryDelayMs(current.attempts)
          slot.parked = parked(current)
        })
        fs.unlinkSync(marker)
        const action = slot.parked ? 'manual retry required' : 'retry deferred'
        warn(`outbox: ${failure.reason}, segment ${index + 1}/${item.segments.length}, ${action}`)
        slot.outcome = 'failed'
        break
      }

      if (index === item.segments.length - 1) {
        drop(id)
        fs.unlinkSync(marker)
        slot.outcome = 'sent'
        break
      }
      const saved = updateItem(id, (current) => {
        if (current.nextSegment === index) current.nextSegment = index + 1
        delete current.deliveryUncertain
        delete current.manualOnly
        current.lastError = ''
      })
      fs.unlinkSync(marker)
      // A drop during send must stop the suffix. Otherwise re-read progress,
      // token age and transport before sending another segment (#109).
      if (!saved) break
      item = withoutExpiredToken(id)
    }
    return slot.outcome === 'sent' || slot.parked ? undefined : 'blocked'
  }

  // A slot is shared only by overlapping requests that saw the same queue row.
  // Record the outcome once, even if a timer pass and a scoped retry both saw it.
  const runFlush = async ({ rows, matches, force }) => {
    const blocked = new Set()
    for (const { id, accountId, conversationId, chat, slot } of rows) {
      if (blocked.has(chat)) continue
      if (slot.outcome) {
        if (slot.outcome !== 'sent' && !slot.parked) blocked.add(chat)
        continue
      }
      const outcome = await serialize(accountId, conversationId, () => attempt(id, slot, force))
      if (outcome === 'blocked') blocked.add(chat)
    }

    const result = { sent: 0, failed: 0, remaining: readOutbox(stateRoot, { warn }).items.filter(matches).length }
    for (const { slot: { outcome } } of rows) {
      if (outcome === 'sent' || outcome === 'failed') result[outcome]++
      else if (outcome === 'unavailable' && force) result.unavailable = (result.unavailable ?? 0) + 1
    }
    if (result.sent > 0) log(`outbox: API accepted ${result.sent} queued message(s), ${result.remaining} still waiting`)
    return result
  }

  // Identical requests coalesce. Different scopes or retry policies get their
  // own serialized pass and counts. Skipping a parked row on a timer leaves its
  // slot untouched, so an overlapping manual request can actually recover it.
  const passes = new Map()
  let tail = Promise.resolve()
  /**
   * @param {{ force?: boolean, accountId?: string, conversationId?: string }} [options]
   * Pass both IDs to limit reads for delivery, retries and counts to one chat.
   * Force includes parked rows and bypasses backoff for this pass only.
   */
  const flush = (options = {}) => {
    const { accountId, conversationId } = options
    const scoped = 'accountId' in options || 'conversationId' in options
    if (scoped && ![accountId, conversationId].every((id) => typeof id === 'string' && id.length > 0)) {
      return Promise.reject(new TypeError('scoped outbox retry requires both accountId and conversationId'))
    }
    const force = options.force === true
    const key = JSON.stringify([force, accountId, conversationId])
    if (passes.has(key)) return passes.get(key).promise
    const matches = (item) => !scoped || (item.accountId === accountId && item.conversationId === conversationId)
    let items
    try {
      items = readOutbox(stateRoot, { warn }).items.filter(matches)
    } catch (error) {
      return Promise.reject(error)
    }
    const slots = new Map()
    const rows = items.map(({ id, accountId, conversationId }) => {
      let slot
      for (const pass of passes.values()) {
        slot = pass.slots.get(id)
        if (slot) break
      }
      slot ??= {}
      slots.set(id, slot)
      return { id, accountId, conversationId, chat: JSON.stringify([accountId, conversationId]), slot }
    })
    const promise = tail.then(() => runFlush({ rows, matches, force })).finally(() => passes.delete(key))
    passes.set(key, { slots, promise, force })
    tail = promise.catch(() => {})
    return promise
  }

  /** @returns {any[]} the parked items, oldest first */
  const pending = () => readOutbox(stateRoot, { warn }).items

  /** Drop one item (the card's 「丢弃」). */
  const drop = (id) => {
    const store = readOutbox(stateRoot, { warn })
    const before = store.items.length
    store.items = store.items.filter((item) => item.id !== id)
    if (store.items.length !== before) save(store)
    return store.items.length !== before
  }

  let timer
  const start = () => {
    stopped = false
    timer = setInterval(() => {
      void flush().catch(() => warn('outbox flush failed, check queue and transport availability'))
    }, FLUSH_INTERVAL_MS)
    timer.unref?.()
  }
  const stop = () => {
    stopped = true
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
  }

  return { enqueue, flush, pending, drop, start, stop, serialize, hasPending }
}

