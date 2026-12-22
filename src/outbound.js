// Outbound delivery: the part of the plugin that gets text and files out of the
// process and onto Weixin.
//
// These functions used to sit at the bottom of src/index.js, next to 2000 lines
// of wiring they have nothing to do with. The dependencies they used to reach
// for through module-scope `let`s (outbox and logger) are
// injected once at setup through configureOutbound.
import { sendFailure } from './message/outbox.js'
import { channelFor } from './channel.js'
import { chunkText } from './message/chunker.js'
import { markdownToPlainText, resolveMarkdownMode } from './message/markdown.js'
import { planRichContent, writeSnippets } from './message/rich-content.js'
import { createTranslator } from './i18n.js'

/** Wired in setup; every field defaults so a test can exercise one sender. */
const runtime = {
  outbox: undefined,
  // Where long code blocks are written before they are sent as attachments.
  snippetsDir: '',
  warn: () => {},
  log: () => {},
}

/** Hand the send path its outbox, snippet directory and logger. */
export function configureOutbound(deps = {}) {
  if ('outbox' in deps) runtime.outbox = deps.outbox
  if ('snippetsDir' in deps) runtime.snippetsDir = deps.snippetsDir
  if (typeof deps.log === 'function') runtime.log = deps.log
  if (typeof deps.warn === 'function') runtime.warn = deps.warn
}

/**
 * Send one outbound text body, filtered and then split to fit Weixin.
 *
 * Order matters: the reply is converted to plain text *before* it is chunked,
 * because the filter changes the length (stripping `**`/`#####`/image markup)
 * and every chunk must be measured against the converted text. Chunking first
 * would both ship markdown markers and risk an over-length message.
 *
 * @param {ILinkTransport} transport
 * @param {{ maxMessageLength: number, markdownMode?: 'strip'|'off', richContent?: boolean, codeFileThreshold?: number }} config
 * @param {{ conversationId: string, text: string, contextToken?: string, durable?: boolean, queueReceipt?: boolean, source?: string, prepareMedia?: Function, canSend?: () => boolean }} message
 *   `durable: false` marks a transient note (progress, timeout notice): if it
 *   fails it is dropped, never queued. Everything else defaults to durable.
 * @returns {Promise<{status:'accepted'|'queued'|'uncertain'|'failed'|'skipped', acceptedChunks:number, queueId?:string}>}
 *   Acceptance is by the API only. A queue id transfers ownership to the
 *   outbox, including for uncertain sends. Failure to persist still rejects.
 */
export async function sendChunked(transport, config, message) {
  const { outbox, warn, log, snippetsDir } = runtime
  const result = { status: 'skipped', acceptedChunks: 0 }
  const source = message.source ?? 'reply'
  if (/^\[SILENT\]$/i.test((message.text ?? '').trim())) return result

  const send = async () => {
    if (message.canSend && !message.canSend()) throw new Error('the originating account became unavailable for the reply')
    // /outbox remains usable even when the queue cannot be read or drained.
    const waiting = !message.queueReceipt && outbox?.hasPending?.(transport.accountId, message.conversationId)
    if (waiting && message.durable === false) return
    // Perform the media step under the same lock, before text. If the chat
    // already has a backlog, keep file references in the queued text instead.
    const media = await message.prepareMedia?.(waiting)
    if (media?.sent.length) result.status = 'accepted'
    if (media?.uncertain) result.mediaUncertain = true
    const body = media ? { ...message, text: media.text } : message
    await sendBody(transport, config, body, { outbox, warn, snippetsDir, waiting, result })
    if (result.mediaUncertain) result.status = 'uncertain'
  }
  try {
    if (outbox?.serialize) await outbox.serialize(transport.accountId, message.conversationId, send)
    else await send()
  } catch (error) {
    result.status = result.status === 'uncertain' || result.mediaUncertain ? 'uncertain' : 'failed'
    warn(`${source}: ${result.status}, not queued, acceptedChunks=${result.acceptedChunks}`)
    throw Object.assign(new Error(error?.message ?? 'outbound failure', { cause: error }), { outcome: result })
  }
  const status = result.status === 'accepted' ? 'API accepted' : result.status
  log(`${source}: ${status}${result.queueId ? ', persisted' : ''}, acceptedChunks=${result.acceptedChunks}`)
  return result
}

