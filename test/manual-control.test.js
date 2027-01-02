'use strict'

// Manual control from the live view: the panel drives the bot, and the agent
// takes the bot back after a bounded idle window so a closed tab can never
// leave it under manual control.
const assert = require('node:assert')
const { BotManager } = require('../agent/bots')
const { MANUAL_IDLE_MS } = require('../agent/live-view-control')

const state = { bots: [{ id: 'b1', name: '1', accountId: 'a', serverId: 's', desiredState: 'stopped', settings: {}, joinCommand: '' }] }
let changes = 0
const manager = new BotManager({
  state,
  saveNow() {},
  save() {},
  changed() { changes += 1 },
  log() {},
  logChanged() {},
  inventoryReset() {}
})
const bot = state.bots[0]

assert.strictEqual(manager.manualActive(bot.id), false, 'a fresh bot is on script control')
assert.strictEqual(manager.describe(bot).controlMode, 'script')
assert.strictEqual(manager.describe(bot).manualSecondsLeft, 0)

const until = manager.claimManual(bot.id, MANUAL_IDLE_MS)
assert.ok(until > Date.now(), 'claim returns the deadline')
assert.strictEqual(manager.manualActive(bot.id), true)
assert.strictEqual(manager.describe(bot).controlMode, 'manual')
assert.ok(manager.describe(bot).manualSecondsLeft > 0, 'the panel can count down the idle window')

// Returning control flips the mode back immediately.
manager.releaseManual(bot.id)
assert.strictEqual(manager.manualActive(bot.id), false)
assert.strictEqual(manager.describe(bot).controlMode, 'script')

// Unknown bots never throw.
assert.doesNotThrow(() => manager.claimManual('nope', 10))
assert.doesNotThrow(() => manager.releaseManual('nope'))

// The idle timer releases control on its own and tells the panel. Timers need
// the event loop, so this part waits instead of spinning.
;(async () => {
  const before = changes
  manager.claimManual(bot.id, 30)
  assert.strictEqual(manager.manualActive(bot.id), true)
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.strictEqual(manager.manualActive(bot.id), false, 'manual control expires on its own')
  assert.ok(changes > before, 'expiry notifies the panel')
  console.log('manual control tests passed')
})()
