'use strict'

const assert = require('node:assert')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')

const ROOT = path.join(__dirname, '..')
const NODE = process.execPath
const PASSWORD = 'test-password-123'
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

function request({ port, path: requestPath, method = 'GET', cookie, body, origin }) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
  const headers = {}
  if (cookie) headers.cookie = cookie
  if (origin || method !== 'GET') headers.origin = origin || `http://127.0.0.1:${port}`
  if (payload) {
    headers['content-type'] = 'application/json'
    headers['content-length'] = payload.length
  }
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
      const requestPath = buffer.slice(0, end).split('\r\n')[0].split(' ')[1]
      buffer = ''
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

function openStream(port, cookie) {
  return new Promise((resolve, reject) => {
    let settled = false
    const stream = { closed: false, res: null }
    const close = () => { stream.closed = true }
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/api/events',
      headers: { cookie, accept: 'text/event-stream' }
    }, (res) => {
      stream.res = res
      res.setEncoding('utf8')
      let body = ''
      res.on('data', (chunk) => {
        body += chunk
        if (!settled && body.includes('event: ready')) {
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
  try {
    await waitFor(async () => {
      try { return (await request({ port, path: '/api/session' })).status === 200 } catch { return false }
    }, `${label}: web did not start`)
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

    const reads = ['/api/bots/0123456789abcdef/logs?view=debug', '/api/health?passive=1', '/api/state?passive=1']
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
    assert.equal(fs.readFileSync(sessionsPath, 'utf8'), before, 'automatic Console requests advanced session activity')
    const after = fs.statSync(sessionsPath)
    assert.equal(after.ino, initialStat.ino, 'automatic Console requests replaced the sessions file')
    assert.equal(after.mtimeMs, initialStat.mtimeMs, 'automatic Console requests rewrote the sessions file')
    await waitFor(() => stream.closed, `${label}: open stream did not close at the session deadline`, 4000)
    for (const path of [...reads, '/api/events']) {
      assert.equal((await request({ port, path, cookie })).status, 401, 'expired session can still access Console data')
    }
    const sessions = JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8')).sessions
    assert.deepEqual(sessions, {}, `${label}: expired session must be deleted from disk`)
  } catch (err) {
    err.message += `\nweb output:\n${web.output()}`
    throw err
  } finally {
    if (stream && stream.res) stream.res.destroy()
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
  try {
    await waitFor(async () => {
      try { return (await request({ port, path: '/api/session' })).status === 200 } catch { return false }
    }, `${label}: web did not start`)
    const login = await request({ port, path: '/api/login', method: 'POST', body: { password: PASSWORD } })
    assert.equal(login.status, 200, login.text)
    const cookie = String(login.headers['set-cookie'][0]).split(';')[0]
    const sessionId = cookie.split('=')[1].split('.')[0]

    stream = await openStream(port, cookie)
    assert.equal(stream.closed, false, `${label}: stream must be open before logout`)

    fs.writeFileSync(marker, '')
    const res = await request({ port, path: route, method: 'POST', cookie, body: {} })
    assert.equal(res.status, 500, `${label}: failed persistence must not report success: ${res.text}`)
    assert.match(res.data.error, /session revocation could not be persisted/, `${label}: failure must be explicit`)

    await waitFor(() => stream.closed, `${label}: affected stream did not close on persistence failure`, 2000)
    const sessions = JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8')).sessions
    assert.ok(sessions[sessionId], `${label}: failed persistence must leave the session on disk`)
  } catch (err) {
    err.message += `\nweb output:\n${web.output()}`
    throw err
  } finally {
    if (stream && stream.res) stream.res.destroy()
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
  console.log('session stream tests passed; expiry and failed-revocation teardown close open streams')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
