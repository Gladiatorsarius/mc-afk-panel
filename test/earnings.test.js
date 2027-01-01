'use strict'

const assert = require('assert')
const { parseNumber, compilePattern, readAmount, validateConfig, ratePerHour, addSample, MAX_SAMPLES, createEarningsTracker } = require('../agent/earnings')

// ---- parsing ---------------------------------------------------------------
assert.equal(parseNumber('1,234.50'), 1234.5)
assert.equal(parseNumber('1.234,50'), 1234.5)
assert.equal(parseNumber('1234'), 1234)
assert.equal(parseNumber('$12,000'), 12000)
assert.equal(parseNumber('no digits'), null)
assert.equal(parseNumber(''), null)

// ---- pattern ---------------------------------------------------------------
const regex = compilePattern('balance:? ([\\d.,]+)')
assert.equal(readAmount('Your balance: 1,250.75 coins', regex), 1250.75)
assert.equal(readAmount('nothing to see', regex), null)
assert.equal(readAmount(undefined, regex), null)
assert.throws(() => compilePattern(''), /pattern is required/)
assert.throws(() => compilePattern('balance ([\\d.,]+'), /not a valid regular expression/)
assert.throws(() => compilePattern('balance \\d+'), /capture group/)

// ---- config ----------------------------------------------------------------
const config = validateConfig({ command: '/balance', intervalSeconds: 300, pattern: 'balance:? ([\\d.,]+)' })
assert.equal(config.command, '/balance')
assert.throws(() => validateConfig({ command: 'balance', intervalSeconds: 300, pattern: '(\\d+)' }), /must start with \//)
assert.throws(() => validateConfig({ command: '/b', intervalSeconds: 5, pattern: '(\\d+)' }), /intervalSeconds/)

// ---- rate ------------------------------------------------------------------
assert.equal(ratePerHour([]), null)
assert.equal(ratePerHour([{ at: 0, amount: 100 }]), null, 'one reading is not a rate')
assert.ok(Math.abs(ratePerHour([{ at: 0, amount: 100 }, { at: 1800000, amount: 250 }]) - 300) < 1e-6)
assert.equal(ratePerHour([{ at: 0, amount: 100 }, { at: 7200000, amount: 900 }]), null, 'only one sample inside the window is not a rate')
assert.ok(Math.abs(ratePerHour([{ at: 0, amount: 100 }, { at: 4200000, amount: 500 }, { at: 7200000, amount: 900 }]) - 480) < 1e-6, 'old samples fall out of the window')
assert.ok(Math.abs(ratePerHour([{ at: 0, amount: 100 }, { at: 10, amount: 90 }]) + 3600000) < 1e-6, 'a loss is negative')

// ---- samples ---------------------------------------------------------------
let samples = []
for (let i = 0; i < MAX_SAMPLES + 20; i++) samples = addSample(samples, { at: i, amount: i })
assert.equal(samples.length, MAX_SAMPLES)
assert.equal(samples.at(-1).amount, MAX_SAMPLES + 19)

// ---- tracker ---------------------------------------------------------------
let clock = 1000
const timers = []
const sent = []
const tracker = createEarningsTracker({
  now: () => clock,
  setInterval: (fn, ms) => { const timer = { fn, ms, unref() {} }; timers.push(timer); return timer },
  clearInterval: (timer) => { timer.cleared = true }
})

const first = tracker.start('b1', { command: '/bal', intervalSeconds: 120, pattern: 'bal:? ([\\d.,]+)' }, (command) => { sent.push(command); return true })
assert.deepEqual(sent, ['/bal'], 'the command goes out at once')
assert.equal(first.configured, true)
assert.equal(timers[0].ms, 120000, 'the timer uses the configured interval')

assert.equal(tracker.observe('b1', 'Bal: 100'), true, 'a reply inside the window is read')
assert.equal(tracker.observe('b1', 'Bal: 999'), false, 'the window closes after one reading')
assert.equal(tracker.snapshot('b1').lastAmount, 100)

clock += 600000
timers[0].fn()
assert.equal(sent.length, 2, 'the timer sends again')
clock += 60000 // past the reply window
assert.equal(tracker.observe('b1', 'Bal: 400'), false, 'a late reply is ignored')

// rate over the two samples
clock = 1000 + 1800000
timers[0].fn()
tracker.observe('b1', 'Bal: 250')
assert.equal(Math.round(tracker.snapshot('b1').ratePerHour), 300)

// offline bot reports instead of pretending
const offline = tracker.start('b2', { command: '/bal', intervalSeconds: 60, pattern: '(\\d+)' }, () => false)
assert.match(offline.lastError, /not connected/)

// stopping clears the timer and forget() drops the state
tracker.stop('b1')
assert.equal(timers[0].cleared, true, 'stopping clears that bot timer')
tracker.forget('b2')
assert.equal(tracker.snapshot('b2').configured, false)

console.log('earnings tests passed')
