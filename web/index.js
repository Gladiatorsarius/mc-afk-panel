'use strict'

const express = require('express')
const http = require('http')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { createPushStore, isPushBrowserId } = require('../agent/push')
const {
  SESSION_ABSOLUTE_MS: DEFAULT_SESSION_ABSOLUTE_MS,
  normalizeIp,
  createSessionStore,
  createLoginLimiter,
  createSecurityLog
} = require('./security')
const { createCredentialStore, newCredentials, verifyPassword, verifyPasswordAsync } = require('../scripts/credentials')
const { validatePassword } = require('../scripts/password-policy')

const ROOT = path.join(__dirname, '..')
const DATA_DIR = process.env.PANEL_DATA_DIR || path.join(ROOT, 'data')
const SOCKET_PATH = process.env.PANEL_SOCKET || path.join(DATA_DIR, 'agent.sock')
const HOST = '127.0.0.1'
const PORT = Number(process.env.PANEL_PORT || 3005)
const SECURE = process.env.PANEL_SECURE === '1'
const COOKIE = 'panel_session'
const PUSH_COOKIE = 'panel_push'
const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`, 'localhost', '127.0.0.1', '[::1]'])
const ALLOWED_ORIGINS = new Set([`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`, `http://[::1]:${PORT}`])
const PUBLIC_ORIGIN = process.env.PANEL_PUBLIC_ORIGIN || ''
const PUBLIC_HOST = publicHost(PUBLIC_ORIGIN)
if (PUBLIC_HOST) ALLOWED_HOSTS.add(PUBLIC_HOST)

function publicHost(origin) {
  if (!origin) return ''
  // Only one canonical HTTPS DNS origin, without a port, path, or wildcard.
  const host = origin.startsWith('https://') ? origin.slice(8) : ''
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
  const parts = host.split('.')
  if (host.length > 253 || parts.length < 2 || !parts.every((part) => label.test(part)) ||
      !/[a-z]/.test(parts.at(-1)) || new URL(origin).origin !== origin) {
    throw new Error('PANEL_PUBLIC_ORIGIN must be one canonical HTTPS DNS origin')
  }
  return host
}

function publicRequest(req) {
  return PUBLIC_HOST !== '' && req.headers.host === PUBLIC_HOST
}

function secureCookie(req) {
  return SECURE || publicRequest(req)
}

// A single explicitly trusted TLS-proxy origin, with no wider host or CORS rules.
if (process.env.PANEL_HTTPS_ORIGIN) {
  const origin = URL.parse(process.env.PANEL_HTTPS_ORIGIN)
  if (!SECURE || !origin || origin.protocol !== 'https:' || origin.origin !== process.env.PANEL_HTTPS_ORIGIN) {
    throw new Error('PANEL_HTTPS_ORIGIN must be a bare HTTPS origin and requires PANEL_SECURE=1')
  }
  ALLOWED_HOSTS.add(origin.host)
  ALLOWED_ORIGINS.add(origin.origin)
}

function positiveMs(value) {
  const ms = Number(value)
  return Number.isFinite(ms) && ms > 0 ? ms : 0
}

const SESSION_IDLE_MS = positiveMs(process.env.PANEL_TEST_SESSION_IDLE_MS)
const SESSION_ABSOLUTE_MS = positiveMs(process.env.PANEL_TEST_SESSION_ABSOLUTE_MS) || DEFAULT_SESSION_ABSOLUTE_MS

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
// Track proxied responses so revoked or expired sessions close their live streams.
const activeResponses = new Map()
const sessions = createSessionStore({
  file: path.join(DATA_DIR, 'sessions.json'),
  idleMs: SESSION_IDLE_MS || undefined,
  absoluteMs: SESSION_ABSOLUTE_MS,
  onExpire(id) { endResponses([id]) }
})
const loginLimiter = createLoginLimiter({ file: path.join(DATA_DIR, 'login-attempts.json') })
const passwordLimiter = createLoginLimiter({ file: path.join(DATA_DIR, 'password-change-attempts.json') })
const securityLog = createSecurityLog({ file: path.join(DATA_DIR, 'security.log') })
const push = createPushStore(DATA_DIR)
let nextPushTest = 0

// ---- credentials -----------------------------------------------------------

const credentials = createCredentialStore(DATA_DIR)
let activeSecret = credentials.read()?.secret ?? null
let rotationInProgress = false

function loadCredentials() {
  const current = credentials.read()
  const secret = current?.secret ?? null
  if (secret !== activeSecret) {
    activeSecret = secret
    endResponses([...activeResponses.keys()])
    // The new key rejects old cookies even if the old session file cannot be cleared.
    try { sessions.deleteAll() } catch { console.error('password rotation session cleanup failed') }
  }
  return current
}

