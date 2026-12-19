'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const mineflayer = require('mineflayer')
const { BotManager } = require('../agent/bots')
const { ScriptManager } = require('../agent/scripts')

function nextTurn() {
  return new Promise((resolve) => setImmediate(resolve))
}

function heldClick() {
  let release
  const promise = new Promise((resolve) => { release = resolve })
  return { promise, release }
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-script-actions-'))
  const bot = { id: 'bot', name: 'Test', joinCommand: '/start', settings: { joinDelayMs: 40, extraCommands: ['/extra'] } }
  const bots = new BotManager({ state: { bots: [bot] }, log() {}, emit() {}, saveNow() {}, changed() {} })
  const rt = bots.runtime(bot)
  const sent = []
  const client = new EventEmitter()
  client.chat = (msg) => { sent.push(msg) }
  client.QUICK_BAR_START = 36
  client.currentWindow = { id: 1, slots: Array(45).fill(null) }
  client.quit = () => client.emit('end', 'test stopped')
  const createBot = mineflayer.createBot
  mineflayer.createBot = () => client
  let call
  let finish
  const scripts = new ScriptManager({ dir, botManager: bots, sandbox(options) {
    call = options.call
    const promise = new Promise((resolve) => { finish = resolve })
    return { promise, kill: () => finish({ ok: true }) }
  } })

  try {
    const { id } = scripts.create('Order check')
    const draft = scripts.saveDraft(id, { baseVersion: 1, source: 'log("test")' })
    scripts.publish(id, { draftVersion: draft.version, basePublished: 0 })
    const connecting = bots.connectAs(bot, rt, { host: 'unused', port: 25565 }, { id: 'fake' }, '1.20.4')
    client.emit('spawn')
    await connecting
    client.emit('windowOpen', client.currentWindow)
    assert.throws(() => scripts.startRun(id, bot.id), { status: 409, message: /startup/ })
    assert.deepEqual(sent, [])
    await new Promise((resolve) => setTimeout(resolve, bot.settings.joinDelayMs + 10))
    assert.deepEqual(sent, ['/start', '/extra'])
    const { runId } = scripts.startRun(id, bot.id)

    const first = heldClick()
    client.clickWindow = (slot) => { sent.push(`click:${slot}`); return first.promise }
    const click = (slot) => call('clickSlot', { token: 1, slot, button: 0, mode: 0 })
    const wait = call('waitForChat', { timeoutMs: 1000 })
    const initial = click(0)
    const stale = assert.rejects(click(1), { code: 'STALE_WINDOW' })
    const chat = call('chat', { text: '/later' })
    await nextTurn()
    assert.deepEqual(sent, ['/start', '/extra', 'click:0'])
    client.emit('chat', 'Tester', 'ready')
    assert.equal((await wait).message, 'ready')
    client.currentWindow = { id: 1, slots: Array(45).fill(null) }
    rt.windowBinding = { window: client.currentWindow, generation: 1, id: 1, token: 2 }
    first.release()
    await Promise.all([initial, stale, chat])
    assert.deepEqual(sent, ['/start', '/extra', 'click:0', '/later'])

    const waits = Array.from({ length: 32 }, () => call('waitForChat', { timeoutMs: 1000 }))
    await assert.rejects(call('waitForChat', { timeoutMs: 1000 }), { code: 'BUSY' })
    client.emit('chat', 'Tester', 'wait cap cleared')
    assert.ok((await Promise.all(waits)).every((entry) => entry.message === 'wait cap cleared'))

    client.lastDigTime = Date.now()
    await assert.rejects(call('clickSlot', { token: 2, slot: 36, button: 0, mode: 0 }), { code: 'BUSY' })
    client.lastDigTime = null

    const closedOverWindow = client.currentWindow
    const originalBinding = rt.windowBinding
    const largeSlots = Array(90).fill(null)
    largeSlots[89] = { name: 'cobblestone', count: 3 }
    client.currentWindow = { id: 1, slots: largeSlots }
    rt.windowBinding = { window: client.currentWindow, generation: 1, id: 1, token: 3 }
    const largeClick = (slot) => call('clickSlot', { token: 3, slot, button: 0, mode: 1 })
    const largeSnapshot = (await call('snapshot', {})).window
    assert.equal(largeSnapshot.slots.length, 90)
    assert.deepEqual(largeSnapshot.slots[89], { name: 'cobblestone', count: 3, slot: 89, displayName: '' })
    assert.equal((await call('waitForWindow', {})).slots.length, 90)
    await largeClick(89)
    assert.equal(sent.at(-1), 'click:89')
    largeSlots.push({ name: 'out_of_scope', count: 1 })
    assert.equal((await call('snapshot', {})).window.slots.length, 90)
    await assert.rejects(largeClick(90), { code: 'INVALID_PARAMS' })
    await assert.rejects(largeClick(-1), { code: 'INVALID_PARAMS' })
    client.currentWindow = closedOverWindow
    rt.windowBinding = originalBinding
    await assert.rejects(largeClick(89), { code: 'STALE_WINDOW' })
    await assert.rejects(call('clickSlot', { token: 2, slot: 89, button: 0, mode: 1 }), { code: 'INVALID_PARAMS' })
    assert.equal(sent.includes('click:90'), false)

    const held = heldClick()
    client.clickWindow = () => held.promise
    const inflight = call('clickSlot', { token: 2, slot: 0, button: 0, mode: 0 })
    const canceled = assert.rejects(call('chat', { text: '/never' }), { code: 'CANCELLED' })
    await nextTurn()
    scripts.cancelRun(runId)
    assert.equal(rt.scriptReservation.runId, runId)
    held.release()
    await Promise.all([inflight, canceled])
    assert.equal(rt.scriptReservation, null)
    assert.equal(sent.includes('/never'), false)

    // A replacement connection must finish its own startup even if the last one did.
    rt.connectionGeneration++
    assert.throws(() => scripts.startRun(id, bot.id), { status: 409, message: /startup/ })
  } finally {
    scripts.cancelAll()
    bots.stop(bot)
    mineflayer.createBot = createBot
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

main().then(() => console.log('script startup, action ordering, and six-row window bounds passed')).catch((err) => {
  console.error(err)
  process.exitCode = 1
})
