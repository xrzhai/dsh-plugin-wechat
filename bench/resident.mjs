// node bench/resident.mjs [rounds] [--include-previous] [full oversized ...]
// Synthetic storage benchmark. Each cell runs in a fresh process using the
// same Node executable and isolated network/state harness as the test suite.
import '../test/isolate-host-state.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const baseline = 'd0c0ad0adb6b5ec70159ad9c48e763b64e0ac89e'
const previous = 'd5698b2e12798c98cfa383ce73241ce60242afba'
const project = fileURLToPath(new URL('../', import.meta.url))
const root = process.env.DSH_WEIXIN_STATE_DIR
process.env.DSH_HOME = path.join(process.env.HOME, '.dsh')
fs.mkdirSync(process.env.DSH_HOME)
const counts = { idle: 50, resident: 100000, fresh: 256, full: 1024, pressure: 128, oversized: 64 }
const mib = 1024 * 1024
const round = n => Number(n.toFixed(3))
const percentile = (sorted, p) => sorted[Math.ceil(sorted.length * p) - 1]
const id = i => String(1800000000000000000n + BigInt(i))

// Count calls at the fs API boundary, including ENOENT probes. Exclude
// fixture setup, module loading, recovery checks and explicit GC from timings.
function instrument(count, ledger) {
  const io = { writeBytes: 0, missingReads: 0, ledgerRenameErrors: 0, ledgerRenameRetries: 0, deniedMessages: 0 }
  const costs = {}
  if (count) costs.retryGap = new Float64Array(count)
  const renameErrors = {}
  let index = 0
  let failedIndex
  let deniedAt
  let nested = false
  for (const op of ['readFile', 'writeFile', 'open', 'close', 'stat', 'mkdir', 'chmod', 'fsync', 'rename', 'unlink']) {
    io[op] = 0
    const times = count ? new Float64Array(count) : null
    if (times) costs[op] = times
    const original = fs[op + 'Sync']
    fs[op + 'Sync'] = (...args) => {
      if (nested) return original(...args)
      io[op]++
      if (op === 'writeFile') io.writeBytes += Buffer.byteLength(args[1])
      const replacingLedger = op === 'rename' && args[1] === ledger
      if (replacingLedger && failedIndex === index) io.ledgerRenameRetries++
      const start = times ? performance.now() : 0
      // Interval between a denied rename and the next pending-record read
      // for this message. Includes error cleanup, timer and scheduling.
      if (op === 'readFile' && failedIndex === index && deniedAt !== undefined) {
        costs.retryGap[index] += start - deniedAt
        deniedAt = undefined
      }
      nested = true
      try {
        return original(...args)
      } catch (error) {
        if (op === 'readFile' && error.code === 'ENOENT') io.missingReads++
        if (replacingLedger) {
          if (failedIndex !== index) io.deniedMessages++
          failedIndex = index
          deniedAt = performance.now()
          io.ledgerRenameErrors++
          const code = error.code + '/' + error.errno
          renameErrors[code] = (renameErrors[code] ?? 0) + 1
        }
        throw error
      } finally {
        nested = false
        if (times) times[index] += performance.now() - start
      }
    }
  }
  // Attribute the same messages around the p95. Residual includes JS, JSON,
  // GC and instrumentation. These are means in the 94th–96th percentile band.
  function nearP95ms(timings) {
    const ranks = Array.from(timings.keys()).sort((a, b) => timings[a] - timings[b])
    const band = ranks.slice(Math.floor(count * 0.94), Math.ceil(count * 0.96))
    const mean = values => band.reduce((sum, i) => sum + values[i], 0) / band.length
    const result = { total: round(mean(timings) / 1000) }
    let residual = result.total
    for (const [key, times] of Object.entries(costs)) {
      result[key] = round(mean(times))
      residual -= result[key]
    }
    return { ...result, residual: round(residual) }
  }
  return { io, renameErrors, nearP95ms, begin: i => { index = i } }
}