// CLI recovery changes the same file. Notice it even when only streams are open.
function warnWatcher() {
  console.error('password watcher failed; using credential checks on requests and active streams')
}
try {
  fs.watch(DATA_DIR, { persistent: false }, (_, name) => {
    if (!name || name === 'password.json' || name === 'session-secret') loadCredentials()
  }).on('error', warnWatcher)
} catch {
  warnWatcher()
}
// Watch notifications can be missed. While responses are open, cap the delay at 2 s.
setInterval(() => { if (activeResponses.size) loadCredentials() }, 2000).unref()

// ---- sessions --------------------------------------------------------------

function sign(sessionId, exp, secret) {
  return crypto.createHmac('sha256', secret).update(`session:${sessionId}:${exp}`).digest('base64url')
}

function createSessionCookie(req, secret) {
  const sessionId = crypto.randomBytes(18).toString('base64url')
  const exp = Date.now() + SESSION_ABSOLUTE_MS
  const signature = sign(sessionId, exp, secret)
  sessions.create(sessionId)
  return `${COOKIE}=${sessionId}.${exp}.${signature}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_ABSOLUTE_MS / 1000)}${secureCookie(req) ? '; Secure' : ''}`
}

function clearSessionCookie(req) {
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureCookie(req) ? '; Secure' : ''}`
}

function parseCookies(header) {
  const out = {}
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    out[part.slice(0, index).trim()] = part.slice(index + 1).trim()
  }
  return out
}

function signedSessionId(req) {
  const value = parseCookies(req.headers.cookie)[COOKIE]
  if (!value) return null
  const [sessionId, expText, signature, extra] = value.split('.')
  const exp = Number(expText)
  if (extra !== undefined || !/^[A-Za-z0-9_-]{16,64}$/.test(sessionId || '') || !Number.isFinite(exp)) return null
  const secret = loadCredentials()?.secret
  if (!secret || !signature) return null
  const expected = sign(sessionId, exp, secret)
  const a = Buffer.from(signature)
  const b = Buffer.from(expected)
  const valid = a.length === b.length && crypto.timingSafeEqual(a, b) && exp > Date.now()
  return valid ? sessionId : null
}

function verifiedSessionId(req, passive = false) {
  const sessionId = signedSessionId(req)
  if (!sessionId || !(passive ? sessions.verifyPassive(sessionId) : sessions.verify(sessionId))) return null
  return sessionId
}

function clientIp(req) {
  return normalizeIp(req.socket && req.socket.remoteAddress)
}

function trackResponse(sessionId, res) {
  let set = activeResponses.get(sessionId)
  if (!set) {
    set = new Set()
    activeResponses.set(sessionId, set)
  }
  set.add(res)
  res.on('close', () => {
    set.delete(res)
    if (!set.size) activeResponses.delete(sessionId)
  })
}

function endResponses(sessionIds) {
  for (const sessionId of sessionIds) {
    const set = activeResponses.get(sessionId)
    if (!set) continue
    for (const res of [...set]) res.destroy()
  }
}

// ---- app -------------------------------------------------------------------

const app = express()
app.disable('x-powered-by')

app.use((req, res, next) => {
  const host = String(req.headers.host || '')
  if (!ALLOWED_HOSTS.has(host)) return res.status(403).json({ error: 'host not allowed' })
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Frame-Options', 'DENY')
  next()
})

app.use(express.json({ limit: '16kb' }))

function requireJson(req, res, next) {
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
    return res.status(415).json({ error: 'JSON required' })
  }
  const origin = req.headers.origin
  if (publicRequest(req) ? origin !== PUBLIC_ORIGIN : !ALLOWED_ORIGINS.has(origin)) {
    return res.status(403).json({ error: 'origin not allowed' })
  }
  next()
}

function requireSession(req, res, next) {
  const sessionId = verifiedSessionId(req)
  if (!sessionId) return res.status(401).json({ error: 'not signed in' })
  req.sessionId = sessionId
  next()
}

function requirePassiveSession(req, res, next) {
  res.setHeader('Cache-Control', 'no-store')
  if (req.headers.origin && !ALLOWED_ORIGINS.has(req.headers.origin)) {
    return res.status(403).json({ error: 'origin not allowed' })
  }
  const sessionId = verifiedSessionId(req, true)
  if (!sessionId) return res.status(401).json({ error: 'not signed in' })
  req.sessionId = sessionId
  next()
}

function proxy(req, res, agentPath) {
  trackResponse(req.sessionId, res)
  const body = req.body && Object.keys(req.body).length ? JSON.stringify(req.body) : null
  const headers = {
    accept: req.headers.accept || 'application/json',
    'x-panel-session-id': req.sessionId
  }
  if (body) {
    headers['content-type'] = 'application/json'
    headers['content-length'] = Buffer.byteLength(body)
  }
  const upstream = http.request({
    socketPath: SOCKET_PATH,
    path: agentPath,
    method: req.method,
    headers
  }, (upstreamRes) => {
    res.status(upstreamRes.statusCode || 502)
    for (const [key, value] of Object.entries(upstreamRes.headers)) {
      if (key === 'connection' || key === 'keep-alive' || key === 'transfer-encoding') continue
      res.setHeader(key, value)
    }
    upstreamRes.pipe(res)
  })
  upstream.on('error', (err) => {
    if (!res.headersSent) res.status(503).json({ error: 'agent unavailable', detail: err.message })
    else res.end()
  })
  res.on('close', () => {
    if (!res.writableEnded) upstream.destroy()
  })
  if (body) upstream.write(body)
  upstream.end()
}

app.get('/api/session', (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json({ authenticated: verifiedSessionId(req, req.query.passive === '1') !== null })
})

function rejectRateLimit(res, lockedUntil) {
  const retryAfter = Math.ceil((lockedUntil - Date.now()) / 1000)
  res.setHeader('Retry-After', String(retryAfter))
  return res.status(429).json({ error: 'too many attempts', retryAfter })
}

app.post('/api/login', requireJson, (req, res) => {
  const ip = clientIp(req)
  const lockedUntil = loginLimiter.blockedUntil(ip)
  if (lockedUntil) return rejectRateLimit(res, lockedUntil)
  const password = typeof req.body.password === 'string' ? req.body.password : ''
  const current = loadCredentials()
  if (!current) return res.status(503).json({ error: 'password not set; run npm run set-password' })
  if (!password || !verifyPassword(password, current.password)) {
    const result = loginLimiter.fail(ip)
    securityLog.write('login_failed', ip)
    if (result.locked) securityLog.write('login_locked', ip)
    return res.status(401).json({ error: 'invalid password' })
  }
  loginLimiter.succeed(ip)
  securityLog.write('login_success', ip)
  // Sign with the exact key paired with the verified password, even if the CLI rotates it now.
  res.setHeader('Set-Cookie', createSessionCookie(req, current.secret))
  res.json({ ok: true })
})

app.post('/api/password', requireJson, requireSession, async (req, res) => {
  if (rotationInProgress) return res.status(409).json({ error: 'Another password change is in progress. Try again.' })
  const { currentPassword, newPassword, confirmPassword } = req.body
  if (typeof currentPassword !== 'string' || !currentPassword || typeof newPassword !== 'string' || typeof confirmPassword !== 'string') {
    return res.status(400).json({ error: 'Enter the current password and both new passwords.' })
  }
  if (newPassword !== confirmPassword) return res.status(400).json({ error: 'New passwords do not match.' })

  rotationInProgress = true
  try {
    const ip = clientIp(req)
    const lockedUntil = passwordLimiter.blockedUntil(ip)
    if (lockedUntil) return rejectRateLimit(res, lockedUntil)
    const policyError = validatePassword(newPassword)
    if (policyError) return res.status(400).json({ error: policyError })
    const current = loadCredentials()
    if (!current || signedSessionId(req) !== req.sessionId) return res.status(401).json({ error: 'not signed in' })
    if (!await verifyPasswordAsync(currentPassword, current.password)) {
      const result = passwordLimiter.fail(ip)
      securityLog.write('password_change_failed', ip)
      if (result.locked) securityLog.write('password_change_locked', ip)
      return res.status(403).json({ error: 'Current password is incorrect.' })
    }
    const next = await newCredentials(newPassword)
    // Session may have been revoked while scrypt was running. Check before committing.
    if (verifiedSessionId(req) !== req.sessionId) return res.status(401).json({ error: 'not signed in' })
    const result = credentials.commit(next, current)
    if (!result) return res.status(409).json({ error: 'Another password change took priority. Try again.' })
    loadCredentials()
    securityLog.write('password_changed', ip)
    if (!result.durable) console.error('password change was applied, but directory sync failed')
    res.setHeader('Set-Cookie', clearSessionCookie(req))
    res.json({ ok: true, durabilityWarning: !result.durable })
  } catch {
    console.error('panel password change failed')
    res.status(500).json({ error: 'Could not save the new password. Try again or use npm run set-password.' })
  } finally {
    rotationInProgress = false
  }
})

function revocationFailure(req, res, action, err) {
  console.error(`${action} session revocation was not persisted: ${err.message}`)
  res.setHeader('Set-Cookie', clearSessionCookie(req))
  return res.status(500).json({ error: `${action} failed: session revocation could not be persisted` })
}

function deviceId(req) {
  const id = parseCookies(req.headers.cookie)[PUSH_COOKIE]
  return isPushBrowserId(id) ? id : null
}

function sessionBrowserId(req) {
  // Tabs in the same new session must get the same initial ID, even if they load at once.
  return crypto.createHash('sha256').update(`panel-push:${req.sessionId}`).digest('hex')
}

function deviceCookie(req, id = '') {
  return `${PUSH_COOKIE}=${id}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${id ? 31536000 : 0}${secureCookie(req) ? '; Secure' : ''}`
}

app.get('/api/push', requireSession, (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  const known = deviceId(req)
  const id = known || sessionBrowserId(req)
  if (!known) res.setHeader('Set-Cookie', deviceCookie(req, id))
  res.json({ enabled: push.enabled(id), publicKey: push.publicKey() })
})

app.put('/api/push', requireJson, requireSession, (req, res) => {
  // Only enroll after the browser already holds the ID it will present on logout.
  const id = deviceId(req)
  if (!id) return res.status(409).json({ error: 'Reopen Notifications to set up this browser before enrolling.' })
  try {
    push.add(id, req.body)
  } catch (err) {
    if (err.status === 400 || err.status === 409) return res.status(err.status).json({ error: err.message })
    throw err
  }
  res.json({ enabled: true })
})

app.delete('/api/push', requireJson, requireSession, (req, res) => {
  push.removeBrowser(deviceId(req) || sessionBrowserId(req))
  res.json({ enabled: false })
})

app.post('/api/push/test', requireJson, requireSession, async (req, res) => {
  if (Date.now() < nextPushTest) return res.status(429).json({ error: 'Wait a few seconds before sending another test.' })
  nextPushTest = Date.now() + 5000
  try {
    if (!await push.test(deviceId(req))) {
      return res.status(409).json({ error: 'This browser is no longer registered. Turn alerts on and try again.' })
    }
    res.json({ ok: true })
  } catch {
    res.status(502).json({ error: 'The push relay did not accept the test. Try again later.' })
  }
})

app.post('/api/logout', requireJson, requireSession, (req, res) => {
  endResponses([req.sessionId])
  try {
    sessions.delete(req.sessionId)
  } catch (err) {
    return revocationFailure(req, res, 'logout', err)
  }
  res.setHeader('Set-Cookie', clearSessionCookie(req))
  try { push.removeBrowser(deviceId(req) || sessionBrowserId(req)) } catch {
    return res.status(500).json({ error: 'Signed out, but this browser’s push alerts could not be removed.' })
  }
  res.append('Set-Cookie', deviceCookie(req))
  res.json({ ok: true })
})

app.post('/api/logout-everywhere', requireJson, requireSession, (req, res) => {
  endResponses([...activeResponses.keys()])
  try {
    sessions.deleteAll()
  } catch (err) {
    return revocationFailure(req, res, 'logout everywhere', err)
  }
  res.setHeader('Set-Cookie', clearSessionCookie(req))
  try { push.removeAll() } catch {
    return res.status(500).json({ error: 'Signed out everywhere, but push alerts could not be removed.' })
  }
  res.append('Set-Cookie', deviceCookie(req))
  res.json({ ok: true })
})

// Automatic Console reads and browser event reconnects are not user activity.
app.get(/^\/api\/events$/, requirePassiveSession, (req, res) => proxy(req, res, '/events'))
app.get(/^\/api\/bots\/[A-Za-z0-9_-]{1,64}\/logs$/, requirePassiveSession, (req, res) => {
  proxy(req, res, req.originalUrl.slice(4))
})
app.get(/^\/api\/(?:health|state)$/, (req, res, next) => {
  if (req.method !== 'GET' || req.query.passive !== '1') return next()
  return requirePassiveSession(req, res, () => proxy(req, res, req.path.slice(4)))
})

app.all('/api/*', requireSession, (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return requireJson(req, res, () => proxy(req, res, req.originalUrl.slice(4)))
  }
  proxy(req, res, req.originalUrl.slice(4))
})

app.get('/favicon.ico', (_req, res) => res.status(204).end())

app.use(express.static(path.join(__dirname, 'public'), {
  index: 'index.html',
  setHeaders(res) {
    res.setHeader('Cache-Control', 'no-store')
  }
}))

app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'request body too large' })
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON' })
  res.status(500).json({ error: 'internal error' })
})

app.listen(PORT, HOST, () => {
  console.log(`${new Date().toISOString()} web listening on http://${HOST}:${PORT}`)
})
