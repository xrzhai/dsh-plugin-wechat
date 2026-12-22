// Freeze both boundaries at attach. A fresh reply held up by a failed send
// must not expire on the next poll, nor may live turns enter this replay.
export const REMINDER_GRACE_MS = 60 * 60 * 1000

// DSH packages/schedule/schedule/src/domain.ts, renderRecurringReminderBatchFraming.
// One-shot, manual runs and task edits also use source.kind = schedule. Only
// the host's recurring batch carries this envelope. Never match reply prose.
// The middle instruction changed between the fixed-rate and calendar hosts.
const BATCH = /^\[SCHEDULE REMINDER BATCH\]\n[^\r\n]+\nreminders_json: (.+)$/

// These producers append user-role context alongside the scheduled input.
// Neither the producer nor the form alone proves that a message is context.
const HOST_CONTEXT_FORMS = new Map([
  ['time-context', 'snapshot'],
  ['runtime-context', 'snapshot'],
  ['skill-catalog', 'catalog'],
  ['agent-instructions', 'instructions'],
])

function appendedHostContext(event) {
  const source = event.data?.source
  return event.surfaceOp === 'append' && typeof source?.form === 'string'
    && HOST_CONTEXT_FORMS.get(source.kind) === source.form
}

function expiredBatch(message, cutoff) {
  if (message?.source?.kind !== 'schedule' || message.source.form === 'relay'
    || !Array.isArray(message.content) || message.content.length !== 1) return false
  const block = message.content[0]
  if (block?.type !== 'text' || typeof block.text !== 'string') return false
  const payload = BATCH.exec(block.text)?.[1]
  if (!payload) return false
  try {
    const reminders = JSON.parse(payload)
    return Array.isArray(reminders) && reminders.length > 0 && reminders.every(item => {
      if (typeof item?.schedule_id !== 'string' || !item.schedule_id.trim()
        || typeof item.reminder_prompt !== 'string' || !item.reminder_prompt.trim()
        || typeof item.occurrence_at !== 'string') return false
      const time = Date.parse(item.occurrence_at)
      const utc = item.occurrence_at.replace(/(:\d{2})Z$/, '$1.000Z')
      return time > 0 && time < cutoff && new Date(time).toISOString() === utc
    })
  } catch {
    return false
  }
}

export function expiredReminderTurn(events, replay) {
  const end = events.at(-1)
  if (!replay || events[0]?.type !== 'turn/start' || !Number.isSafeInteger(end.seq) || end.seq > replay.through
    || events[0].data?.turn !== end.data?.turn
    || !Number.isSafeInteger(end.time) || end.time < 1e12 || end.time >= replay.cutoff) return false
  let scheduled = false
  for (const event of events) {
    if (!scheduled && (event.type === 'assistant/message' || event.type === 'tool/call')) return false
    if (event.type !== 'user/message') continue
    if (event.data?.role !== undefined && event.data.role !== 'user') return false
    if (scheduled && appendedHostContext(event)) continue
    if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return false
    if (!expiredBatch(event.data, replay.cutoff)) return false
    scheduled = true
  }
  return scheduled
}
