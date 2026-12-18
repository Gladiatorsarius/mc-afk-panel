'use strict'

const assert = require('node:assert')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')

const ROOT = path.join(__dirname, '..')
const NODE = process.execPath
const PASSWORD = 'test-password-123'
const LIVE_PATH = '/api/bots/test-bot/live-view'
const FAIL_WRITE_PRELOAD = path.join(__dirname, 'fail-session-write-preload.js')

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(check, message, timeout = 5000) {
  const deadline = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(message)
    await delay(20)
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close((err) => err ? reject(err) : resolve(port))
    })
  })
}

function request({ port, path: requestPath, method = 'GET', cookie, body, origin, overrideHeaders, fetchSite }) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
  const headers = {}
  if (fetchSite) headers['Sec-Fetch-Site'] = fetchSite
  if (cookie) headers.cookie = cookie
  if (origin || method !== 'GET') headers.origin = origin || `http://127.0.0.1:${port}`
  if (payload) {
    headers['content-type'] = 'application/json'
    headers['content-length'] = payload.length
  }
  Object.assign(headers, overrideHeaders)
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: requestPath, method, headers }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let data = null
        try { data = text ? JSON.parse(text) : null } catch {}
        resolve({ status: res.statusCode, headers: res.headers, data, text })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function writeCredentials(dataDir) {
  const salt = crypto.randomBytes(32)
  const params = { N: 32768, r: 8, p: 1, keylen: 32 }
  const hash = crypto.scryptSync(PASSWORD, salt, params.keylen, {
    N: params.N, r: params.r, p: params.p, maxmem: 128 * 1024 * 1024
  })
  fs.writeFileSync(path.join(dataDir, 'password.json'), JSON.stringify({
    algorithm: 'scrypt', ...params, salt: salt.toString('hex'), hash: hash.toString('hex')
  }), { mode: 0o600 })
  fs.writeFileSync(path.join(dataDir, 'session-secret'), crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600 })
}

