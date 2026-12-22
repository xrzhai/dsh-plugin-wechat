// DSH sessions have an append-only log. seq is the next offset, including
// inherited events. Older adapters may only expose a full snapshot.
export function sessionHead(session) {
  const seq = session?.seq
  if (Number.isSafeInteger(seq) && seq >= 0) return seq - 1
}

export function lastEventSeq(session) {
  return sessionHead(session) ?? session?.snapshotEvents?.()?.at(-1)?.seq ?? -1
}

function withTurnStart(session, from, events) {
  // Metadata between two complete turns needs no context.
  const first = events.find(e => e.type === 'turn/start' || e.type === 'turn/end' || e.type === 'user/message')
  if (!first || first.type === 'turn/start') return events
  for (let size = 16; ; size *= 2) {
    const start = Math.max(0, from - size)
    const prefix = session.snapshotEvents(start, from)
    // Some hosts implement only the lower bound. Don't duplicate the tail.
    const end = Math.min(prefix.length, from - start)
    for (let i = end - 1; i >= 0; i--) {
      if (prefix[i].type === 'turn/end') return events
      if (prefix[i].type === 'turn/start') return prefix.slice(i, end).concat(events)
    }
    if (!start) return events
  }
}

// A delivery cursor usually points at turn/end. A direct submission or a
// first attachment can land inside a running turn, so preserve the preceding
// turn/start and inputs for claim, cancellation and supersession checks.
export function sessionTail(session, afterSeq) {
  const head = sessionHead(session)
  if (head !== undefined && head <= afterSeq) return []
  const from = Math.max(0, afterSeq + 1)
  const events = head === undefined
    ? session?.snapshotEvents?.() ?? []
    : session.snapshotEvents?.(from) ?? []
  if (!events.length || from === 0) return events
  if (head !== undefined && events[0].seq === from) return withTurnStart(session, from, events)

  // Also handles hosts that ignore the range arguments, and non-contiguous
  // (but ordered) synthetic sequences. Never copy the delivered prefix.
  if (events.at(-1).seq <= afterSeq) return []
  let low = 0, high = events.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (events[mid].seq <= afterSeq) low = mid + 1
    else high = mid
  }
  if (events[low].type !== 'turn/start') {
    while (low > 0 && events[low - 1].type !== 'turn/end') {
      if (events[--low].type === 'turn/start') break
    }
  }
  return low ? events.slice(low) : events
}