async function measure(source, scenario) {
  const { readTextFileCached } = await import(pathToFileURL(path.join(source, 'atomic.js')))
  const { createInboundPendingStore, InboundPendingError } = await import(pathToFileURL(path.join(source, 'message/inbound-pending.js')))
  let warnings = 0
  let firstWarning
  const options = {
    accountId: 'fixture',
    syncBufPath: path.join(root, 'accounts', 'fixture.sync.json'),
    warn: line => { warnings++; firstWarning ??= line },
  }
  const store = createInboundPendingStore(options)
  const ledger = path.join(store.dir, 'completed.json')
  const history = scenario === 'fresh' ? 0 : 4096
  fs.mkdirSync(store.dir, { recursive: true })
  fs.writeFileSync(ledger, JSON.stringify({ schemaVersion: 1, ids: Array.from({ length: history }, (_, i) => id(i)) }))
  assert.deepEqual(store.recover(), { queued: [], unresolved: 0 })
  const config = path.join(root, 'config.json')
  const registry = path.join(root, 'accounts-registry.json')
  fs.writeFileSync(config, '{"allowedSenders":["sender"]}')
  fs.writeFileSync(registry, '{"fixture":{"paused":false}}')
  function readConfig() {
    assert.equal(JSON.parse(readTextFileCached(config)).allowedSenders[0], 'sender')
    assert.equal(JSON.parse(readTextFileCached(registry)).fixture.paused, false)
  }
  readConfig()
  const count = counts[scenario]
  const coldFile = i => path.join(root, i + '.json')
  if (scenario === 'pressure') {
    // Stress the generic cache separately. This many distinct large files
    // is intentionally atypical for a single active account.
    for (let i = 0; i < count; i++) fs.writeFileSync(coldFile(i), JSON.stringify({ i, text: 'x'.repeat(96 * 1024) }))
  } else if (scenario === 'oversized') {
    // Verify repeated reads of a single large, hot file alongside small ones.
    fs.writeFileSync(coldFile(0), JSON.stringify({ text: 'x'.repeat(384 * 1024) }))
  }
  const timings = new Float64Array(count)
  const messaging = scenario === 'fresh' || scenario === 'full'
  const { io, renameErrors, begin, nearP95ms } = instrument(messaging ? count : 0, ledger)
  const failed = new Set()
  global.gc()
  const cpu = process.cpuUsage()
  const start = performance.now()
  for (let i = 0; i < count; i++) {
    begin(i)
    const before = performance.now()
    if (scenario === 'idle') {
      await sleep(10)
    } else {
      readConfig()
      if (scenario === 'resident') {
        assert.equal(store.stage({ id: id(i % history) }).status, 'completed')
      } else if (scenario === 'pressure') {
        assert.equal(JSON.parse(readTextFileCached(coldFile(i))).i, i)
      } else if (scenario === 'oversized') {
        assert.equal(JSON.parse(readTextFileCached(coldFile(0))).text.length, 384 * 1024)
      } else {
        const messageId = id(history + i)
        const record = store.stage({
          id: messageId, type: 'text', text: 'x'.repeat(256), senderId: 'sender',
          contextToken: 'fixture', conversationId: 'chat', timestamp: 1800000000000 + i,
        })
        assert.equal(record.status, 'queued')
        assert.ok(store.claim(record.key).ok)
        // Call the transport's completion API exactly once. Count
        // failed completions and verify their started records after restart.
        try {
          assert.equal(await store.complete(record.key, { canRetry: () => true }), true)
        } catch (error) {
          if (!(error instanceof InboundPendingError)) throw error
          failed.add(messageId)
        }
      }
    }
    timings[i] = (performance.now() - before) * 1000
  }
  const wallMs = performance.now() - start
  const { user, system } = process.cpuUsage(cpu)
  global.gc()
  const { rss, heapUsed } = process.memoryUsage()
  const breakdown = messaging ? { nearP95ms: nearP95ms(timings) } : {}
  timings.sort()
  const result = {
    rssMiB: round(rss / mib), heapMiB: round(heapUsed / mib),
    cpuMs: round((user + system) / 1000), wallMs: round(wallMs),
    p50us: round(percentile(timings, 0.5)), p95us: round(percentile(timings, 0.95)),
    completionFailures: failed.size, warnings, ...io, renameErrors, ...breakdown,
  }
  if (firstWarning) console.error(firstWarning)
  // Keep live state reachable through GC and verify the entire FIFO on disk.
  assert.deepEqual(store.recover(), { queued: [], unresolved: failed.size })
  readConfig()
  const total = history + (messaging ? count : 0)
  const expected = Array.from({ length: total }, (_, i) => id(i)).filter(key => !failed.has(key)).slice(-4096)
  assert.deepEqual(JSON.parse(fs.readFileSync(ledger, 'utf8')).ids, expected)
  const restarted = createInboundPendingStore(options)
  assert.deepEqual(restarted.recover(), { queued: [], unresolved: failed.size })
  for (const key of failed) assert.equal(restarted.stage({ id: key }).status, 'started')
  for (const key of expected) assert.equal(restarted.stage({ id: key }).status, 'completed')
  return result
}

function extract(revision) {
  const original = path.join(root, revision ?? 'candidate')
  fs.mkdirSync(path.join(original, 'message'), { recursive: true })
  fs.writeFileSync(path.join(original, 'package.json'), '{"type":"module"}')
  for (const file of ['atomic.js', 'message/inbound-pending.js']) {
    const bytes = revision
      ? execFileSync('git', ['show', revision + ':src/' + file], { cwd: project })
      : fs.readFileSync(path.join(project, 'src', file))
    fs.writeFileSync(path.join(original, file), bytes)
  }
  return original
}

function compare(rounds) {
  assert.ok(Number.isSafeInteger(rounds) && rounds > 0)
  const sources = { baseline: extract(baseline) }
  const includePrevious = process.argv.includes('--include-previous')
  if (includePrevious) sources.previous = extract(previous)
  sources.candidate = extract()
  console.log(JSON.stringify({ node: process.version, platform: process.platform, baseline,
    previous: includePrevious ? previous : undefined, rounds, counts }))
  const selected = process.argv.slice(3).filter(s => s !== '--include-previous')
  for (const scenario of selected.length ? selected : Object.keys(counts)) {
    assert.ok(Object.hasOwn(counts, scenario), 'unknown scenario: ' + scenario)
    const runs = Object.fromEntries(Object.keys(sources).map(version => [version, []]))
    for (let i = 0; i < rounds; i++) {
      const order = Object.keys(sources)
      order.push(...order.splice(0, i % order.length))
      for (const version of order) {
        const result = JSON.parse(execFileSync(process.execPath, [
          '--expose-gc', fileURLToPath(import.meta.url), '--cell', sources[version], scenario,
        ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }))
        runs[version].push(result)
        console.log(JSON.stringify({ scenario, version, run: i + 1, ...result }))
      }
    }
    for (const [version, results] of Object.entries(runs)) {
      const median = {}
      for (const key of Object.keys(results[0])) {
        if (typeof results[0][key] !== 'number') continue
        const values = results.map(r => r[key]).sort((a, b) => a - b)
        median[key] = round((values[Math.floor(rounds / 2)] + values[Math.floor((rounds - 1) / 2)]) / 2)
      }
      console.log(JSON.stringify({ scenario, version, median }))
    }
  }
}

if (process.argv[2] === '--cell') console.log(JSON.stringify(await measure(process.argv[3], process.argv[4])))
else compare(Number(process.argv[2] ?? 3))
