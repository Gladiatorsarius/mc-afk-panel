'use strict'

// Short, one-shot movements from the live view. Nothing here holds a key down:
// every burst releases itself, so a closed tab can never leave the bot walking.
const VERSION = '1.21.8'
const MIN_INTERVAL = 400 // One action per bot per 400ms.
const WALK_MS = 700
const JUMP_MS = 250
const MAX_LOOK = Math.PI
// How long manual control survives without input before the script gets the bot back.
const MANUAL_IDLE_MS = 15000

const STATE = { walk: 'forward', jump: 'jump', back: 'back' }

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function clamp(value, limit) {
  return Math.max(-limit, Math.min(limit, value))
}

function createControls({ now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const pending = new Map() // botId -> { state, timer }
  const lastAction = new Map() // botId -> timestamp

  function release(botId) {
    const burst = pending.get(botId)
    if (!burst) return
    clearTimer(burst.timer)
    pending.delete(botId)
    if (burst.bot && burst.bot.setControlState) burst.bot.setControlState(burst.state, false)
  }

  function start(botId, bot, state, duration) {
    release(botId)
    bot.setControlState(state, true)
    const burst = { bot, state, timer: null }
    burst.timer = setTimer(() => {
      const current = pending.get(botId)
      if (current !== burst) return
      pending.delete(botId)
      if (bot.setControlState) bot.setControlState(state, false)
    }, duration)
    if (burst.timer && typeof burst.timer.unref === 'function') burst.timer.unref()
    pending.set(botId, burst)
  }

  // Returns { ok: true } or { error } with a message the panel can show.
  function apply(botId, bot, action, params = {}) {
    if (!bot) return { error: 'No bot with that id.' }
    if (bot.version !== VERSION) return { error: 'Controls are available on Java 1.21.8.' }
    if (!bot.entity) return { error: 'The bot is not in a world.' }
    const at = now()
    // Stop is the safety action: it is never rate limited.
    if (action === 'stop') {
      release(botId)
      lastAction.set(botId, at)
      return { ok: true, action: 'stop' }
    }
    const previous = lastAction.get(botId)
    if (previous !== undefined && at - previous < MIN_INTERVAL) {
      return { error: 'Slow down: one move every ' + MIN_INTERVAL + 'ms.' }
    }
    if (action === 'walk' || action === 'jump' || action === 'back') {
      const state = STATE[action]
      if (typeof bot.setControlState !== 'function') return { error: 'This bot cannot be moved.' }
      const duration = action === 'jump' ? JUMP_MS : WALK_MS
      start(botId, bot, state, duration)
      lastAction.set(botId, at)
      return { ok: true, action, duration }
    }
    if (action === 'look') {
      const { yaw, pitch } = params
      if (!finite(yaw) || !finite(pitch)) return { error: 'look needs numeric yaw and pitch.' }
      if (typeof bot.look !== 'function') return { error: 'This bot cannot look around.' }
      release(botId)
      bot.look(clamp(yaw, MAX_LOOK), clamp(pitch, MAX_LOOK), false)
      lastAction.set(botId, at)
      return { ok: true, action: 'look' }
    }
    return { error: 'Unknown action.' }
  }

  function stopAll() {
    for (const botId of [...pending.keys()]) release(botId)
  }

  return { apply, stopAll, release }
}

module.exports = { createControls, MIN_INTERVAL, WALK_MS, JUMP_MS, VERSION, MANUAL_IDLE_MS }
