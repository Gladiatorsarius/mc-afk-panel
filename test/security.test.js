'use strict'

const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  SESSION_IDLE_MS,
  SESSION_ABSOLUTE_MS,
  LOGIN_LIMIT,
  LOGIN_WINDOW_MS,
  LOGIN_LOCK_MS,
  normalizeIp,
  createSessionStore,
  createLoginLimiter,
  createSecurityLog
} = require('../web/security')

const HOUR = 60 * 60 * 1000

function fileMode(file) {
  return fs.statSync(file).mode & 0o777
}

function readSessions(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8')).sessions
}

function testSessionLifecycle(dir) {
  const file = path.join(dir, 'sessions.json')
  let now = 1_000_000_000
  const clock = () => now
  const store = createSessionStore({ file, now: clock })

  const idleSession = 'a'.repeat(24)
  store.create(idleSession)
  assert.equal(fileMode(file), 0o600, 'sessions.json must be private')
  assert.equal(readSessions(file)[idleSession].createdAt, now)
  assert.ok(store.verify(idleSession))

  // Activity keeps the session alive past 24h, but 24h without activity expires it.
  now += SESSION_IDLE_MS - 1
  assert.ok(store.verify(idleSession))
  assert.equal(readSessions(file)[idleSession].lastSeenAt, now)
  now += SESSION_IDLE_MS
  assert.equal(store.verify(idleSession), null, 'idle session must expire after 24h')
  assert.equal(readSessions(file)[idleSession], undefined, 'expired session must be deleted from disk')

  // Activity cannot extend a session beyond the 7-day absolute cap.
  const absoluteSession = 'b'.repeat(24)
  const createdAt = now
  store.create(absoluteSession)
  for (let elapsed = 12; elapsed < 7 * 24; elapsed += 12) {
    now += 12 * HOUR
    assert.ok(store.verify(absoluteSession), `session must stay valid at ${elapsed}h`)
  }
  assert.equal(now - createdAt, 7 * 24 * HOUR - 12 * HOUR)
  now += 12 * HOUR
  assert.equal(store.verify(absoluteSession), null, 'session must expire at the 7-day absolute cap')

  // Sessions survive a store restart and remain revocable.
  now += 1000
  const restartSession = 'c'.repeat(24)
  store.create(restartSession)
  const reloaded = createSessionStore({ file, now: clock })
  assert.ok(reloaded.verify(restartSession), 'session must survive restart')
  assert.equal(reloaded.delete(restartSession), true)
  assert.equal(reloaded.verify(restartSession), null, 'deleted session must be rejected')
  assert.equal(reloaded.delete(restartSession), false)

  // Logout everywhere clears all server-side sessions.
  const first = 'd'.repeat(24)
  const second = 'e'.repeat(24)
  reloaded.create(first)
  reloaded.create(second)
  reloaded.deleteAll()
  assert.deepEqual(readSessions(file), {})
  const afterLogoutAll = createSessionStore({ file, now: clock })
  assert.equal(afterLogoutAll.verify(first), null, 'logout everywhere must revoke first session')
  assert.equal(afterLogoutAll.verify(second), null, 'logout everywhere must revoke second session')

  // A corrupt store fails closed and recovers on the next login.
  const corruptFile = path.join(dir, 'corrupt-sessions.json')
  fs.writeFileSync(corruptFile, '{not json', { mode: 0o600 })
  const recovered = createSessionStore({ file: corruptFile, now: clock })
  assert.equal(recovered.verify('f'.repeat(24)), null)
  recovered.create('f'.repeat(24))
  assert.ok(recovered.verify('f'.repeat(24)))
}

