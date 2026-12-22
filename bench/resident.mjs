// node bench/resident.mjs [rounds]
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
function instrument() {
  const io = { writeBytes: 0, missingReads: 0 }
  for (const op of ['readFile', 'writeFile', 'stat', 'mkdir', 'chmod', 'fsync', 'rename', 'unlink']) {
    io[op] = 0
    const original = fs[op + 'Sync']
    fs[op + 'Sync'] = (...args) => {
      io[op]++
      if (op === 'writeFile') io.writeBytes += Buffer.byteLength(args[1])
      try {
        return original(...args)
      } catch (error) {
        if (op === 'readFile' && error.code === 'ENOENT') io.missingReads++
        throw error
      }
    }
  }
  return io
}

async function measure(source, scenario) {
  const { readTextFileCached } = await import(pathToFileURL(path.join(source, 'atomic.js')))
  const { createInboundPendingStore, InboundPendingError } = await import(pathToFileURL(path.join(source, 'message/inbound-pending.js')))
  let warning
  const options = {
    accountId: 'fixture',
    syncBufPath: path.join(root, 'accounts', 'fixture.sync.json'),
    warn: line => { warning = line; console.error(line) },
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
    // Explicitly measure the cost of bypassing a single large, hot file.
    fs.writeFileSync(coldFile(0), JSON.stringify({ text: 'x'.repeat(384 * 1024) }))
  }
  const timings = new Float64Array(count)
  const io = instrument()
  let completionRetries = 0
  global.gc()
  const cpu = process.cpuUsage()
  const start = performance.now()
  for (let i = 0; i < count; i++) {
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
        // Rapid replacement can hit a transient Windows sharing conflict.
        // Keep both attempts and the delay in all metrics. Retry only the
        // completion marker once, never the handler or the benchmark cell.
        warning = undefined
        try {
          assert.ok(store.complete(record.key))
        } catch (error) {
          if (process.platform !== 'win32' || !(error instanceof InboundPendingError) ||
              !warning?.startsWith('could not write completed.json: EPERM:') || !warning.includes('rename')) throw error
          assert.equal(store.stage({ id: messageId }).status, 'started')
          completionRetries++
          await sleep(25)
          assert.ok(store.complete(record.key))
        }
      }
    }
    timings[i] = (performance.now() - before) * 1000
  }
  const wallMs = performance.now() - start
  const { user, system } = process.cpuUsage(cpu)
  global.gc()
  const { rss, heapUsed } = process.memoryUsage()
  timings.sort()
  const result = {
    rssMiB: round(rss / mib), heapMiB: round(heapUsed / mib),
    cpuMs: round((user + system) / 1000), wallMs: round(wallMs),
    p50us: round(percentile(timings, 0.5)), p95us: round(percentile(timings, 0.95)), completionRetries, ...io,
  }
  // Keep live state reachable through GC and verify the entire FIFO on disk.
  assert.deepEqual(store.recover(), { queued: [], unresolved: 0 })
  readConfig()
  const total = history + (scenario === 'fresh' || scenario === 'full' ? count : 0)
  const expected = Array.from({ length: Math.min(4096, total) }, (_, i) => id(Math.max(0, total - 4096) + i))
  assert.deepEqual(JSON.parse(fs.readFileSync(ledger, 'utf8')).ids, expected)
  const restarted = createInboundPendingStore(options)
  for (const key of expected) assert.equal(restarted.stage({ id: key }).status, 'completed')
  return result
}

function compare(rounds) {
  assert.ok(Number.isSafeInteger(rounds) && rounds > 0)
  const original = path.join(root, 'original')
  fs.mkdirSync(path.join(original, 'message'), { recursive: true })
  fs.writeFileSync(path.join(original, 'package.json'), '{"type":"module"}')
  for (const file of ['atomic.js', 'message/inbound-pending.js']) {
    fs.writeFileSync(path.join(original, file), execFileSync('git', ['show', baseline + ':src/' + file], { cwd: project }))
  }
  const sources = { baseline: original, candidate: path.join(project, 'src') }
  console.log(JSON.stringify({ node: process.version, platform: process.platform, baseline, rounds, counts }))
  for (const scenario of Object.keys(counts)) {
    const runs = { baseline: [], candidate: [] }
    for (let i = 0; i < rounds; i++) {
      const order = Object.keys(sources)
      if (i % 2) order.reverse()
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
        const values = results.map(r => r[key]).sort((a, b) => a - b)
        median[key] = (values[Math.floor(rounds / 2)] + values[Math.floor((rounds - 1) / 2)]) / 2
      }
      console.log(JSON.stringify({ scenario, version, median }))
    }
  }
}

if (process.argv[2] === '--cell') console.log(JSON.stringify(await measure(process.argv[3], process.argv[4])))
else compare(Number(process.argv[2] ?? 3))
