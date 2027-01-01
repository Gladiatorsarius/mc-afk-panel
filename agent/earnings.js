'use strict'

// Money per hour from a command the user already runs on their server. Nothing
// here knows any server's wording: the user supplies the command and a pattern
// with one capture group, and this module only turns that into numbers.

const MAX_SAMPLES = 240 // About two hours at the fastest allowed interval.
const MIN_INTERVAL = 30
const MAX_INTERVAL = 3600
const MAX_PATTERN = 200
const MAX_COMMAND = 200

function parseNumber(raw) {
  // Accept "1,234.50", "1.234,50" and "1234" and return 1234.5 or null.
  const text = String(raw).replace(/[^\d.,-]/g, '')
  if (!/\d/.test(text)) return null
  const lastComma = text.lastIndexOf(',')
  const lastDot = text.lastIndexOf('.')
  let normalised = text
  if (lastComma !== -1 && lastDot !== -1) {
    const decimal = lastComma > lastDot ? ',' : '.'
    const thousands = decimal === ',' ? '.' : ','
    normalised = text.split(thousands).join('').replace(decimal, '.')
  } else if (lastComma !== -1) {
    const decimals = text.length - lastComma - 1
    normalised = decimals > 0 && decimals <= 2 ? text.replace(',', '.') : text.split(',').join('')
  } else if (lastDot !== -1) {
    const decimals = text.length - lastDot - 1
    normalised = decimals > 0 && decimals <= 2 ? text : text.split('.').join('')
  }
  const value = Number(normalised)
  return Number.isFinite(value) ? value : null
}

// A capture group is an unescaped "(" that is not part of a "(?" construct.
function hasCaptureGroup(source) {
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\\') { i++; continue }
    if (source[i] === '(' && source[i + 1] !== '?') return true
  }
  return false
}

function compilePattern(pattern) {
  if (typeof pattern !== 'string' || !pattern.trim()) throw new Error('pattern is required')
  if (pattern.length > MAX_PATTERN) throw new Error('pattern is too long')
  let regex
  try {
    regex = new RegExp(pattern, 'i')
  } catch {
    throw new Error('pattern is not a valid regular expression')
  }
  if (!hasCaptureGroup(pattern)) throw new Error('pattern needs one capture group around the amount')
  return regex
}

// Returns the amount found in one chat line, or null when the line does not
// match. The first capture group is the number.
function readAmount(line, regex) {
  if (typeof line !== 'string') return null
  const match = regex.exec(line)
  if (!match || match[1] === undefined) return null
  return parseNumber(match[1])
}

function validateConfig(config = {}) {
  const command = String(config.command || '').trim()
  if (!command) throw new Error('command is required')
  if (command.length > MAX_COMMAND) throw new Error('command is too long')
  if (!command.startsWith('/')) throw new Error('command must start with /')
  const intervalSeconds = config.intervalSeconds
  if (!Number.isInteger(intervalSeconds) || intervalSeconds < MIN_INTERVAL || intervalSeconds > MAX_INTERVAL) {
    throw new Error(`intervalSeconds must be an integer from ${MIN_INTERVAL} to ${MAX_INTERVAL}`)
  }
  const regex = compilePattern(config.pattern)
  return { command, intervalSeconds, pattern: config.pattern, regex }
}

// Samples are { at, amount }. The rate uses the oldest and newest sample inside
// the window, so a single reading never claims a rate.
function ratePerHour(samples, windowMs = 3600 * 1000) {
  if (!Array.isArray(samples) || samples.length < 2) return null
  const sorted = [...samples].sort((a, b) => a.at - b.at)
  const newest = sorted[sorted.length - 1]
  const cutoff = newest.at - windowMs
  const inside = sorted.filter((sample) => sample.at >= cutoff)
  if (inside.length < 2) return null
  const first = inside[0]
  const span = newest.at - first.at
  if (span <= 0) return null
  return ((newest.amount - first.amount) / span) * 3600 * 1000
}

function addSample(samples, sample) {
  const next = Array.isArray(samples) ? samples.slice() : []
  next.push({ at: sample.at, amount: sample.amount })
  next.sort((a, b) => a.at - b.at)
  return next.slice(-MAX_SAMPLES)
}

module.exports = { parseNumber, compilePattern, readAmount, validateConfig, ratePerHour, addSample, MAX_SAMPLES, MIN_INTERVAL, MAX_INTERVAL }

// One tracker per agent. It only sends the user's command and reads the reply:
// no server-specific wording lives here.
function createEarningsTracker({ now = Date.now, setInterval: setIntervalFn = setInterval, clearInterval: clearIntervalFn = clearInterval, replyWindowMs = 10000 } = {}) {
  const state = new Map()

  function entry(botId) {
    if (!state.has(botId)) state.set(botId, { config: null, regex: null, samples: [], timer: null, pendingUntil: 0, lastError: '', lastLine: '' })
    return state.get(botId)
  }

  function stop(botId) {
    const current = state.get(botId)
    if (!current) return
    if (current.timer) clearIntervalFn(current.timer)
    current.timer = null
    current.pendingUntil = 0
  }

  // send(command) returns true when the command went out. It must not throw.
  function start(botId, config, send) {
    const valid = validateConfig(config)
    const current = entry(botId)
    stop(botId)
    current.config = { command: valid.command, intervalSeconds: valid.intervalSeconds, pattern: valid.pattern }
    current.regex = valid.regex
    current.lastError = ''
    const tick = () => {
      try {
        if (send(valid.command)) {
          current.pendingUntil = now() + replyWindowMs
        } else {
          current.lastError = 'the bot is not connected'
        }
      } catch {
        current.lastError = 'the command could not be sent'
      }
    }
    tick()
    current.timer = setIntervalFn(tick, valid.intervalSeconds * 1000)
    if (current.timer && typeof current.timer.unref === 'function') current.timer.unref()
    return snapshotOf(botId)
  }

  function snapshotOf(botId) {
    const current = state.get(botId)
    if (!current) return { configured: false, samples: [], ratePerHour: null }
    const last = current.samples[current.samples.length - 1] || null
    return {
      configured: !!current.config,
      config: current.config,
      samples: current.samples,
      ratePerHour: ratePerHour(current.samples),
      lastAmount: last ? last.amount : null,
      lastAt: last ? last.at : null,
      lastError: current.lastError
    }
  }

  // Called for every chat line the bot sees. Returns true when the line was
  // read as a balance reply.
  function observe(botId, line) {
    const current = state.get(botId)
    if (!current || !current.regex) return false
    if (now() > current.pendingUntil) return false
    const amount = readAmount(line, current.regex)
    if (amount === null) return false
    current.samples = addSample(current.samples, { at: now(), amount })
    current.pendingUntil = 0
    current.lastError = ''
    current.lastLine = String(line).slice(0, 200)
    return true
  }

  return { start, stop, observe, snapshot: snapshotOf, forget(botId) { stop(botId); state.delete(botId) } }
}

module.exports.createEarningsTracker = createEarningsTracker