async function sendBody(transport, config, message, delivery) {
  // Rich replies (C17). Weixin has one body kind — plain text — so the useful
  // move is not to "support Markdown" but to stop losing what Markdown carried:
  // a long code block becomes a real file attachment (indentation, language and
  // line count intact) and a table becomes column-aligned text. Short snippets
  // stay inline; a two-line example reads better in the bubble.
  const plan = config.richContent === false
    ? { text: message.text ?? '', files: [] }
    : planRichContent(message.text ?? '', { codeFileChars: config.codeFileThreshold })
  const text = markdownToPlainText(plan.text, resolveMarkdownMode(config))
  const chunks = chunkText(text, config.maxMessageLength)
  const sent = await sendTextChunks(transport, config, message, chunks, delivery, plan.files)
  if (sent && plan.files.length > 0) {
    const failed = await sendSnippets(transport, message, plan.files, config, delivery)
    if (failed.length > 0) {
      const fallback = snippetFallback(config, failed)
      await sendTextChunks(transport, config, message, chunkText(fallback, config.maxMessageLength), delivery)
    }
  }
}

/** Inline original code without applying Markdown or table conversion. */
function snippetFallback(config, files) {
  const t = createTranslator(config.locale).t
  return files.map((file) => `\n\n${t('notice.snippetFallback', { name: file.name })}\n${file.body}`).join('')
}

/** Send exact chunks and persist only the unsent suffix, including code fallback. */
async function sendTextChunks(transport, config, message, chunks, delivery, pendingFiles = []) {
  const { outbox, warn, waiting, result } = delivery
  let index = 0
  let failure
  if (!waiting) {
    for (; index < chunks.length; index++) {
      try {
        await channelFor(transport).sendText({
          conversationId: message.conversationId, text: chunks[index], contextToken: message.contextToken,
        })
        result.acceptedChunks++
        result.status = 'accepted'
      } catch (error) {
        failure = sendFailure(error)
        result.status = failure.uncertain ? 'uncertain' : 'failed'
        if (message.durable === false) {
          warn(`ephemeral send ${result.status} (${failure.reason}), dropped unsent suffix`)
          return false
        }
        if (!outbox) throw error
        break
      }
    }
    if (!failure) return true
  }

  const segments = chunks.slice(index)
  if (pendingFiles.length) {
    segments.push(...chunkText(snippetFallback(config, pendingFiles), config.maxMessageLength))
  }
  if (!segments.length) return false
  result.queueId = outbox.enqueue({
    accountId: transport.accountId,
    conversationId: message.conversationId,
    text: segments.join(''),
    segments,
    failure,
    deliveryUncertain: failure?.uncertain === true,
    contextToken: message.contextToken,
    maxMessageLength: config.maxMessageLength,
  })
  result.status = failure?.uncertain ? 'uncertain' : 'queued'
  if (failure) {
    result.manualOnly = failure.uncertain || failure.prepareFailed
    const action = result.manualOnly ? 'manual retry required' : 'queued for retry'
    warn(`send ${result.status} (${failure.reason}), ${action}, ${segments.length} pending chunk(s)`)
  }
  return false
}

/**
 * Attach the snippet files a rich reply planned.
 *
 * Return failed files so their unmodified bodies can be sent as text instead.
 */
async function sendSnippets(transport, message, files, config, { snippetsDir: dir, warn, result }) {
  const channel = channelFor(transport)
  if (channel === undefined || channel.capabilities?.media !== true) return files
  if (dir === '') {
    warn('rich reply produced snippet files but no snippet directory is configured')
    return files
  }
  const { written } = writeSnippets(files, dir, { warn })
  const byName = new Map(written.map((file) => [file.name, file]))
  const failed = []
  for (const file of files) {
    const output = byName.get(file.name)
    if (output === undefined) {
      failed.push(file)
      continue
    }
    try {
      await channel.sendMedia({
        conversationId: message.conversationId,
        filePath: output.path,
        maxBytes: config.maxMediaBytes,
        allowedDirs: config.allowedMediaDirs,
        text: '',
        contextToken: message.contextToken,
      })
    } catch (error) {
      const failure = sendFailure(error)
      if (failure.uncertain) result.mediaUncertain = true
      warn(`snippet send: ${failure.reason}, falling back to text`)
      failed.push(file)
    }
  }
  return failed
}

