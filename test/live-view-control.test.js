'use strict'

const assert = require('assert')
const { createControls, MIN_INTERVAL, WALK_MS, JUMP_MS, MANUAL_IDLE_MS } = require('../agent/live-view-control')

function fakeBot(overrides = {}) {
  const calls = []
  return {
    calls,
    bot: Object.assign({
      version: '1.21.8',
      entity: { position: { x: 0, y: 64, z: 0 } },
      setControlState: (state, value) => calls.push([state, value]),
      look: (yaw, pitch, force) => calls.push(['look', yaw, pitch, force])
    }, overrides)
  }
}

let clock = 0
const timers = []
const controls = createControls({
  now: () => clock,
  setTimer: (fn, ms) => { const timer = { fn, ms, unref() {} }; timers.push(timer); return timer },
  clearTimer: (timer) => { timer.cleared = true }
})
const { bot, calls } = fakeBot()

assert.deepEqual(controls.apply('b1', bot, 'walk'), { ok: true, action: 'walk', duration: WALK_MS })
assert.deepEqual(calls, [['forward', true]], 'walk presses forward')
assert.equal(timers[0].ms, WALK_MS, 'walk releases on its own')
timers[0].fn()
assert.deepEqual(calls.at(-1), ['forward', false], 'walk releases forward')

clock += MIN_INTERVAL + 1
assert.deepEqual(controls.apply('b1', bot, 'jump'), { ok: true, action: 'jump', duration: JUMP_MS })
assert.deepEqual(calls.at(-1), ['jump', true], 'jump presses jump')
timers.at(-1).fn()
assert.deepEqual(calls.at(-1), ['jump', false], 'jump releases')

clock += MIN_INTERVAL + 1
const before = calls.length
assert.deepEqual(controls.apply('b1', bot, 'look', { yaw: 1, pitch: -0.5 }), { ok: true, action: 'look' })
assert.deepEqual(calls.slice(before), [['look', 1, -0.5, false]], 'look is applied once')

// rate limit
assert.match(controls.apply('b1', bot, 'walk').error, new RegExp(String(MIN_INTERVAL)))
clock += MIN_INTERVAL + 1

// a second burst replaces the first and the first releases
const first = timers.length
controls.apply('b1', bot, 'walk')
const firstTimer = timers[first]
clock += MIN_INTERVAL + 1
controls.apply('b1', bot, 'jump')
assert.equal(firstTimer.cleared, true, 'starting a new burst cancels the old one')

// stop releases whatever is running
clock += MIN_INTERVAL + 1
controls.apply('b1', bot, 'walk')
const stopAt = calls.length
assert.deepEqual(controls.apply('b1', bot, 'stop'), { ok: true, action: 'stop' })
assert.deepEqual(calls.slice(stopAt), [['forward', false]], 'stop releases the held state')

// guards
clock += MIN_INTERVAL + 1
assert.match(controls.apply('b2', null, 'walk').error, /No bot/)
assert.match(controls.apply('b3', fakeBot({ version: '1.20.4' }).bot, 'walk').error, /1\.21\.8/)
assert.match(controls.apply('b4', fakeBot({ entity: null }).bot, 'walk').error, /not in a world/)
assert.match(controls.apply('b5', bot, 'look', { yaw: 'x', pitch: 0 }).error, /numeric yaw/)
assert.match(controls.apply('b5', bot, 'fly').error, /Unknown action/)

// look clamps to a legal rotation
clock += MIN_INTERVAL + 1
const looked = []
const clamped = fakeBot({ look: (yaw, pitch) => looked.push([yaw, pitch]) }).bot
controls.apply('b6', clamped, 'look', { yaw: 99, pitch: -99 })
assert.deepEqual(looked, [[Math.PI, -Math.PI]])

// stopAll clears a running burst (viewer closed)
clock += MIN_INTERVAL + 1
controls.apply('b7', bot, 'walk')
const cleared = calls.length
controls.stopAll()
assert.deepEqual(calls.slice(cleared), [['forward', false]])

// back steps backwards for the same burst as forward
clock += MIN_INTERVAL + 1
const backAt = calls.length
const backed = controls.apply('b8', bot, 'back')
assert.strictEqual(backed.ok, true)
assert.strictEqual(backed.duration, WALK_MS)
assert.deepEqual(calls.slice(backAt), [['back', true]])

// manual control hands the bot back after a bounded idle window
assert.strictEqual(MANUAL_IDLE_MS, 15000)

console.log('live-view control tests passed')
