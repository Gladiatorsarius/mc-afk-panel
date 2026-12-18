'use strict'

const express = require('express')
const http = require('http')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const {
  SESSION_ABSOLUTE_MS: DEFAULT_SESSION_ABSOLUTE_MS,
  normalizeIp,
  createSessionStore,
  createLoginLimiter,
  createSecurityLog
} = require('./security')

const ROOT = path.join(__dirname, '..')
const DATA_DIR = process.env.PANEL_DATA_DIR || path.join(ROOT, 'data')
const SOCKET_PATH = process.env.PANEL_SOCKET || path.join(DATA_DIR, 'agent.sock')
const PASSWORD_FILE = path.join(DATA_DIR, 'password.json')
const SECRET_FILE = path.join(DATA_DIR, 'session-secret')
const HOST = '127.0.0.1'
const PORT = Number(process.env.PANEL_PORT || 3005)
const SECURE = process.env.PANEL_SECURE === '1'
const COOKIE = 'panel_session'
const VIEWER_ASSETS = path.join(__dirname, 'viewer-assets')
const VIEWER_TYPES = new Map([['renderer.js', 'application/javascript'], ['worker.js', 'application/javascript'],
  ['models.json', 'application/json'], ['atlas.png', 'image/png'], ['third-party-notices.txt', 'text/plain']])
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
const securityLog = createSecurityLog({ file: path.join(DATA_DIR, 'security.log') })

// ---- credentials -----------------------------------------------------------

let credCache = { password: null, secret: null, stamp: '' }

function loadCredentials() {
  try {
    const stamp = [PASSWORD_FILE, SECRET_FILE]
      .map((file) => {
        try { return fs.statSync(file).mtimeMs } catch { return 0 }
      })
      .join(':')
    if (stamp === credCache.stamp) return credCache
    const password = JSON.parse(fs.readFileSync(PASSWORD_FILE, 'utf8'))
    const secret = fs.readFileSync(SECRET_FILE, 'utf8').trim()
    if (!password.salt || !password.hash || !secret) throw new Error('incomplete credentials')
    credCache = { password, secret, stamp }
    return credCache
  } catch {
    return { password: null, secret: null, stamp: '' }
  }
}

function hashPassword(password, params) {
  return crypto.scryptSync(password, Buffer.from(params.salt, 'hex'), params.keylen, {
    N: params.N, r: params.r, p: params.p, maxmem: 128 * 1024 * 1024
  })
}