function startFakeAgent(socketPath) {
  fs.rmSync(socketPath, { force: true })
  const sockets = new Set()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const end = buffer.indexOf('\r\n\r\n')
      if (end < 0) return
      const headers = buffer.slice(0, end)
      const requestPath = headers.split('\r\n')[0].split(' ')[1]
      buffer = ''
      if (requestPath === LIVE_PATH.slice(4)) {
        if (!/^x-panel-live-view: 1\r?$/im.test(headers)) {
          socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
          return
        }
        socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nCache-Control: no-store\r\nConnection: keep-alive\r\n\r\n')
        socket.write('{"type":"reset"}\n')
        return
      }
      if (requestPath === '/events') {
        socket.write('HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\n\r\n')
        socket.write('event: ready\ndata: {}\n\n')
        return
      }
      const body = JSON.stringify({ ok: true })
      socket.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`)
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => resolve({
      dropStreams() {
        for (const socket of sockets) socket.destroy()
      },
      close() {
        for (const socket of sockets) socket.destroy()
        return new Promise((done) => server.close(done))
      }
    }))
  })
}

function openStream(port, cookie, requestPath = '/api/events') {
  return new Promise((resolve, reject) => {
    let settled = false
    const stream = { closed: false, res: null }
    const close = () => { stream.closed = true }
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: requestPath,
      headers: { cookie, accept: 'text/event-stream' }
    }, (res) => {
      stream.res = res
      res.setEncoding('utf8')
      let body = ''
      res.on('data', (chunk) => {
        body += chunk
        if (!settled && body.includes(requestPath === LIVE_PATH ? '{"type":"reset"}' : 'event: ready')) {
          settled = true
          resolve(stream)
        }
      })
      res.on('end', close)
      res.on('close', close)
      res.on('aborted', close)
      res.on('error', close)
    })
    req.on('error', (err) => {
      close()
      if (!settled) reject(err)
    })
    req.end()
  })
}

function spawnWeb(dataDir, socketPath, port, env, preload) {
  const args = preload ? ['-r', preload, path.join(ROOT, 'web/index.js')] : [path.join(ROOT, 'web/index.js')]
  const child = spawn(NODE, args, {
    cwd: ROOT,
    env: {
      ...process.env,
      PANEL_DATA_DIR: dataDir,
      PANEL_SOCKET: socketPath,
      PANEL_PORT: String(port),
      ...env
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let output = ''
  child.stdout.on('data', (chunk) => { output += chunk })
  child.stderr.on('data', (chunk) => { output += chunk })
  return { child, output: () => output }
}

async function stop(web) {
  if (web.child.exitCode !== null) return
  web.child.kill('SIGTERM')
  await Promise.race([
    new Promise((resolve) => web.child.once('exit', resolve)),
    delay(3000).then(() => web.child.kill('SIGKILL'))
  ])
}

async function runCase(label, env) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `mc-panel-${label}-`))
  const socketPath = path.join(dataDir, 'agent.sock')
  const port = await freePort()
  writeCredentials(dataDir)
  const agent = await startFakeAgent(socketPath)
  const web = spawnWeb(dataDir, socketPath, port, env)
  let stream = null
  let live = null
  try {
    await waitFor(async () => {
      try { return (await request({ port, path: '/api/session' })).status === 200 } catch { return false }
    }, `${label}: web did not start`)
    assert.equal((await request({ port, path: LIVE_PATH })).status, 401)
    assert.equal((await request({ port, path: '/viewer-assets/renderer.js' })).status, 401)
    const login = await request({ port, path: '/api/login', method: 'POST', body: { password: PASSWORD } })
    assert.equal(login.status, 200, login.text)
    const cookie = String(login.headers['set-cookie'][0]).split(';')[0]

    const sessionsPath = path.join(dataDir, 'sessions.json')
    const before = fs.readFileSync(sessionsPath, 'utf8')
    const initialStat = fs.statSync(sessionsPath)
    stream = await openStream(port, cookie)
    assert.equal(stream.closed, false, `${label}: stream must be open before the session deadline`)
    agent.dropStreams()
    await waitFor(() => stream.closed, 'first event stream did not drop')
    stream = await openStream(port, cookie)
    assert.equal(stream.closed, false, 'event stream did not reconnect before expiry')

    const reads = ['/api/bots/0123456789abcdef/logs?view=debug', '/api/bots/0123456789abcdef/inventory', '/api/health?passive=1', '/api/state?passive=1']
    for (let i = 0; i < 3; i++) {
      await delay(30)
      for (const path of reads) {
        const res = await request({ port, path, cookie })
        assert.equal(res.status, 200)
        assert.equal(res.headers['cache-control'], 'no-store')
      }
    }
    for (const path of reads) {
      const res = await request({ port, path, cookie, origin: 'https://unexpected-origin.invalid' })
      assert.equal(res.status, 403)
    }
    const probe = await request({ port, path: '/api/session?passive=1', cookie })
    assert.deepEqual(probe.data, { authenticated: true })
    assert.equal(probe.headers['cache-control'], 'no-store')
    assert.equal(fs.readFileSync(sessionsPath, 'utf8'), before, 'automatic Console requests advanced session activity')
    const after = fs.statSync(sessionsPath)
    assert.equal(after.ino, initialStat.ino, 'automatic Console requests replaced the sessions file')
    assert.equal(after.mtimeMs, initialStat.mtimeMs, 'automatic Console requests rewrote the sessions file')
    assert.equal((await request({ port, path: LIVE_PATH, cookie, fetchSite: 'cross-site' })).status, 403)
    assert.equal((await request({ port, path: LIVE_PATH, cookie, method: 'HEAD' })).status, 405)
    live = await openStream(port, cookie, LIVE_PATH)
    assert.equal(live.res.headers['content-type'], 'application/x-ndjson')
    await waitFor(() => stream.closed && live.closed, `${label}: open stream did not close at the session deadline`, 4000)
    for (const path of [...reads, '/api/events', LIVE_PATH]) {
      assert.equal((await request({ port, path, cookie })).status, 401, 'expired session can still access Console data')
    }
    assert.deepEqual((await request({ port, path: '/api/session?passive=1', cookie })).data, { authenticated: false })
    const sessions = JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8')).sessions
    assert.deepEqual(sessions, {}, `${label}: expired session must be deleted from disk`)
  } catch (err) {
    err.message += `\nweb output:\n${web.output()}`
    throw err
  } finally {
    if (stream?.res) stream.res.destroy()
    if (live?.res) live.res.destroy()
    await stop(web)
    await agent.close()
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
}

async function runRevocationPersistenceFailure(label, route) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `mc-panel-${label}-`))
  const socketPath = path.join(dataDir, 'agent.sock')
  const marker = path.join(dataDir, 'fail-session-write')
  const port = await freePort()
  writeCredentials(dataDir)
  const agent = await startFakeAgent(socketPath)
  const web = spawnWeb(dataDir, socketPath, port, { PANEL_TEST_FAIL_SESSION_WRITE: marker }, FAIL_WRITE_PRELOAD)
  let stream = null
  let live = null
  try {
    await waitFor(async () => {
      try { return (await request({ port, path: '/api/session' })).status === 200 } catch { return false }
    }, `${label}: web did not start`)
    const login = await request({ port, path: '/api/login', method: 'POST', body: { password: PASSWORD } })
    assert.equal(login.status, 200, login.text)
    const cookie = String(login.headers['set-cookie'][0]).split(';')[0]
    const sessionId = cookie.split('=')[1].split('.')[0]

    live = await openStream(port, cookie, LIVE_PATH)
    assert.equal(live.res.headers['content-type'], 'application/x-ndjson')
    stream = await openStream(port, cookie)
    assert.equal(stream.closed, false, `${label}: stream must be open before logout`)

    fs.writeFileSync(marker, '')
    const res = await request({ port, path: route, method: 'POST', cookie, body: {} })
    assert.equal(res.status, 500, `${label}: failed persistence must not report success: ${res.text}`)
    assert.match(res.data.error, /session revocation could not be persisted/, `${label}: failure must be explicit`)

    await waitFor(() => stream.closed && live.closed, `${label}: affected stream did not close on persistence failure`, 2000)
    const sessions = JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8')).sessions
    assert.ok(sessions[sessionId], `${label}: failed persistence must leave the session on disk`)
  } catch (err) {
    err.message += `\nweb output:\n${web.output()}`
    throw err
  } finally {
    if (stream?.res) stream.res.destroy()
    if (live?.res) live.res.destroy()
    await stop(web)
    await agent.close()
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
}

async function runPasswordChange() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-panel-rotate-'))
  const socketPath = path.join(dataDir, 'agent.sock')
  const passwordFile = path.join(dataDir, 'password.json')
  const rotationMarker = path.join(dataDir, 'fail-rotation')
  const cleanupMarker = path.join(dataDir, 'fail-cleanup')
  const syncMarker = path.join(dataDir, 'fail-directory-sync')
  const port = await freePort()
  writeCredentials(dataDir)
  const oldCredential = fs.readFileSync(passwordFile, 'utf8')
  const agent = await startFakeAgent(socketPath)
  const web = spawnWeb(dataDir, socketPath, port, {
    PANEL_TEST_FAIL_PASSWORD_WRITE: rotationMarker,
    PANEL_TEST_FAIL_SESSION_WRITE: cleanupMarker,
    PANEL_TEST_FAIL_CREDENTIAL_DIRECTORY_SYNC: syncMarker,
    PANEL_TEST_FAIL_PASSWORD_WATCH: '1'
  }, FAIL_WRITE_PRELOAD)
  const streams = []
  const session = (cookie) => request({ port, path: '/api/session', cookie })
  const login = (password) => request({ port, path: '/api/login', method: 'POST', body: { password } })
  const cookieFrom = (response) => response.headers['set-cookie'][0].split(';')[0]
  const newPassword = '  exact password 123  '
  const cliPassword = 'unique CLI recovery test password'
  const passwordBody = { currentPassword: PASSWORD, newPassword, confirmPassword: newPassword }
  const rotate = (cookie, options = {}) => request({
    port, path: '/api/password', method: 'POST', cookie, body: passwordBody, ...options
  })
  try {
    await waitFor(async () => {
      try { return (await session()).status === 200 } catch { return false }
    }, 'password rotation: web did not start')
    const first = cookieFrom(await login(PASSWORD))
    const second = cookieFrom(await login(PASSWORD))
    streams.push(await openStream(port, first), await openStream(port, second))
    assert.equal((await rotate()).status, 401)
    assert.equal((await rotate(first, { overrideHeaders: { origin: 'http://example.invalid' } })).status, 403)
    assert.equal((await rotate(first, { overrideHeaders: { host: 'example.invalid' } })).status, 403)
    assert.equal((await rotate(first, { overrideHeaders: { 'content-type': 'text/plain' } })).status, 415)
    assert.equal((await rotate(first, { body: { ...passwordBody, confirmPassword: newPassword.trim() } })).status, 400)
    for (const password of ['too short', 'PASSWORD1234']) {
      assert.equal((await rotate(first, { body: { ...passwordBody, newPassword: password, confirmPassword: password } })).status, 400)
    }
    assert.match((await rotate(first, { body: { ...passwordBody, currentPassword: 'incorrect test input' } })).data.error, /incorrect/)

    fs.writeFileSync(rotationMarker, '')
    const failed = await rotate(first)
    assert.equal(failed.status, 500, failed.text)
    assert.equal(failed.headers['set-cookie'], undefined)
    assert.equal(fs.readFileSync(passwordFile, 'utf8'), oldCredential)
    assert.equal((await session(first)).data.authenticated, true)
    assert.equal((await session(second)).data.authenticated, true)
    assert.ok(streams.every((stream) => !stream.closed))
    assert.ok(!fs.readdirSync(dataDir).some((file) => /^password\.json\..*\.tmp$/.test(file)))
    fs.unlinkSync(rotationMarker)

    fs.writeFileSync(cleanupMarker, '')
    fs.writeFileSync(syncMarker, '')
    const [a, b] = await Promise.all([rotate(first), rotate(second)])
    const success = [a, b].find(({ status }) => status === 200)
    assert.ok(success, `${a.text}; ${b.text}`)
    assert.deepEqual(success.data, { ok: true, durabilityWarning: true })
    fs.unlinkSync(syncMarker)
    assert.ok([409, 401].includes((success === a ? b : a).status))
    assert.match(success.headers['set-cookie'][0], /Max-Age=0/)
    assert.equal(fs.statSync(passwordFile).mode & 0o777, 0o600)
    assert.ok(Object.keys(JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8')).sessions).length > 0,
      'the test must retain old sessions on disk after the injected cleanup failure')
    await waitFor(() => streams.every((stream) => stream.closed), 'rotation must close streams in both sessions')
    assert.equal((await session(first)).data.authenticated, false)
    assert.equal((await session(second)).data.authenticated, false)
    assert.equal((await login(PASSWORD)).status, 401)
    assert.equal((await login(newPassword.trim())).status, 401)
    const fresh = cookieFrom(await login(newPassword))

    for (let i = 0; i < 4; i++) {
      assert.equal((await rotate(fresh)).status, 403)
    }
    const locked = await rotate(fresh, { body: { ...passwordBody, currentPassword: newPassword } })
    assert.equal(locked.status, 429)
    assert.ok(Number(locked.headers['retry-after']) > 0)
    assert.equal((await login(newPassword)).status, 200, 'the password-change lock must not lock login')

    fs.unlinkSync(cleanupMarker)
    const cliStream = await openStream(port, fresh)
    streams.push(cliStream)
    const cli = spawnSync(NODE, [path.join(ROOT, 'scripts/set-password.js')], {
      env: { ...process.env, PANEL_DATA_DIR: dataDir, PANEL_PASSWORD: cliPassword }, encoding: 'utf8'
    })
    assert.equal(cli.status, 0, cli.stderr)
    await waitFor(() => cliStream.closed, 'CLI rotation must close open streams even without a working watcher or HTTP request')
    assert.equal((await session(fresh)).data.authenticated, false)
    assert.equal((await login(newPassword)).status, 401)
    assert.equal((await login(cliPassword)).status, 200)
    const logs = fs.readFileSync(path.join(dataDir, 'security.log'), 'utf8') + web.output()
    for (const secret of [PASSWORD, newPassword, cliPassword]) assert.ok(!logs.includes(secret))
  } catch (err) {
    err.message += `\nweb output:\n${web.output()}`
    throw err
  } finally {
    for (const stream of streams) stream.res.destroy()
    await stop(web)
    await agent.close()
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
}

async function main() {
  await runCase('idle', { PANEL_TEST_SESSION_IDLE_MS: '650' })
  await runCase('absolute', { PANEL_TEST_SESSION_ABSOLUTE_MS: '1200' })
  await runRevocationPersistenceFailure('logout', '/api/logout')
  await runRevocationPersistenceFailure('logout-everywhere', '/api/logout-everywhere')
  await runPasswordChange()
  console.log('session tests passed; expiry, revocation and password changes close open streams')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
