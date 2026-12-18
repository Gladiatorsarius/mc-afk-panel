'use strict'

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const SESSION_IDLE_MS = 24 * 60 * 60 * 1000
const SESSION_ABSOLUTE_MS = 7 * 24 * 60 * 60 * 1000
const LOGIN_LIMIT = 5
const LOGIN_WINDOW_MS = 60 * 1000
const LOGIN_LOCK_MS = 60 * 1000

function normalizeIp(ip) {
  const value = String(ip || '').trim()
  if (!value) return 'unknown'
  return value.startsWith('::ffff:') ? value.slice(7) : value
}

function readJson(file, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    try { fs.chmodSync(file, 0o600) } catch {}
    return parsed
  } catch {
    return fallback
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
    fs.chmodSync(tmp, 0o600)
    fs.renameSync(tmp, file)
    fs.chmodSync(file, 0o600)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch {}
    throw err
  }
}

// ---- server-side sessions --------------------------------------------------

function createSessionStore({
  file,
  now = Date.now,
  idleMs = SESSION_IDLE_MS,
  absoluteMs = SESSION_ABSOLUTE_MS,
  onExpire = () => {},
  setTimer = setTimeout,
  clearTimer = clearTimeout
}) {
  const sessions = Object.create(null)
  const loaded = readJson(file, null)
  if (loaded && typeof loaded === 'object' && loaded.sessions && typeof loaded.sessions === 'object') {
    for (const [id, record] of Object.entries(loaded.sessions)) {
      if (!record || !Number.isFinite(record.createdAt) || !Number.isFinite(record.lastSeenAt)) continue
      sessions[id] = { createdAt: record.createdAt, lastSeenAt: record.lastSeenAt }
    }
  }
  let timer = null

  function save() {
    writeJson(file, { version: 1, sessions })
  }

  function isExpired(record, at) {
    return at - record.createdAt >= absoluteMs || at - record.lastSeenAt >= idleMs
  }

  function expireAt(at) {
    const expired = []
    for (const [id, record] of Object.entries(sessions)) {
      if (!isExpired(record, at)) continue
      delete sessions[id]
      expired.push(id)
    }
    if (!expired.length) return
    try { save() } catch (err) { console.error(`session expiry save failed: ${err.message}`) }
    for (const id of expired) {
      try { onExpire(id) } catch (err) { console.error(`session expiry callback failed: ${err.message}`) }
    }
  }

  function schedule() {
    if (timer) {
      clearTimer(timer)
      timer = null
    }
    let deadline = Infinity
    for (const record of Object.values(sessions)) {
      deadline = Math.min(deadline, record.createdAt + absoluteMs, record.lastSeenAt + idleMs)
    }
    if (!Number.isFinite(deadline)) return
    timer = setTimer(expire, Math.max(0, deadline - now()))
    if (timer && typeof timer.unref === 'function') timer.unref()
  }

  function expire() {
    timer = null
    try { expireAt(now()) } catch (err) { console.error(`session expiry failed: ${err.message}`) }
    schedule()
  }

  schedule()

  return {
    create(id) {
      const at = now()
      expireAt(at)
      sessions[id] = { createdAt: at, lastSeenAt: at }
      save()
      schedule()
    },
    verify(id) {
      if (!id) return null
      const at = now()
      expireAt(at)
      if (!sessions[id]) {
        schedule()
        return null
      }
      sessions[id].lastSeenAt = Math.max(sessions[id].lastSeenAt, at)
      save()
      schedule()
      return { ...sessions[id] }
    },
    // Authorize background reads without treating them as user activity. The
    // normal expiry timer still removes expired records and closes responses.
    verifyPassive(id) {
      const record = sessions[id]
      return !!record && !isExpired(record, now())
    },
    delete(id) {
      if (!sessions[id]) return false
      delete sessions[id]
      save()
      schedule()
      return true
    },
    deleteAll() {
      for (const id of Object.keys(sessions)) delete sessions[id]
      save()
      schedule()
    }
  }
}

// ---- per-IP login limiter --------------------------------------------------

function createLoginLimiter({ file, now = Date.now }) {
  const attempts = Object.create(null)
  const loaded = readJson(file, null)
  if (loaded && typeof loaded === 'object' && loaded.attempts && typeof loaded.attempts === 'object') {
    for (const [ip, entry] of Object.entries(loaded.attempts)) {
      if (!entry || !Number.isFinite(entry.failures) || !Number.isFinite(entry.windowStartedAt) || !Number.isFinite(entry.lockedUntil)) continue
      attempts[normalizeIp(ip)] = {
        failures: entry.failures,
        windowStartedAt: entry.windowStartedAt,
        lockedUntil: entry.lockedUntil
      }
    }
  }

  function save() {
    writeJson(file, { version: 1, attempts })
  }

  function stale(entry, at) {
    if (entry.lockedUntil > at) return false
    if (entry.lockedUntil > 0) return true
    return at - entry.windowStartedAt >= LOGIN_WINDOW_MS
  }

  function prune(at) {
    let changed = false
    for (const [ip, entry] of Object.entries(attempts)) {
      if (stale(entry, at)) {
        delete attempts[ip]
        changed = true
      }
    }
    return changed
  }

  return {
    blockedUntil(ip) {
      const key = normalizeIp(ip)
      const entry = attempts[key]
      if (!entry) return 0
      const at = now()
      if (entry.lockedUntil > at) return entry.lockedUntil
      if (prune(at)) save()
      return 0
    },
    fail(ip) {
      const key = normalizeIp(ip)
      const at = now()
      if (attempts[key] && attempts[key].lockedUntil > at) {
        return { locked: true, lockedUntil: attempts[key].lockedUntil }
      }
      prune(at)
      let entry = attempts[key]
      if (!entry || at - entry.windowStartedAt >= LOGIN_WINDOW_MS) {
        entry = { failures: 0, windowStartedAt: at, lockedUntil: 0 }
        attempts[key] = entry
      }
      entry.failures += 1
      if (entry.failures >= LOGIN_LIMIT) entry.lockedUntil = at + LOGIN_LOCK_MS
      save()
      return { locked: entry.lockedUntil > at, lockedUntil: entry.lockedUntil }
    },
    succeed(ip) {
      const key = normalizeIp(ip)
      const at = now()
      let changed = prune(at)
      if (attempts[key]) {
        delete attempts[key]
        changed = true
      }
      if (changed) save()
    }
  }
}

// ---- security log ----------------------------------------------------------

function createSecurityLog({ file, now = Date.now }) {
  return {
    write(event, ip) {
      const line = JSON.stringify({ time: new Date(now()).toISOString(), event, ip: normalizeIp(ip) }) + '\n'
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
        fs.appendFileSync(file, line, { mode: 0o600 })
        fs.chmodSync(file, 0o600)
      } catch (err) {
        console.error(`security log write failed: ${err.message}`)
      }
    }
  }
}

module.exports = {
  SESSION_IDLE_MS,
  SESSION_ABSOLUTE_MS,
  LOGIN_LIMIT,
  LOGIN_WINDOW_MS,
  LOGIN_LOCK_MS,
  normalizeIp,
  createSessionStore,
  createLoginLimiter,
  createSecurityLog
}
