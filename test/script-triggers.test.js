'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { mkdtempSync, readFileSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { ScriptManager } = require('../agent/scripts')

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'panel-auto-triggers-'))
  const bot = { id: 'one' }; const other = { id: 'two' }
  const rt = { status: 'online', bot: new EventEmitter(), connectionGeneration: 1, startupGeneration: 1 }
  const botManager = { state: { bots: [bot, other] }, runtime: () => rt, runtimes: new Map([[bot.id, rt]]) }
  const launched = []
  const emitted = []
  let logged = []
  const createManager = () => new ScriptManager({ dir, botManager,
    emit: (...event) => emitted.push(event), log: (line) => logged.push(line), sandbox({ source, call }) {
      let finish
      const promise = new Promise((r) => { finish = r })
      launched.push({ source, call, finish })
      return { promise, kill: () => finish({ ok: false }) }
    }
  })
  let manager = createManager()
  let mono = 1000
  manager.triggers.monotonic = () => mono
  const now = Date.parse('2026-12-22T11:00:00Z')
  const { id } = manager.create('Script')
  const draft = manager.saveDraft(id, { baseVersion: 1, source: 'log("published script")' })
  manager.publish(id, { basePublished: 0, draftVersion: draft.version })
  manager.saveDraft(id, { baseVersion: draft.version, source: 'log("unpublished")' })
  manager.saveAttachment(bot.id, id, { trigger: 'interval', intervalMs: 1000, restartOnConnect: true })
  const edit = (method, ruleId, fields, at = now) => manager.triggers.edit(bot.id, id, method, ruleId, fields, at)
  const rules = () => manager.listAttachments(bot.id)[0].rules ?? []
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  try {
    assert.deepEqual(rules(), [])
    assert.throws(() => edit('POST', null, { type: 'global', enabled: true }), { status: 400 })
    assert.throws(() => edit('POST', null, { type: 'whisper', enabled: true }), { status: 400 })
    assert.throws(() => edit('POST', null, { type: 'chat', enabled: true, match: 'regex' }), { status: 400 })
    edit('POST', null, { type: 'chat', enabled: true, contains: 'Shop Open' })
    edit('POST', null, { type: 'chat', enabled: true, sender: 'AlEx' })
    edit('POST', null, { type: 'chat', enabled: true, contains: 'never private' })
    manager.saveAttachment(bot.id, id, { trigger: 'interval', intervalMs: 1000, restartOnConnect: true })
    assert.equal(rules().length, 3)
    assert.equal(rules()[0].match, 'contains')
    assert.deepEqual(manager.readAttachments().map(({ trigger, intervalMs, restartOnConnect }) => [trigger, intervalMs, restartOnConnect]), [['interval', 1000, true]])
    const event = { type: 'chat', sender: 'Alex', text: 'SHOP OPEN, private-fixture-marker' }
    manager.receiveTrigger(other, 1, event)
    assert.equal(launched.length, 0, 'chat rules are scoped to the receiving bot')
    manager.receiveTrigger(bot, 1, event)
    assert.equal(launched.length, 1, 'same event must not launch two rules on one attachment')
    assert.equal(launched[0].source, 'log("published script")')
    assert.deepEqual(await launched[0].call('trigger', {}), { ...event, at: rules()[0].last.at })
    assert.equal(rules()[2].last, null, 'unmatched chat rule stays idle')
    assert.doesNotMatch(JSON.stringify([manager.listRuns(), emitted, readFileSync(join(dir, 'bot-attachments.json'), 'utf8'), logged]), /private-fixture-marker/)
    for (let i = 0; i < 50; i++) manager.receiveTrigger(bot, 1, event)
    assert.equal(launched.length, 1, 'burst must not create a backlog')
    launched[0].finish({ ok: true })
    await tick()
    assert.equal(rules()[0].last.status, 'succeeded')
    assert.equal(rules()[1].last.status, 'succeeded')
    mono += 6000
    manager.receiveTrigger(bot, 0, event)
    assert.equal(launched.length, 1, 'stale connection generation must not start')
    mono += 6000
    manager.receiveTrigger(bot, 1, { ...event, text: 'NEVER PRIVATE hello' })
    assert.equal(launched.length, 2)
    assert.equal((await launched[1].call('trigger', {})).type, 'chat')
    const time = { type: 'time', enabled: true, repeat: 'once', date: '2026-12-22', time: '12:01', zone: 'Europe/Berlin' }
    edit('POST', null, time)
    assert.equal(rules()[3].nextAt, now + 60000)
    manager.triggers.tick(now + 60000)
    assert.equal(rules()[3].last.status, 'busy')
    assert.equal(launched.length, 2)
    launched[1].finish({ ok: true })
    await tick()
    manager.triggers.tick(now + 62000)
    assert.equal(launched.length, 2, 'no retry when an earlier occurrence was busy')
    edit('POST', null, { ...time, time: '12:03' }, now + 62000)
    // It is online again at the tick, but was still offline at the actual occurrence.
    rt.onlineAt = now + 180100
    rt.startupAt = now + 180500
    manager.triggers.tick(now + 181000)
    assert.equal(rules()[4].last.status, 'offline')
    assert.equal(launched.length, 2)
    rt.status = 'online'
    edit('POST', null, { ...time, time: '12:04' }, now + 180000)
    manager.triggers.tick(now + 240000)
    assert.equal(launched.length, 3)
    assert.deepEqual(await launched[2].call('trigger', {}), { type: 'time', at: now + 240000 })
    const beforeFinish = JSON.parse(readFileSync(join(dir, 'bot-attachments.json')))[0].rules[5]
    assert.equal(beforeFinish.cursor, now + 240000)
    launched[2].finish({ ok: true })
    await tick()
    assert.equal(rules()[5].last.status, 'succeeded')
    manager = createManager()
    manager.triggers.tick(now + 240001)
    assert.equal(launched.length, 3, 'consumed clock occurrence is not replayed on restart')
    assert.equal(rules()[5].last.status, 'succeeded')
    edit('DELETE', rules()[5].id)
    edit('POST', null, { ...time, time: '12:06' }, now + 240001)
    manager.triggers.tick(now + 421000)
    assert.equal(rules()[5].last.status, 'missed')
    const senderResult = rules()[1].last
    manager.receiveTrigger(bot, 1, { ...event, sender: null })
    assert.equal(launched.length, 4, 'an unrostered chat message can still match literal words')
    assert.equal((await launched[3].call('trigger', {})).sender, null)
    assert.deepEqual(rules()[1].last, senderResult, 'an unrostered message cannot satisfy a sender rule')
    launched[3].finish({ ok: true })
    await tick()

    const legacy = manager.readAttachments()
    legacy[0].rules = [
      { id: 'aaaaaaaaaaaaaaaa', type: 'global', enabled: true, contains: 'old public' },
      { id: 'bbbbbbbbbbbbbbbb', type: 'whisper', enabled: true, sender: 'Alex' }
    ]
    manager.writeAttachments(legacy)
    assert.deepEqual(rules(), [], 'legacy global/whisper rules are dropped')
    assert.equal(manager.triggers.wantsChat(bot.id), false)

    manager.removeAttachment(bot.id, id)
    assert.deepEqual(manager.listAttachments(bot.id), [])
    console.log('script triggers: per-bot chat, private run context, cooldown, busy/offline/missed time and restart passed')
  } finally {
    manager.cancelAll()
    rmSync(dir, { recursive: true, force: true })
  }
}

