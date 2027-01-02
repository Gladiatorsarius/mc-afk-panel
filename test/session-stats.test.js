'use strict'

const assert = require('node:assert')
const { noteSessionStart, noteKick, sessionStats } = require('../agent/bots')

function fresh() {
  return { sessionStartedAt: 0, reconnects: 0, kickDay: '', kicksToday: 0, lastKickAt: 0, lastKickReason: '' }
}

// First join is a session start, not a reconnect.
const stats = fresh()
noteSessionStart(stats, 1000)
assert.strictEqual(stats.sessionStartedAt, 1000)
assert.strictEqual(stats.reconnects, 0)

// Every later join counts as a reconnect.
noteSessionStart(stats, 5000)
noteSessionStart(stats, 9000)
assert.strictEqual(stats.sessionStartedAt, 9000)
assert.strictEqual(stats.reconnects, 2)

// Kicks are counted per UTC day and keep the last reason.
const kicked = fresh()
noteKick(kicked, 'You are already on the server!', Date.UTC(2027, 0, 2, 1, 0, 0))
noteKick(kicked, 'Server is full', Date.UTC(2027, 0, 2, 2, 0, 0))
assert.strictEqual(kicked.kicksToday, 2)
assert.strictEqual(kicked.lastKickReason, 'Server is full')
assert.strictEqual(sessionStats(kicked, Date.UTC(2027, 0, 2, 3, 0, 0)).kicksToday, 2)

// A new day resets the daily counter but keeps the last kick for context.
assert.strictEqual(sessionStats(kicked, Date.UTC(2027, 0, 3, 0, 30, 0)).kicksToday, 0)
assert.strictEqual(sessionStats(kicked, Date.UTC(2027, 0, 3, 0, 30, 0)).lastKickReason, 'Server is full')

// Reasons are clipped so a long kick message cannot bloat the state payload.
const long = fresh()
noteKick(long, 'x'.repeat(400), Date.UTC(2027, 0, 2, 1, 0, 0))
assert.strictEqual(long.lastKickReason.length, 300)

// A missing stats object never throws.
assert.doesNotThrow(() => noteKick(undefined, 'nope'))
assert.deepStrictEqual(sessionStats(undefined), {
  sessionStartedAt: null,
  reconnects: 0,
  kicksToday: 0,
  lastKickReason: null,
  lastKickAt: null
})

console.log('session-stats: ok')