function verifyPassword(password) {
  const { password: params } = loadCredentials()
  if (!params) return false
  try {
    const expected = Buffer.from(params.hash, 'hex')
    const actual = hashPassword(password, params)
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

// ---- sessions --------------------------------------------------------------

function sign(sessionId, exp) {
  const { secret } = loadCredentials()
  if (!secret) return null
  return crypto.createHmac('sha256', secret).update(`session:${sessionId}:${exp}`).digest('base64url')
}

function createSessionCookie(req) {
  const sessionId = crypto.randomBytes(18).toString('base64url')
  const exp = Date.now() + SESSION_ABSOLUTE_MS
  const signature = sign(sessionId, exp)
  if (!signature) return null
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
  const expected = sign(sessionId, exp)
  if (!expected || !signature) return null
  const a = Buffer.from(signature)
  const b = Buffer.from(expected)
  const valid = a.length === b.length && crypto.timingSafeEqual(a, b) && exp > Date.now()
  return valid ? sessionId : null
}

function verifiedSessionId(req) {
  const sessionId = signedSessionId(req)
  if (!sessionId || !sessions.verify(sessionId)) return null
  return sessionId
}

function authenticated(req) {
  return verifiedSessionId(req) !== null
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
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; worker-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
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

function proxy(req, res, agentPath, liveView = false) {
  trackResponse(req.sessionId, res)
  const body = req.body && Object.keys(req.body).length ? JSON.stringify(req.body) : null
  const headers = {
    accept: req.headers.accept || 'application/json',
    'x-panel-session-id': req.sessionId
  }
  if (liveView) headers['x-panel-live-view'] = '1'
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
    upstreamRes.on('error', () => {
      // A stopped agent should close EventSource cleanly so it can reconnect.
      if (agentPath.split('?')[0] === '/events') res.end()
      else res.destroy()
    })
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
  res.json({ authenticated: authenticated(req) })
})

app.post('/api/login', requireJson, (req, res) => {
  const ip = clientIp(req)
  const lockedUntil = loginLimiter.blockedUntil(ip)
  if (lockedUntil) {
    const retryAfter = Math.ceil((lockedUntil - Date.now()) / 1000)
    res.setHeader('Retry-After', String(retryAfter))
    return res.status(429).json({ error: 'too many attempts', retryAfter })
  }
  const password = typeof req.body.password === 'string' ? req.body.password : ''
  if (!loadCredentials().secret) return res.status(503).json({ error: 'password not set; run npm run set-password' })
  if (!password || !verifyPassword(password)) {
    const result = loginLimiter.fail(ip)
    securityLog.write('login_failed', ip)
    if (result.locked) securityLog.write('login_locked', ip)
    return res.status(401).json({ error: 'invalid password' })
  }
  loginLimiter.succeed(ip)
  securityLog.write('login_success', ip)
  const cookie = createSessionCookie(req)
  if (!cookie) return res.status(503).json({ error: 'password not set; run npm run set-password' })
  res.setHeader('Set-Cookie', cookie)
  res.json({ ok: true })
})

function revocationFailure(req, res, action, err) {
  console.error(`${action} session revocation was not persisted: ${err.message}`)
  res.setHeader('Set-Cookie', clearSessionCookie(req))
  return res.status(500).json({ error: `${action} failed: session revocation could not be persisted` })
}

app.post('/api/logout', requireJson, requireSession, (req, res) => {
  endResponses([req.sessionId])
  try {
    sessions.delete(req.sessionId)
  } catch (err) {
    return revocationFailure(req, res, 'logout', err)
  }
  res.setHeader('Set-Cookie', clearSessionCookie(req))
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
  res.json({ ok: true })
})

function requirePanelFetch(req, res, next) {
  const fetchSite = req.get('Sec-Fetch-Site')
  const origin = req.get('Origin')
  const originMismatch = origin && (publicRequest(req) ? origin !== PUBLIC_ORIGIN : !ALLOWED_ORIGINS.has(origin))
  if ((fetchSite && fetchSite !== 'same-origin') || originMismatch) {
    return res.status(403).json({ error: 'same-origin browser request required' })
  }
  next()
}

app.get('/api/bots/:id/live-view', requireSession, requirePanelFetch, (req, res) => {
  // Express may route HEAD through GET. HEAD must never start a viewer.
  if (req.method !== 'GET') return res.sendStatus(405)
  if (!/^[a-zA-Z0-9_-]{1,120}$/.test(req.params.id)) return res.sendStatus(404)
  proxy(req, res, `/bots/${req.params.id}/live-view`, true)
})

app.get('/viewer-assets/:name', requireSession, requirePanelFetch, (req, res, next) => {
  const type = VIEWER_TYPES.get(req.params.name)
  if (!type) return res.sendStatus(404)
  res.setHeader('Cache-Control', 'private, no-cache')
  res.vary('Accept-Encoding')
  const file = path.join(VIEWER_ASSETS, req.params.name)
  const gzip = type.startsWith('application/') && req.acceptsEncodings('gzip')
  // Generated content is immutable while deployed; do not expose any adjacent
  // file or fall back to an alternate route if the optional build is missing.
  res.sendFile(gzip ? `${file}.gz` : file, {
    headers: { 'Content-Type': type, ...(gzip ? { 'Content-Encoding': 'gzip' } : {}) }
  }, error => {
    if (!error) return
    if (res.headersSent) res.destroy()
    else if (error.code === 'ENOENT') {
      res.removeHeader('Content-Encoding')
      res.status(404).json({ error: 'Live View assets not installed' })
    } else next(error)
  })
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