async function matchModes() {
  const dir = mkdtempSync(join(tmpdir(), 'panel-chat-modes-'))
  const bot = { id: 'one' }
  const rt = { status: 'online', bot: new EventEmitter(), connectionGeneration: 1, startupGeneration: 1 }
  const botManager = { state: { bots: [bot] }, runtime: () => rt, runtimes: new Map([[bot.id, rt]]) }
  const launched = []
  const manager = new ScriptManager({ dir, botManager, sandbox() {
    let finish
    const promise = new Promise((resolve) => { finish = resolve })
    launched.push({ finish })
    return { promise, kill: () => finish({ ok: false }) }
  } })
  let mono = 1000
  manager.triggers.monotonic = () => mono
  try {
    const { id } = manager.create('Modes')
    const draft = manager.saveDraft(id, { baseVersion: 1, source: 'log("mode")' })
    manager.publish(id, { basePublished: 0, draftVersion: draft.version })
    manager.saveAttachment(bot.id, id, { trigger: 'manual', intervalMs: 500 })
    const add = (fields) => manager.triggers.edit(bot.id, id, 'POST', null, { type: 'chat', enabled: true, ...fields })
    const rules = () => manager.listAttachments(bot.id)[0].rules
    add({ contains: 'exact target', match: 'exact' })
    add({ contains: 'begin:', match: 'startsWith' })
    add({ contains: ':end', match: 'endsWith' })
    const send = async (text, sender = 'Alex') => {
      mono += 6000
      const count = launched.length
      const before = rules().map((rule) => rule.last)
      manager.receiveTrigger(bot, 1, { type: 'chat', sender, text })
      if (launched.length > count) {
        launched.at(-1).finish({ ok: true })
        await new Promise((resolve) => setImmediate(resolve))
        launched.pop()
      }
      return rules().map((rule, index) => rule.last !== before[index])
    }
    assert.deepEqual(await send('BEGIN: something'), [false, true, false])
    assert.deepEqual(await send('something :END'), [false, false, true])
    assert.deepEqual(await send('EXACT TARGET'), [true, false, false])
    assert.deepEqual(await send('different text'), [false, false, false])
    add({})
    assert.deepEqual(await send('anything at all', null), [false, false, false, true])
    assert.deepEqual(await send(''), [false, false, false, true])
    console.log('script triggers: contains, exact, startsWith, endsWith and blank-match-all passed')
  } finally {
    manager.cancelAll()
    rmSync(dir, { recursive: true, force: true })
  }
}

main().then(matchModes).catch((error) => { console.error(error); process.exitCode = 1 })
