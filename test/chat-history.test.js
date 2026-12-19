'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ChatHistory, historyFilter, RETAINED, PAGE_SIZE, TEXT_LIMIT, QUEUE_LIMIT } = require('../agent/chat-history')

function testFilters() {
  const parse = (params) => historyFilter(new URLSearchParams(params))
  assert.deepEqual(parse('q=+Äh+&from=100&to=200&before=11'), { q: 'äh', from: 100, to: 200, before: 11 })
  for (const bad of ['before=0', 'before=1.5', 'before=1e2', 'before=9007199254740992', 'from=abc',
    'from=-1', 'to=8640000000000001', 'from=2&to=2', 'from=3&to=2', 'q=' + 'x'.repeat(151)]) {
    assert.throws(() => parse(bad), { status: 400 })
  }
}

function testStore(dir) {
  const file = path.join(dir, 'chat.sqlite')
  const ids = new Set(['red', 'blue', 'green'])
  let store = new ChatHistory(file, () => ids, () => {})
  const page = (id, params = '') => store.page(id, historyFilter(new URLSearchParams(params)))
  const now = Date.now
  try {
    assert.equal(fs.existsSync(file), false, 'opening the agent alone does not create history')
    Date.now = () => 100
    store.append('red', 'first')
    Date.now = () => 200
    for (let i = 0; i < RETAINED + 2; i++) store.append('red', 'line ' + i)
    store.append('blue', 'blue bot only')
    Date.now = () => 300
    store.append('red', 'HÄLLo <b>literal %_</b>\u0000')
    store.append('green', 'a'.repeat(TEXT_LIMIT - 2) + '😀tail')
    assert.equal(store.flush(), true)
    const newest = page('red')
    assert.equal(newest.entries.length, PAGE_SIZE)
    assert.equal(newest.entries[0].text, 'HÄLLo <b>literal %_</b>\uFFFD')
    assert.equal(page('red', 'from=300&to=301&' + new URLSearchParams({ q: 'hällo' })).entries.length, 1)
    assert.equal(page('red', new URLSearchParams({ q: '%_' })).entries.length, 1)
    assert.equal(page('red', 'from=100&to=200').entries.length, 0)
    const next = page('red', 'before=' + newest.before)
    assert.ok(next.entries.every((row) => row.id < newest.before))
    assert.equal(page('blue', 'q=line').entries.length, 0, 'search is isolated by bot')
    assert.equal(page('blue').entries[0].text, 'blue bot only')
    assert.equal(page('green').entries[0].text, 'a'.repeat(TEXT_LIMIT - 2) + '…')
    const cutoff = 3
    let count = 0
    let oldest
    for (let cursor = null;;) {
      const current = page('red', cursor === null ? '' : 'before=' + cursor)
      count += current.entries.length
      oldest = current.entries.at(-1)
      cursor = current.before
      if (cursor === null) break
    }
    assert.equal(count, RETAINED)
    assert.equal(oldest.text, 'line ' + cutoff)
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)

    store.append('blue', 'drained on shutdown')
    store.close()
    store = new ChatHistory(file, () => ids, () => {})
    assert.equal(page('blue').entries[0].text, 'drained on shutdown')
    assert.equal(page('red', 'q=literal').entries.length, 1)
    assert.equal(page('red', 'q=" OR 1=1').entries.length, 0)

    for (let i = 0; i < QUEUE_LIMIT; i++) store.append('red', 'burst')
    store.append('blue', 'overload marker')
    assert.equal(store.flush(), true)
    assert.equal(page('blue').incomplete, true)
    assert.equal(page('red').incomplete, false)
    assert.equal(page('blue', 'q=overload').entries.length, 0)
    store.append('blue', 'not yet flushed')
    ids.delete('blue')
    store.remove('blue')
    assert.equal(store.flush(), true)
    assert.deepEqual(page('blue').entries, [])

    store.close()
    ids.delete('green')
    store = new ChatHistory(file, () => null, () => {})
    assert.equal(store.flush(), true)
    assert.equal(page('green').entries.length, 1, 'unreadable bot state is not proof of removal')
    store.close()
    store = new ChatHistory(file, () => ids, () => {})
    assert.equal(store.flush(), true, 'startup reconciles when a bot disappeared before purge')
    assert.deepEqual(page('green').entries, [])
    assert.equal(page('red').entries[0].text, 'burst')
  } finally {
    Date.now = now
    store.close()
  }
}

function testUnavailable(dir) {
  const missing = path.join(dir, 'missing')
  const errors = []
  const store = new ChatHistory(path.join(missing, 'chat.sqlite'), () => ['red'], (error) => errors.push(error))
  store.append('red', 'private sample')
  assert.equal(store.flush(), false)
  store.append('red', 'private sample 2')
  assert.equal(store.flush(), false)
  assert.equal(errors.length, 1)
  assert.doesNotMatch(errors[0], /private sample/)
  fs.mkdirSync(missing)
  store.append('red', 'recovered')
  assert.equal(store.flush(), true)
  const data = store.page('red', historyFilter(new URLSearchParams()))
  assert.equal(data.incomplete, true)
  assert.deepEqual(data.entries.map((row) => row.text), ['recovered'])
  store.close()
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-chat-history-test-'))
try {
  testFilters()
  testStore(dir)
  testUnavailable(dir)
  console.log('chat history tests passed (filters, retention, paging, private persistence, deletion and storage failures)')
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
