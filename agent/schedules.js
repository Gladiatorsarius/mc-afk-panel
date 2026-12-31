'use strict'

const { randomBytes } = require('node:crypto')
const { Temporal } = require('@js-temporal/polyfill')

const LIMIT = 12
const GRACE_MS = 60_000
const RETRY_MS = 30_000
const ACTIONS = ['start', 'stop', 'commands', 'window']
const PRIORITY = { start: 0, commands: 1, stop: 2 }
const REPEATS = { once: 0, daily: 1, weekly: 7 }
const CLOCK_FIELDS = ['action', 'repeat', 'date', 'time', 'zone', 'endTime']
const nextEdges = new WeakMap()
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/

function config(body) {
  if (!body || !ACTIONS.includes(body.action) || typeof body.repeat !== 'string' || !Object.hasOwn(REPEATS, body.repeat)) {
    throw new Error('Choose a valid action and repeat interval.')
  }
  const { action, endTime, commands } = body
  const { repeat, date, time, zone } = clockConfig(body)
  const fields = { action, repeat, date, time, zone }
  if (action === 'window') {
    if (typeof endTime !== 'string' || !TIME.test(endTime) || endTime === time) {
      throw new Error('Enter a valid end time different from the start time.')
    }
    fields.endTime = endTime
  }
  if (action === 'commands') {
    if (!Array.isArray(commands) || !commands.length || commands.length > 10 || commands.some((line) =>
      typeof line !== 'string' || !line.trim() || line.trim().length > 256 || /[\x00-\x1f\x7f]/.test(line))) {
      throw new Error('Enter 1–10 commands, one per line, up to 256 characters each.')
    }
    fields.commands = commands.map((line) => line.trim())
  }
  return fields
}

function clockConfig({ repeat, date, time, zone }) {
  if (typeof repeat !== 'string' || !Object.hasOwn(REPEATS, repeat)) throw new Error('Choose a valid repeat interval.')
  if (typeof date !== 'string' || !/^20\d\d-\d\d-\d\d$/.test(date)) throw new Error('Enter a valid date (2000–2099).')
  try { Temporal.PlainDate.from(date) } catch { throw new Error('Enter a valid date.') }
  if (typeof time !== 'string' || !TIME.test(time)) throw new Error('Enter a valid time.')
  if (typeof zone !== 'string' || zone.length > 64 || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(zone)) {
    throw new Error('Enter an IANA time zone, such as Europe/Berlin or UTC.')
  }
  let canonicalZone
  try {
    canonicalZone = new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone
  } catch { throw new Error('Enter an IANA time zone, such as Europe/Berlin or UTC.') }
  return { repeat, date, time, zone: canonicalZone }
}

function wallTime(day, time, zone) {
  const wall = day.toPlainDateTime(time)
  const earlier = wall.toZonedDateTime(zone, { disambiguation: 'earlier' })
  if (earlier.toPlainDateTime().equals(wall)) return earlier.epochMilliseconds
  // In a clock gap use its first valid instant, not an hour after the desired time.
  return earlier.getTimeZoneTransition('next').epochMilliseconds
}

function edge(schedule, reference, direction, startsOnly = false) {
  const anchor = Temporal.PlainDate.from(schedule.date)
  const step = REPEATS[schedule.repeat]
  const localDate = Temporal.Instant.fromEpochMilliseconds(reference).toZonedDateTimeISO(schedule.zone).toPlainDate()
  const index = step ? Math.max(0, Math.floor(anchor.until(localDate).days / step)) : 0
  let best = null
  function consider(at, action) {
    const eligible = direction === 1 ? at > reference : at <= reference
    const closer = !best || (direction === 1 ? at < best.at : at > best.at)
    if (eligible && (closer || (at === best.at && action === 'start'))) {
      best = { at, action }
    }
  }
  // Only examine neighboring occurrences. The lookback covers overnight windows and the lookahead covers a DST-collapsed window.
  for (let offset = step ? Math.max(0, index - 2) : 0; offset <= (step ? index + 2 : 0); offset++) {
    const day = anchor.add({ days: offset * step })
    const at = wallTime(day, schedule.time, schedule.zone)
    if (schedule.action !== 'window') {
      consider(at, schedule.action)
      continue
    }
    const stopDay = schedule.endTime < schedule.time ? day.add({ days: 1 }) : day
    const stop = wallTime(stopDay, schedule.endTime, schedule.zone)
    if (stop <= at) continue
    consider(at, 'start')
    if (!startsOnly) consider(stop, 'stop')
  }
  return best
}

