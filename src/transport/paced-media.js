/**
 * The vendor's sendWeixinMediaFile combines upload, caption and attachment.
 * Use its individual steps so stop() and the account gate apply before each
 * sendmessage, including after a slow upload. Keep validation and MIME routing
 * shared with the regular media path.
 */
import { OutboundMediaError, resolveOutboundMedia } from '../media/outbound.js'
import { uploadFileAttachmentToWeixin, uploadFileToWeixin, uploadVideoToWeixin } from '../../vendor/openclaw-weixin/cdn/upload.js'
import { sendFileMessageWeixin, sendImageMessageWeixin, sendMessageWeixin, sendVideoMessageWeixin } from '../../vendor/openclaw-weixin/messaging/send.js'

export { mediaSendOptions } from '../media/outbound.js'

const routes = {
  file: [uploadFileAttachmentToWeixin, sendFileMessageWeixin],
  image: [uploadFileToWeixin, sendImageMessageWeixin],
  video: [uploadVideoToWeixin, sendVideoMessageWeixin],
}

export async function sendPacedMedia(params, post, signal) {
  const { to, text, contextToken, cdnBaseUrl, opts } = params
  const sendOpts = { ...opts, contextToken }
  let attachment
  let kind
  const prepare = async () => {
    const file = await resolveOutboundMedia(params)
    signal.throwIfAborted()
    if (!file.ok) throw new OutboundMediaError(file.status, 'invalid-file')
    kind = file.kind
    const [upload, send] = routes[kind]
    const uploaded = await upload({
      filePath: file.path, fileName: file.name, toUserId: to, cdnBaseUrl,
      opts: { baseUrl: opts.baseUrl, token: opts.token },
    })
    attachment = () => send({
      to, uploaded, opts: sendOpts, filePath: file.path, fileName: file.name, mediaMime: file.mime,
    })
  }
  try {
    if (text) await post(() => sendMessageWeixin({ to, text, opts: sendOpts }), prepare)
    const result = await post(() => attachment(), text ? undefined : prepare)
    return { kind, ...result }
  } catch (error) {
    if (signal.aborted || error instanceof OutboundMediaError) throw error
    // sendFailure uses this metadata to keep an unanswered POST distinct
    // from a definite rejection, even if a text fallback later succeeds.
    if (error?.deliveryUncertain || error?.sendOutcome) throw error
    throw new OutboundMediaError(`upload/send failed: ${String(error?.message ?? error)}`, 'send-failed')
  }
}
