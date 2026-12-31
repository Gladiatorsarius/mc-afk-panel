'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const fileIO = require('node:fs/promises')
const { mock } = require('node:test')
const os = require('node:os')
const path = require('node:path')
const { ScriptManager } = require('../agent/scripts')
const { SANDBOX_LIMITS } = require('../agent/script-sandbox')

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-script-vars-'))
  const bots = [{ id: 'first' }, { id: 'second' }]
  const runtimes = new Map(bots.map(({ id }) => [id, {
    status: 'online', bot: new EventEmitter(), startupGeneration: 1, connectionGeneration: 1
  }]))
  const botManager = { state: { bots }, runtimes, runtime: (bot) => runtimes.get(bot.id) }
  let started
  const sandbox = ({ call }) => {
    let finish
    const promise = new Promise((resolve) => { finish = resolve })
    started = { call, finish }
    return { promise, kill: () => finish({ ok: false }) }
  }
  let manager = new ScriptManager({ dir, botManager, sandbox })
  const create = (name) => {
    const { id } = manager.create(name)
    const draft = manager.saveDraft(id, { baseVersion: 1, source: 'log("fixture")' })
    manager.publish(id, { draftVersion: draft.version, basePublished: 0 })
    return id
  }
  const run = async (scriptId, botId, exercise) => {
    const { runId } = manager.startRun(scriptId, botId)
    const { finish, call } = started
    const get = (key) => call('getVar', { key })
    const set = (key, value, extra) => call('setVar', { key, json: JSON.stringify(value), ...extra })
    const remove = (key) => call('deleteVar', { key })
    try {
      await exercise({ runId, call, get, set, remove })
    } finally {
      finish({ ok: true })
      await Promise.resolve()
    }
  }
  try {
    assert.equal(SANDBOX_LIMITS.wallMs, 600_000)
    assert.equal(SANDBOX_LIMITS.cpuSeconds, 10)
    const script = create('Shared script')
    const other = create('Different script on the first bot')
    const value = { balance: 410, empty: null, numbers: [0, -1] }
    await run(script, 'first', async ({ call, get, set, remove }) => {
      assert.equal(await get('balance'), null)
      const concurrent = [set('balance', value), set('empty', null), set('__proto__', false)]
      const read = get('balance')
      await Promise.all(concurrent)
      assert.deepEqual(await read, { value })
      assert.deepEqual(await get('empty'), { value: null })
      assert.deepEqual(await get('__proto__'), { value: false })
      assert.equal(await get('constructor'), null)
      assert.equal(await remove('empty'), true)
      assert.equal(await remove('empty'), false)
      for (const key of ['slash/name', 'no space', 'a'.repeat(65), 'a\n', []]) {
        await assert.rejects(get(key), { code: 'INVALID_PARAMS' })
      }
      await assert.rejects(set('invalid', undefined), { code: 'INVALID_PARAMS' })
      await assert.rejects(call('setVar', { key: 'invalid', json: '{' }), { code: 'INVALID_PARAMS' })
      await assert.rejects(set('invalid', 'é'.repeat(2048)), { code: 'INVALID_PARAMS' })
      for (let i = 0; i < 3; i++) await set(`large${i}`, 'x'.repeat(4094))
      await assert.rejects(set('overflow', 'x'.repeat(4094)), { code: 'STORAGE_LIMIT' })
      assert.equal(await get('overflow'), null)
      assert.deepEqual(await get('balance'), { value })
      await set('balance', value, { botId: 'second', scriptId: other })
      const pending = Array.from({ length: 8 }, () => get('balance'))
      await assert.rejects(get('balance'), { code: 'BUSY' })
      await Promise.all(pending)
    })
    await run(script, 'second', async ({ get, set }) => {
      assert.equal(await get('balance'), null)
      await set('balance', 220)
    })
    await run(other, 'first', async ({ get }) => assert.equal(await get('balance'), null))
    await run(script, 'first', async ({ runId, set }) => {
      const first = set('blocked', 1)
      const queued = set('blocked', 2)
      manager.cancelRun(runId)
      await Promise.all([first, queued].map((pending) => assert.rejects(pending, { code: 'CANCELLED' })))
    })
    await run(script, 'first', async ({ runId, set }) => {
      const writeFile = fileIO.writeFile
      const intercept = mock.method(fileIO, 'writeFile', async (...args) => {
        await writeFile(...args)
        assert.equal(fs.existsSync(args[0]), true, 'fixture must stop after the temporary file exists')
        manager.cancelRun(runId)
      })
      try {
        await assert.rejects(set('balance', 999), { code: 'CANCELLED' })
        assert.equal(intercept.mock.callCount(), 1)
      } finally { intercept.mock.restore() }
    })
    await run(script, 'first', async ({ get, set }) => {
      for (let i = 0; i < 256; i++) assert.deepEqual(await get('balance'), { value })
      await assert.rejects(get('balance'), { code: 'STORAGE_LIMIT' })
      await assert.rejects(set('balance', 999), { code: 'STORAGE_LIMIT' })
    })
    manager.cancelAll()
    manager = new ScriptManager({ dir, botManager, sandbox })
    await run(script, 'first', async ({ get }) => {
      assert.deepEqual(await get('balance'), { value })
      assert.equal(await get('blocked'), null)
    })
    await run(script, 'second', async ({ get }) => assert.deepEqual(await get('balance'), { value: 220 }))
    const scriptsDir = path.join(dir, script)
    const files = fs.readdirSync(scriptsDir).filter((name) => name.startsWith('vars-'))
    assert.equal(files.length, 2, 'one committed file per bot, no temp files')
    for (const file of files) assert.equal(fs.statSync(path.join(scriptsDir, file)).mode & 0o777, 0o600)
    const broken = path.join(scriptsDir, files.find((file) => JSON.parse(fs.readFileSync(path.join(scriptsDir, file))).balance === 220))
    fs.writeFileSync(broken, 'broken')
    await run(script, 'second', async ({ get, set }) => {
      await assert.rejects(get('balance'), { code: 'STORAGE_ERROR' })
      await assert.rejects(set('balance', 3), { code: 'STORAGE_ERROR' })
      assert.equal(fs.readFileSync(broken, 'utf8'), 'broken', 'unreadable state must not be overwritten')
    })
    console.log('script variables: restart persistence, pair isolation, cancellation, bounds and storage errors passed')
  } finally {
    manager.cancelAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
