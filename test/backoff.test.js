'use strict'

const assert = require('node:assert')
const { classifyFailure, nextDelay } = require('../agent/bots')

assert.equal(classifyFailure({ message: 'connection refused' }).cls, 'transient')
assert.equal(classifyFailure({ message: 'DNS lookup failed', spawned: false }).cls, 'transient')
assert.equal(classifyFailure({ kickReason: 'Please wait before reconnecting', spawned: false }).cls, 'join')
assert.equal(classifyFailure({ message: 'too fast', spawned: true }).cls, 'join')
assert.equal(classifyFailure({ kickReason: 'server restarting', spawned: true }).cls, 'transient')
assert.equal(classifyFailure({ message: 'unsupported version' }).cls, 'fatal')
assert.equal(classifyFailure({ message: 'not whitelisted' }).cls, 'fatal')
assert.equal(classifyFailure({ message: 'invalid token' }).cls, 'auth')

for (const [cls, expected] of [['transient', [30000, 60000, 120000, 300000]], ['join', [60000, 120000, 300000, 300000]]]) {
  expected.forEach((delay, attempt) => assert.equal(nextDelay(cls, attempt, () => 0.5), delay))
  assert.equal(nextDelay(cls, 99, () => 0.5), 300000)
  assert.equal(nextDelay(cls, 0, () => 0), cls === 'join' ? expected[0] : Math.round(expected[0] * 0.8))
  assert.equal(nextDelay(cls, 0, () => 1), Math.round(expected[0] * 1.2))
}

console.log('backoff tests passed')