function testPerIpLimiter(dir) {
  const file = path.join(dir, 'login-attempts.json')
  let now = 2_000_000_000
  const clock = () => now
  const limiter = createLoginLimiter({ file, now: clock })
  const ip = '203.0.113.5'
  const otherIp = '203.0.113.6'

  for (let i = 0; i < LOGIN_LIMIT - 1; i++) {
    assert.equal(limiter.fail(ip).locked, false)
  }
  assert.equal(limiter.blockedUntil(ip), 0)
  const fifth = limiter.fail(ip)
  assert.equal(fifth.locked, true, 'fifth failure must lock the IP')
  assert.equal(fifth.lockedUntil, now + LOGIN_LOCK_MS)
  assert.equal(fileMode(file), 0o600, 'login-attempts.json must be private')
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).attempts[ip].failures, LOGIN_LIMIT)

  // Another IP stays unaffected, including IPv4-mapped IPv6 normalization.
  assert.equal(limiter.blockedUntil(otherIp), 0)
  assert.equal(limiter.fail('::ffff:' + otherIp).locked, false)
  assert.equal(limiter.blockedUntil(ip), now + LOGIN_LOCK_MS)
  assert.equal(normalizeIp('::ffff:127.0.0.1'), '127.0.0.1')

  // Lock and counters survive a restart.
  const restarted = createLoginLimiter({ file, now: clock })
  assert.equal(restarted.blockedUntil(ip), now + LOGIN_LOCK_MS, 'lock must survive restart')
  const lockedAgain = restarted.fail(ip)
  assert.equal(lockedAgain.locked, true)
  assert.equal(lockedAgain.lockedUntil, now + LOGIN_LOCK_MS, 'restart must not extend the lock')
  assert.equal(restarted.blockedUntil(ip), now + LOGIN_LOCK_MS)

  now += LOGIN_LOCK_MS - 1
  assert.ok(restarted.blockedUntil(ip) > 0, 'lock must hold until 60s elapsed')
  now += 1
  assert.equal(restarted.blockedUntil(ip), 0, 'lock must expire after 60s')
  assert.equal(restarted.fail(ip).locked, false, 'a fresh failure after lock expiry must start a new count')

  // Concurrent failure counts persist across restart too.
  const counterIp = '198.51.100.20'
  for (let i = 0; i < LOGIN_LIMIT - 1; i++) restarted.fail(counterIp)
  const reloaded = createLoginLimiter({ file, now: clock })
  assert.equal(reloaded.fail(counterIp).locked, true, 'failure count must survive restart')

  // A successful login clears that IP's pending failures.
  const clearIp = '198.51.100.21'
  for (let i = 0; i < LOGIN_LIMIT - 1; i++) restarted.fail(clearIp)
  restarted.succeed(clearIp)
  for (let i = 0; i < LOGIN_LIMIT - 1; i++) assert.equal(restarted.fail(clearIp).locked, false)
  restarted.succeed(clearIp)

  // Failures outside the 60s window do not accumulate.
  const windowIp = '198.51.100.22'
  for (let i = 0; i < LOGIN_LIMIT - 1; i++) restarted.fail(windowIp)
  now += LOGIN_WINDOW_MS
  assert.equal(restarted.fail(windowIp).locked, false, 'old failures must expire after the window')

  // Malformed state fails open as an empty limiter instead of crashing startup.
  const corruptFile = path.join(dir, 'corrupt-attempts.json')
  fs.writeFileSync(corruptFile, 'not json', { mode: 0o600 })
  const recovered = createLoginLimiter({ file: corruptFile, now: clock })
  assert.equal(recovered.blockedUntil('203.0.113.99'), 0)
  assert.equal(recovered.fail('203.0.113.99').locked, false)
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function testSessionExpiryCallbacks(dir) {
  const idleId = 'g'.repeat(24)
  const idleExpired = []
  const idleStore = createSessionStore({
    file: path.join(dir, 'idle-sessions.json'),
    idleMs: 40,
    absoluteMs: 1000,
    onExpire(id) { idleExpired.push(id) }
  })
  idleStore.create(idleId)
  await delay(100)
  assert.deepEqual(idleExpired, [idleId], 'idle expiry must notify the stream closer')
  assert.equal(idleStore.verify(idleId), null)

  const absoluteId = 'h'.repeat(24)
  const absoluteExpired = []
  const absoluteStore = createSessionStore({
    file: path.join(dir, 'absolute-sessions.json'),
    idleMs: 1000,
    absoluteMs: 40,
    onExpire(id) { absoluteExpired.push(id) }
  })
  absoluteStore.create(absoluteId)
  await delay(100)
  assert.deepEqual(absoluteExpired, [absoluteId], 'absolute expiry must notify the stream closer')
  assert.equal(absoluteStore.verify(absoluteId), null)
}

function testSecurityLog(dir) {
  const file = path.join(dir, 'security.log')
  let now = 3_000_000_000
  const log = createSecurityLog({ file, now: () => now })
  log.write('login_failed', '::ffff:198.51.100.7')
  now += 1000
  log.write('login_locked', '198.51.100.7')
  log.write('login_success', '198.51.100.7')
  assert.equal(fileMode(file), 0o600, 'security.log must be private')
  const entries = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(entries, [
    { time: new Date(3_000_000_000).toISOString(), event: 'login_failed', ip: '198.51.100.7' },
    { time: new Date(3_000_001_000).toISOString(), event: 'login_locked', ip: '198.51.100.7' },
    { time: new Date(3_000_001_000).toISOString(), event: 'login_success', ip: '198.51.100.7' }
  ])
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-panel-security-'))
  try {
    testSessionLifecycle(dir)
    testPerIpLimiter(dir)
    await testSessionExpiryCallbacks(dir)
    testSecurityLog(dir)
    console.log('security tests passed; sessions expire and revoke, limiter is per-IP and persistent')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
