'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ScriptManager } = require('../agent/scripts')
const { BotManager } = require('../agent/bots')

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
    assert.equal(counts.get('a-1'), 0, 'lower-ranked repeat must not beat the higher repeat on the same bot')
    const served = [counts.get('a-0'), counts.get('b-2'), counts.get('c-3')]
    assert.ok(Math.max(...served) - Math.min(...served) <= 1, `unfair dispatch between bots: ${JSON.stringify(served)}`)
    console.log('same-phase repeat priority per bot and fairness across bots passed')
  } finally {
    manager.cancelAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

async function priorityFlows() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-script-priority-'))
  const bot = { id: 'bot', name: 'Fixture bot' }
  const other = { id: 'other', name: 'Other bot' }
  const client = new EventEmitter()
  const activity = []
  client.chat = (text) => activity.push(['chat', text])
  const bots = new BotManager({ state: { bots: [bot, other] }, log() {} })
  Object.assign(bots.runtime(other), { status: 'online', bot: new EventEmitter(), connectionGeneration: 1, startupGeneration: 1 })
  const rt = bots.runtime(bot)
  Object.assign(rt, { status: 'online', bot: client, connectionGeneration: 1, startupGeneration: 1 })
  const runs = []
  const manager = new ScriptManager({ dir, botManager: bots, maxConcurrent: 1, sandbox(options) {
    let finish
    const promise = new Promise((resolve) => { finish = resolve })
    const item = { ...options, finish, killed: false }
    runs.push(item)
    return { promise, kill() { item.killed = true } }
  } })
  manager.scheduleRepeatTick = () => {}
  const attach = (name, trigger = 'manual') => {
    const { id } = manager.create(name)
    const draft = manager.saveDraft(id, { baseVersion: 1, source: name })
    manager.publish(id, { draftVersion: draft.version, basePublished: 0 })
    manager.saveAttachment(bot.id, id, { trigger, intervalMs: 1000 })
    return id
  }
  try {
    const low = attach('Repeat', 'interval')
    const high = attach('Chat alert')
    const before = [low, high]
    const after = [high, low]
    assert.throws(() => manager.orderAttachments(bot.id, before, [high, high]), { status: 400 })
    manager.orderAttachments(bot.id, before, after)
    assert.throws(() => manager.orderAttachments(bot.id, before, before), { status: 409 })
    assert.deepEqual(manager.readAttachments().map((row) => row.scriptId), after)
    manager.triggers.edit(bot.id, high, 'POST', null, { type: 'global', enabled: true, contains: 'ready' })
    manager.startRepeat(bot.id, low)
    const repeat = manager.repeats.get(manager.attachmentKey(bot.id, low))
    const tick = () => { repeat.nextAt = 0; manager.dispatchRepeats() }
    tick()
    assert.equal(runs[0].source, 'Repeat')
    let settleClick
    client.currentWindow = { id: 9, slots: [null] }
    rt.windowBinding = { id: 9, token: 123, window: client.currentWindow, generation: 1 }
    client.clickWindow = () => new Promise((resolve) => { settleClick = resolve })
    const click = runs[0].call('clickSlot', { token: 123, windowId: 9, slot: 0, button: 0, mode: 0 })
    await until(() => settleClick)
    manager.receiveTrigger(bot, 1, { type: 'global', sender: 'Test', text: 'ready' })
    assert.equal(manager.listAttachments(bot.id)[0].rules[0].last.status, 'queued')
    assert.equal(runs[0].killed, true)
    assert.equal(manager.repeats.get(manager.attachmentKey(bot.id, low)), repeat)
    assert.equal(runs.length, 1, 'higher run must wait until canceled work settles')
    runs[0].finish({ ok: false })
    await delay(30)
    assert.equal(runs.length, 1, 'runner exit must not bypass pending bot operation')
    assert.throws(() => manager.startRun(high, other.id), { status: 429 }, 'another bot cannot steal the reserved handoff slot')
    settleClick()
    await click
    await until(() => runs.length === 2)
    assert.equal(runs[1].source, 'Chat alert')
    await until(() => manager.listAttachments(bot.id)[0].rules[0].last.status === 'started')
    assert.throws(() => manager.runAttachment(bot.id, high), { status: 409 }, 'same rank must not preempt')
    tick()
    assert.equal(runs.length, 2, 'lower rank tick must be skipped')
    const first = client.currentWindow
    const replacement = { id: first.id }
    client.closeWindow = (window) => {
      activity.push(['close', window])
      client.currentWindow = window === first ? replacement : null
    }
    const sent = bots.consoleCommand(bot, '/manual')
    assert.equal(runs[1].killed, true)
    assert.deepEqual(activity, [], 'manual command must wait until the current runner stops')
    runs[1].finish({ ok: false })
    await until(() => activity.length === 1)
    tick()
    assert.equal(runs.length, 2, 'manual claim must block starts while the GUI closes')
    assert.deepEqual(await sent, [bot.id])
    assert.deepEqual(activity, [['close', first], ['close', replacement], ['chat', '/manual']])
    tick()
    assert.equal(runs.length, 3, 'preempted repeat may run on a future tick')
    runs[2].finish({ ok: true })
    await until(() => manager.activeRunCount() === 0)
    activity.length = 0
    client.currentWindow = first
    client.closeWindow = (window) => activity.push(['close', window])
    const beganClosing = performance.now()
    await assert.rejects(bots.consoleCommand(bot, '/never'), /Inventory did not close/)
    assert.ok(performance.now() - beganClosing >= 265, 'each close must allow its settling delay')
    assert.equal(activity.length, 5)
    assert.ok(activity.every(([kind, window]) => kind === 'close' && window === first))
    activity.length = 0
    client.closeWindow = () => { rt.connectionGeneration++; rt.startupGeneration++ }
    await assert.rejects(bots.consoleCommand(bot, '/stale'), /disconnected/)
    assert.deepEqual(activity, [])
    client.currentWindow = null
    await bots.consoleCommand(bot, '/closed')
    assert.deepEqual(activity, [['chat', '/closed']])
    activity.length = 0
    client.currentWindow = first
    let completeClose
    client.closeWindow = () => {
      client.currentWindow = null // Mineflayer does this before its Promise settles.
      return new Promise((resolve) => { completeClose = resolve })
    }
    const asyncSend = bots.consoleCommand(bot, '/after-close')
    await delay(75)
    assert.deepEqual(activity, [], 'locally closed window must not bypass its pending action')
    assert.throws(() => manager.runAttachment(bot.id, high), { status: 409 })
    completeClose()
    await asyncSend
    assert.deepEqual(activity, [['chat', '/after-close']])

    activity.length = 0
    client.currentWindow = first
    await assert.rejects(bots.consoleCommand(bot, '/timed-out'), /Inventory close could not finish/)
    assert.throws(() => manager.runAttachment(bot.id, high), { status: 409 }, 'timed-out close keeps ownership until it settles')
    assert.throws(() => bots.consoleCommand(bot, '/still-pending'), { status: 409 })
    completeClose()
    await until(() => !manager.consoleClosePending(rt))
    assert.deepEqual(activity, [], 'an abandoned send must not resume later')

    let mono = performance.now() + 60000
    manager.triggers.monotonic = () => mono
    const original = { type: 'global', enabled: true, contains: 'ready' }
    const edited = { ...original, contains: 'changed' }
    const ruleId = () => manager.listAttachments(bot.id)[0].rules[0].id
    for (const change of ['edit', 'pause and resume', 'delete']) {
      mono += 6000
      const started = runs.length
      tick()
      assert.equal(runs.length, started + 1)
      manager.receiveTrigger(bot, rt.connectionGeneration, { type: 'global', sender: 'Test', text: 'ready' })
      assert.equal(runs.at(-1).killed, true)
      assert.equal(manager.listAttachments(bot.id)[0].rules[0].last.status, 'queued')
      const rule = ruleId()
      if (change === 'edit') manager.triggers.edit(bot.id, high, 'PUT', rule, edited)
      if (change === 'pause and resume') {
        manager.triggers.edit(bot.id, high, 'PUT', rule, { ...original, enabled: false })
        manager.triggers.edit(bot.id, high, 'PUT', rule, original)
      }
      if (change === 'delete') manager.triggers.edit(bot.id, high, 'DELETE', rule)
      runs.at(-1).finish({ ok: false })
      await until(() => !manager.handoffs.has(bot.id))
      assert.equal(runs.length, started + 1, 'a changed rule must not launch after handoff: ' + change)
      if (change === 'edit') manager.triggers.edit(bot.id, high, 'PUT', rule, original)
    }
    const at = Date.parse('2026-12-24T11:00:00Z')
    const schedule = { type: 'time', enabled: true, repeat: 'once', date: '2026-12-24', time: '12:01', zone: 'Europe/Berlin' }
    manager.triggers.edit(bot.id, high, 'POST', null, schedule, at)
    tick()
    const clockRunCount = runs.length
    manager.triggers.tick(at + 60000)
    assert.equal(runs.at(-1).killed, true)
    assert.equal(manager.listAttachments(bot.id)[0].rules[0].last.status, 'queued')
    assert.equal(manager.readAttachments()[0].rules[0].last.status, 'consumed', 'in-flight status must not survive a restart as queued')
    manager.triggers.edit(bot.id, high, 'PUT', ruleId(), { ...schedule, time: '12:02' }, at + 60001)
    runs.at(-1).finish({ ok: false })
    await until(() => !manager.handoffs.has(bot.id))
    assert.equal(runs.length, clockRunCount, 'edited clock trigger must not launch its old occurrence')
    assert.equal(manager.listAttachments(bot.id)[0].rules[0].nextAt, at + 120000)
    console.log('priority, safe handoff and rule edits, continuing repeats, and Console close/retry ownership passed')
  } finally {
    manager.cancelAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

main().then(fairDispatch).then(priorityFlows).catch((err) => { console.error(err); process.exitCode = 1 })
