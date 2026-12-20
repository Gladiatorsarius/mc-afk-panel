'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ScriptManager } = require('../agent/scripts')

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(test) {
  for (let i = 0; i < 200; i++) {
    if (test()) return
    await delay(10)
  }
  assert.fail('expected script transition did not occur')
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-script-triggers-'))
  const bot = { id: 'test-bot' }
  const client = new EventEmitter()
  const rt = { status: 'online', bot: client, connectionGeneration: 1, startupGeneration: 1 }
  const botManager = { state: { bots: [bot] }, runtimes: new Map([[bot.id, rt]]), runtime: () => rt }
  const started = []
  const manager = new ScriptManager({ dir, botManager, sandbox(options) {
    let finish
    const promise = new Promise((resolve) => { finish = resolve })
    const rec = { options, finish, killed: false }
    started.push(rec)
    return { promise, kill() { rec.killed = true } }
  } })
  try {
    const { id } = manager.create('Fixture script')
    const draft = manager.saveDraft(id, { baseVersion: 1, source: 'log("fixture")' })
    assert.throws(() => manager.runAttachment(bot.id, id), { status: 404 })
    assert.throws(() => manager.saveAttachment(bot.id, id, { trigger: 'interval', intervalMs: 99 }), { status: 400 })
    assert.throws(() => manager.saveAttachment(bot.id, id, { trigger: 'interval', intervalMs: 500.25 }), { status: 400 })
    manager.saveAttachment(bot.id, id, { trigger: 'manual', intervalMs: 500 })
    assert.throws(() => manager.runAttachment(bot.id, id), { status: 409 })
    manager.publish(id, { draftVersion: draft.version, basePublished: 0 })
    const manual = manager.runAttachment(bot.id, id)
    assert.equal(started.length, 1)
    assert.equal(manager.getRun(manual.runId).status, 'running')
    assert.throws(() => manager.runAttachment(bot.id, id), { status: 409 })
    started[0].finish({ ok: true })
    await until(() => manager.getRun(manual.runId).status === 'succeeded')

    manager.saveAttachment(bot.id, id, { trigger: 'interval', intervalMs: 500 })
    assert.throws(() => manager.runAttachment(bot.id, id), { status: 409 })
    manager.startRepeat(bot.id, id)
    manager.startRepeat(bot.id, id) // idempotent, no duplicate timer
    await until(() => started.length === 2)
    await delay(540)
    assert.equal(started.length, 2, 'busy ticks must not queue or overlap')
    assert.throws(() => manager.saveAttachment(bot.id, id, { trigger: 'interval', intervalMs: 600 }), { status: 409 })
    started[1].finish({ ok: true })
    await until(() => started.length === 3)
    assert.equal(manager.stopRepeat(bot.id, id), true)
    assert.equal(started[2].killed, true)
    assert.equal(manager.listAttachments(bot.id)[0].active, false)
    manager.startRepeat(bot.id, id)
    await delay(540)
    assert.equal(started.length, 3, 'a canceled runner must finish before another interval run')
    started[2].finish({ ok: false, error: { code: 'CANCELLED' } })
    await until(() => started.length === 4)
    started[3].finish({ ok: false, error: { code: 'FIXTURE_FAILURE', message: 'failed' } })
    await until(() => !manager.listAttachments(bot.id)[0].active)
    await delay(540)
    assert.equal(started.length, 4, 'failure must disarm the repeat')

    assert.throws(() => manager.saveAttachment(bot.id, id, { trigger: 'interval', restartOnConnect: 'true' }), { status: 400 })
    manager.startRepeat(bot.id, id)
    const repeat = manager.repeats.get(manager.attachmentKey(bot.id, id))
    manager.saveAttachment(bot.id, id, { trigger: 'interval', intervalMs: 500, restartOnConnect: true })
    assert.equal(manager.repeats.get(manager.attachmentKey(bot.id, id)), repeat, 'changing the checkbox must not reset an active interval')
    manager.stopRepeat(bot.id, id)
    manager.saveAttachment(bot.id, id, { trigger: 'interval', intervalMs: 480 })
    assert.equal(manager.listAttachments(bot.id)[0].restartOnConnect, true, 'an older caller may omit the flag')
    const reopened = new ScriptManager({ dir, botManager })
    assert.deepEqual(reopened.listAttachments(bot.id), [{
      scriptId: id, name: 'Fixture script', publishedRevision: 1, trigger: 'interval', intervalMs: 480, restartOnConnect: true, active: false
    }])
    const savedFile = path.join(dir, 'bot-attachments.json')
    assert.equal(fs.statSync(savedFile).mode & 0o777, 0o600)
    const oldRows = JSON.parse(fs.readFileSync(savedFile))
    delete oldRows[0].restartOnConnect
    fs.writeFileSync(savedFile, JSON.stringify(oldRows))
    assert.equal(reopened.listAttachments(bot.id)[0].restartOnConnect, false, 'old rows must default to off')
    reopened.removeAttachment(bot.id, id)
    assert.deepEqual(reopened.listAttachments(bot.id), [])
    console.log('script attachments: persistence, manual dispatch, repeat skip/no overlap, stop/teardown, and failure disarm passed')
  } finally {
    manager.cancelAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

async function fairDispatch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-script-fair-dispatch-'))
  const bots = ['a', 'b', 'c'].map((id) => ({ id }))
  const runtimes = new Map(bots.map((bot) => [bot.id, {
    status: 'online', bot: new EventEmitter(), startupGeneration: 1, connectionGeneration: 1
  }]))
  const botManager = { state: { bots }, runtimes, runtime: (bot) => runtimes.get(bot.id) }
  let pending = []
  const manager = new ScriptManager({ dir, botManager, sandbox({ source }) {
    let finish
    const promise = new Promise((resolve) => { finish = resolve })
    pending.push({ source, finish })
    return { promise, kill: () => finish({ ok: false }) }
  } })
  // Advance the same production dispatcher by hand for deterministic contention.
  manager.scheduleRepeatTick = () => {}
  const counts = new Map()
  try {
    for (const botId of ['a', 'a', 'b', 'c']) {
      const name = `${botId}-${counts.size}`
      const { id } = manager.create(name)
      const draft = manager.saveDraft(id, { baseVersion: 1, source: name })
      manager.publish(id, { draftVersion: draft.version, basePublished: 0 })
      manager.saveAttachment(botId, id, { trigger: 'interval', intervalMs: 500 })
      const armedAt = performance.now()
      manager.startRepeat(botId, id)
      const repeat = manager.repeats.get(manager.attachmentKey(botId, id))
      assert.ok(repeat.nextAt >= armedAt + 500 && repeat.nextAt <= performance.now() + 500, 'first tick must wait one full interval')
      counts.set(name, 0)
    }
    for (let tick = 0; tick < 8; tick++) {
      for (const repeat of manager.repeats.values()) repeat.nextAt = performance.now() - 10
      manager.dispatchRepeats()
      if (tick === 0) assert.ok([...manager.repeats.values()].every((repeat) => repeat.nextAt % 500 === 0 && !repeat.firstTick))
      assert.equal(pending.length, 2, 'two global slots used')
      assert.equal(new Set(pending.map((run) => run.source.split('-')[0])).size, 2, 'one active run per bot')
      for (const run of pending) {
        counts.set(run.source, counts.get(run.source) + 1)
        run.finish({ ok: true })
      }
      pending = []
      await until(() => manager.activeRunCount() === 0)
    }
    assert.ok([...counts.values()].every((n) => n === 4), `unfair due-repeat dispatch: ${JSON.stringify([...counts])}`)
    console.log('same-phase fairness verified: four attachments on three bots each ran four times across eight two-slot ticks')
  } finally {
    manager.cancelAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

main().then(fairDispatch).catch((err) => { console.error(err); process.exitCode = 1 })
