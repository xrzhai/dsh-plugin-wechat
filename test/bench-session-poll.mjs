// From the repository root, run each mode in a separate Node 24 process:
// node --expose-gc test/bench-session-poll.mjs baseline
// node --expose-gc test/bench-session-poll.mjs current
import './isolate-host-state.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { registerHooks } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'

process.env.DSH_HOME = process.env.HOME + '/.dsh'
const baseline = 'd0c0ad0adb6b5ec70159ad9c48e763b64e0ac89e'
const mode = process.argv[2]
assert.ok(['baseline', 'current'].includes(mode) && global.gc, 'Pass --expose-gc and baseline or current')
if (mode === 'baseline') {
  // Read the original bridge and reader without changing the checkout.
  const sources = new Map(['agent-bridge.js', 'session-reader.js'].map(file => [
    new URL('../src/' + file, import.meta.url).href,
    execFileSync('git', ['show', baseline + ':src/' + file], { encoding: 'utf8' }),
  ]))
  registerHooks({ load(url, context, next) {
    return sources.has(url) ? { format: 'module', shortCircuit: true, source: sources.get(url) } : next(url, context)
  } })
}
const { AgentBridge } = await import('../src/agent-bridge.js')
const sessionCount = 16, turns = 3000, passes = 120
const sessions = new Map()
let snapshots = 0, rows = 0
function append(events) {
  const turn = events.length / 4
  const push = (type, data) => events.push({ seq: events.length, type, data })
  push('turn/start', { turn })
  push('user/message', { id: 'm' + turn, source: { kind: 'user' } })
  push('assistant/message', { message: { content: [{ type: 'text', text: 'result ' + turn }] } })
  push('turn/end', { turn, reason: { kind: 'completed' } })
}
for (let i = 0; i < sessionCount; i++) {
  const id = 'topic-' + i, events = []
  for (let j = 0; j < turns; j++) append(events)
  // Simulate a cached full snapshot, materializing a range only on demand.
  sessions.set(id, { events, session: {
    id, get seq() { return events.length },
    snapshotEvents(from = 0, to = events.length) {
      snapshots++
      rows += to - from
      return from === 0 && to === events.length ? events : events.slice(from, to)
    },
  } })
}
const options = {
  ctx: { get: name => name === 'agents' ? sessions : undefined },
  lines: { active: id => id, list: id => [{ sessionId: id, lastDeliveredSeq: turns * 4 - 1 }] },
}
async function attach(bridge) {
  for (const id of sessions.keys()) await bridge.attach(id)
}
const idle = new AgentBridge({ ...options, spontaneousPollMs: 60_000 })
await attach(idle)
for (let i = 0; i < 10; i++) await idle.testPollSpontaneous()
snapshots = rows = 0
global.gc()
const heap = process.memoryUsage().heapUsed
let peak = heap
for (let i = 0; i < passes; i++) {
  await idle.testPollSpontaneous()
  peak = Math.max(peak, process.memoryUsage().heapUsed)
}
global.gc()
const retained = process.memoryUsage().heapUsed
const idleStats = {
  passes, snapshots, snapshotRows: rows,
  heapStart: heap, sampledPeak: peak, peakDelta: peak - heap, retainedDelta: retained - heap,
}
// Windows process CPU counters can round a short sample to zero. Repeat
// identical idle passes for at least half a second and normalize per pass.
const cpuStart = process.cpuUsage()
const until = performance.now() + 500
let cpuPasses = 0
do {
  for (let i = 0; i < passes; i++) await idle.testPollSpontaneous()
  cpuPasses += passes
} while (performance.now() < until)
const usage = process.cpuUsage(cpuStart)
idleStats.cpuPasses = cpuPasses
idleStats.cpuMsPerPoll = (usage.user + usage.system) / 1000 / cpuPasses
await idle.dispose()

// Sample all phases of the real 1500 ms timer, measuring from append to
// callback. No network, no filesystem checkpoint cost, no model time.
const latencies = [], appended = new Map()
const live = new AgentBridge({ ...options, onSpontaneousReply: ({ sessionId }) => {
  latencies.push(performance.now() - appended.get(sessionId))
} })
await attach(live)
snapshots = rows = 0
const start = performance.now()
let index = 0
for (const [id, row] of sessions) {
  await delay(Math.max(0, start + (++index - 0.5) * live.spontaneousPollMs / sessionCount - performance.now()))
  appended.set(id, performance.now())
  append(row.events)
}
await delay(Math.max(0, start + live.spontaneousPollMs * 1.5 - performance.now()))
await live.dispose()
assert.equal(latencies.length, sessionCount)
latencies.sort((a, b) => a - b)
const percentile = p => latencies[Math.ceil(p * latencies.length) - 1]
console.log(JSON.stringify({
  mode, node: process.version, sessionCount, eventsPerSession: turns * 4, idle: idleStats,
  active: { samples: latencies.length, pollMs: live.spontaneousPollMs, snapshots, snapshotRows: rows,
    p50Ms: percentile(0.5), p95Ms: percentile(0.95) },
}, null, 2))