function arm(fields, now, consumedAt = 0) {
  const after = Math.max(now, consumedAt)
  const first = edge(fields, after, 1, true)
  if (!first) throw new Error(after > now ? 'Choose a start time after the last recorded run.' : 'Choose a start date and time in the future.')
  return fields.action === 'window' ? first.at - 1 : after
}

function nextEdge(schedule) {
  if (!schedule.enabled) return null
  if (!nextEdges.has(schedule)) nextEdges.set(schedule, edge(schedule, schedule.cursor, 1))
  return nextEdges.get(schedule)
}

function cleanResult(value) {
  if (!value || !Number.isSafeInteger(value.at) || value.at < 0 || value.at >= Date.UTC(2200, 0, 1) ||
    !ACTIONS.includes(value.action) || typeof value.message !== 'string') return null
  return { at: value.at, action: value.action, message: value.message.slice(0, 120) }
}

function readSchedules(bot, pauseCommands) {
  if (!Array.isArray(bot.schedules)) return []
  const ids = new Set()
  const schedules = []
  for (const stored of bot.schedules.slice(0, LIMIT)) {
    try {
      if (!stored || typeof stored.id !== 'string' || !/^[a-f0-9]{16}$/.test(stored.id) || ids.has(stored.id) ||
        typeof stored.enabled !== 'boolean' || !Number.isSafeInteger(stored.cursor) || stored.cursor < 0 ||
        stored.cursor >= Date.UTC(2200, 0, 1)) continue
      const fields = config(stored)
      ids.add(stored.id)
      const last = cleanResult(stored.last)
      schedules.push({
        ...fields, id: stored.id, enabled: stored.enabled && !(pauseCommands && fields.action === 'commands'),
        cursor: Math.max(stored.cursor, last?.at || 0), last
      })
    } catch { /* An invalid on-disk schedule cannot be dispatched. */ }
  }
  return schedules
}

class Schedules {
  constructor({ state, saveNow, readOnly, prepare, changed, completed, log, pauseCommands = false }) {
    Object.assign(this, { state, saveNow, readOnly, prepare, changed, completed, log })
    this.wakeAt = 0
    this.retryAt = 0
    if (!readOnly()) for (const bot of state.bots) {
      if (bot.schedules !== undefined) bot.schedules = readSchedules(bot, pauseCommands)
    }
  }

  list(bot) {
    if (this.readOnly()) return []
    return (bot.schedules || []).map((entry) => {
      const { cursor, ...schedule } = entry
      return { ...schedule, next: nextEdge(entry) }
    })
  }

