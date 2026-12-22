import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { atomicWriteJson, clearTextFileCache, readTextFileCached } from '../src/atomic.js'
import { readRegistry, registryFile, RegistryReadError } from '../src/account-registry.js'

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-cache-'))
  const previous = process.env.DSH_WEIXIN_STATE_DIR
  process.env.DSH_WEIXIN_STATE_DIR = dir
  t.after(() => {
    clearTextFileCache()
    if (previous === undefined) delete process.env.DSH_WEIXIN_STATE_DIR
    else process.env.DSH_WEIXIN_STATE_DIR = previous
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return name => path.join(dir, name)
}

test('text budget evicts the least recently read file and bypasses oversized text', t => {
  const file = fixture(t)
  const text = '字'.repeat(256 * 1024)
  for (const name of ['a', 'b', 'c', 'd', 'e']) fs.writeFileSync(file(name), text)
  fs.writeFileSync(file('large'), text + 'x')
  const reads = t.mock.method(fs, 'readFileSync')
  for (const name of ['a', 'b', 'c', 'd', 'a', 'e', 'a', 'b']) {
    assert.equal(readTextFileCached(file(name)), text)
  }
  assert.equal(reads.mock.callCount(), 6)
  for (let i = 0; i < 2; i++) assert.equal(readTextFileCached(file('large')), text + 'x')
  assert.equal(readTextFileCached(file('a')), text)
  assert.equal(reads.mock.callCount(), 8)
  clearTextFileCache(file('b'))
  clearTextFileCache(file('b'))
  for (const name of ['b', 'd', 'e', 'a']) readTextFileCached(file(name))
  assert.equal(reads.mock.callCount(), 9)
  clearTextFileCache()
  for (const name of ['b', 'd', 'e', 'a', 'b']) readTextFileCached(file(name))
  assert.equal(reads.mock.callCount(), 13)
})

test('an authorization read sees equal-length replacements, invalid state, deletion and restoration', t => {
  fixture(t)
  const file = registryFile()
  const read = () => readRegistry({ failClosed: true, accountId: 'fixture' })
  const entry = name => ({ fixture: { allowedSenders: [name] } })
  const write = (dest, name) => {
    fs.writeFileSync(dest, JSON.stringify(entry(name)))
    fs.utimesSync(dest, 1700000000, 1700000000)
  }
  write(file, 'first')
  read().fixture.allowedSenders.push('untrusted')
  assert.deepEqual(read(), entry('first'))
  write(file + '.new', 'other')
  fs.renameSync(file + '.new', file)
  assert.deepEqual(read(), entry('other'))
  fs.writeFileSync(file, '{')
  assert.throws(read, RegistryReadError)
  fs.unlinkSync(file)
  assert.deepEqual(read(), {})
  assert.ok(atomicWriteJson(file, entry('alice')))
  assert.deepEqual(read(), entry('alice'))
  assert.ok(atomicWriteJson(file, entry('carol')))
  assert.deepEqual(read(), entry('carol'))
})

test('a changed ctime invalidates an otherwise identical cache key', t => {
  const file = fixture(t)('config.json')
  let ctimeMs = 1
  fs.writeFileSync(file, 'a')
  const stat = fs.statSync(file)
  t.mock.method(fs, 'statSync', () => ({ ...stat, ctimeMs }))
  assert.equal(readTextFileCached(file), 'a')
  fs.writeFileSync(file, 'b')
  ctimeMs++
  assert.equal(readTextFileCached(file), 'b')
})