  edit(bot, method, id, body, now = Date.now()) {
    if (this.readOnly()) throw Object.assign(new Error('State uses a newer format; writes are disabled.'), { status: 409 })
    const current = bot.schedules || []
    const previous = current.find((entry) => entry.id === id)
    if (method !== 'POST' && !previous) throw Object.assign(new Error('Schedule not found.'), { status: 404 })
    let replacement
    if (method === 'PATCH') {
      if (!body || typeof body.enabled !== 'boolean') throw new Error('Choose whether the schedule is enabled.')
      if (body.enabled === previous.enabled) return
      replacement = { ...previous, enabled: body.enabled }
      if (body.enabled) replacement.cursor = Math.max(previous.cursor, arm(previous, now, previous.last?.at))
    } else if (method !== 'DELETE') {
      const fields = config(body)
      const enabled = previous ? previous.enabled : true
      const last = previous?.last || null
      // The last consumed instant survives edits and is distinct from an armed window's future cursor.
      const sameClock = previous && CLOCK_FIELDS.every((key) => previous[key] === fields[key])
      const cursor = sameClock ? previous.cursor : enabled ? arm(fields, now, last?.at) : Math.max(now, last?.at || 0)
      replacement = { ...fields, id: id || randomBytes(8).toString('hex'), enabled, cursor, last }
    }
    const schedules = method === 'POST' ? [...current, replacement] : current.flatMap((item) =>
      item !== previous ? [item] : replacement ? [replacement] : [])
    if (schedules.length > LIMIT) throw new Error(`A bot can have at most ${LIMIT} schedules.`)
    if (schedules.filter((item) => item.enabled && item.action === 'window' && nextEdge(item)).length > 1) {
      throw new Error('A bot can have only one active uptime window.')
    }
    if (!this.commit(bot, schedules)) {
      throw Object.assign(new Error('Schedules could not be saved; previous schedules kept.'), { status: 500 })
    }
    this.wakeAt = 0
  }

  commit(bot, schedules, desiredState = bot.desiredState) {
    const previous = bot.schedules
    const previousDesired = bot.desiredState
    bot.schedules = schedules
    bot.desiredState = desiredState
    if (!this.saveNow().committed) {
      bot.schedules = previous
      bot.desiredState = previousDesired
      return false
    }
    return true
  }

  record(bot, schedule, updates, desiredState) {
    return this.commit(bot, bot.schedules.map((item) => item.id === schedule.id ? { ...item, ...updates } : item), desiredState)
  }

  tick(now = Date.now()) {
    if (this.readOnly() || now < this.wakeAt || now < this.retryAt) return
    this.wakeAt = Infinity
    const due = []
    for (const bot of this.state.bots) for (const schedule of bot.schedules || []) {
      const next = nextEdge(schedule)
      if (!next) continue
      if (next.at > now) {
        this.wakeAt = Math.min(this.wakeAt, next.at)
        continue
      }
      // Coalesce old boundaries and missed jobs. In particular do not start an already closed window.
      const latest = edge(schedule, now, -1)
      due.push({ bot, schedule, latest: latest && latest.at >= next.at ? latest : next })
    }
    due.sort((left, right) => left.latest.at - right.latest.at || PRIORITY[left.latest.action] - PRIORITY[right.latest.action])
    for (const { bot, schedule, latest } of due) {
      if (!this.dispatch(bot, schedule, latest, now)) {
        this.wakeAt = 0
        this.retryAt = now + RETRY_MS
        return
      }
      const next = edge(schedule, latest.at, 1)
      if (next) this.wakeAt = Math.min(this.wakeAt, next.at)
    }
  }

  dispatch(bot, schedule, { at, action }, now) {
    const missed = schedule.action !== 'window' && now - at > GRACE_MS
    const plan = missed ? { message: 'Missed while the agent was unavailable' } : this.prepare(bot, action, schedule.commands)
    const last = { at, action, message: plan.message }
    // Consume the occurrence before sending anything. Saving desired state in the same write makes start/stop durable.
    if (!this.record(bot, schedule, { cursor: at, last }, plan.desiredState)) return false
    if (plan.run) {
      let result
      try { result = plan.run() } catch { result = { message: 'Action interrupted; not retried', completed: false } }
      const saved = !result || this.record(bot, schedule, { last: { ...last, message: result.message } })
      if (!saved) this.log(`could not save result of schedule ${schedule.id}; not retried`)
      if (saved && (!result || result.completed)) this.completed()
    }
    this.changed(bot.id)
    return true
  }
}

module.exports = { Schedules, config, clockConfig, edge, GRACE_MS }
