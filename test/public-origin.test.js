'use strict'

const assert = require('node:assert/strict')
const { spawn, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const HOST = 'panel.example.com'
const ORIGIN = `https://${HOST}`
const PASSWORD = 'public-origin-fixture-password-93'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function openPort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close((err) => err ? reject(err) : resolve(port))
    })
  })
}

function request(port, route, headers = {}, body) {
  if (body !== undefined) headers = { 'content-type': 'application/json', ...headers }
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: route, method: body === undefined ? 'GET' : 'POST', headers }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }))
    })
    req.on('error', reject)
    req.setTimeout(2000, () => req.destroy(new Error('fixture HTTP timeout')))
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}

async function withWeb(data, publicOrigin, secure, callback) {
  const port = await openPort()
  const child = spawn(process.execPath, [path.join(ROOT, 'web/index.js')], {
    env: { ...process.env, PANEL_DATA_DIR: data, PANEL_PORT: String(port), PANEL_PUBLIC_ORIGIN: publicOrigin, PANEL_SECURE: secure },
    stdio: ['ignore', 'ignore', 'pipe']
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  try {
    for (let i = 0; i < 150; i++) {
      if (child.exitCode !== null) throw new Error(`fixture web exited: ${stderr}`)
      if (await request(port, '/api/session').catch(() => null)) return await callback(port)
      await sleep(20)
    }
    throw new Error(`fixture web did not start: ${stderr}`)
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise((resolve) => child.once('exit', resolve))
      child.kill('SIGTERM')
      await closed
    }
  }
}

function cookieWithSecure(res, expected) {
  assert.equal(res.status, 200, res.text)
  const [cookie] = res.headers['set-cookie']
  assert.equal(/(?:^|; )Secure(?:;|$)/.test(cookie), expected)
  assert.match(cookie, /; HttpOnly;/)
  assert.match(cookie, /; SameSite=Lax;/)
  return cookie.split(';')[0]
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-origin-'))
  try {
    const credentials = spawnSync(process.execPath, [path.join(ROOT, 'scripts/set-password.js')], {
      env: { ...process.env, PANEL_DATA_DIR: dir, PANEL_PASSWORD: '' }, input: `${PASSWORD}\n`, encoding: 'utf8', timeout: 5000
    })
    assert.equal(credentials.status, 0, credentials.stderr)
    const login = { password: PASSWORD }
    await withWeb(dir, '', '0', async (port) => {
      assert.equal((await request(port, '/api/session', { host: HOST })).status, 403)
      const local = `localhost:${port}`
      cookieWithSecure(await request(port, '/api/login', { host: local, origin: `http://${local}` }, login), false)
    })
    await withWeb(dir, ORIGIN, '0', async (port) => {
      const local = `localhost:${port}`
      const localOrigin = `http://${local}`
      for (const host of [`fake.${HOST}`, `${HOST}:443`, `${HOST}.`, `${HOST}.wrong.example`]) {
        assert.equal((await request(port, '/', { host, 'x-forwarded-host': HOST })).status, 403)
      }
      const page = await request(port, '/', { host: HOST })
      assert.equal(page.status, 200)
      assert.match(page.text, /id="bot-tab-scripts"/)
      for (const origin of [undefined, 'null', `http://${HOST}`, `${ORIGIN}:443`, `${ORIGIN}.wrong.example`, localOrigin]) {
        const headers = origin === undefined ? { host: HOST } : { host: HOST, origin }
        const res = await request(port, '/api/login', headers, login)
        assert.equal(res.status, 403, String(origin))
        assert.equal(res.headers['set-cookie'], undefined)
      }
      assert.equal((await request(port, '/api/login', { host: local, origin: ORIGIN }, login)).status, 403)
      const localCookie = cookieWithSecure(await request(port, '/api/login', { host: local, origin: localOrigin }, login), false)
      const publicCookie = cookieWithSecure(await request(port, '/api/login', { host: HOST, origin: ORIGIN }, login), true)
      assert.deepEqual(JSON.parse((await request(port, '/api/session', { host: HOST, cookie: publicCookie })).text), { authenticated: true })
      assert.equal((await request(port, '/api/logout', { host: HOST, origin: localOrigin, cookie: publicCookie }, {})).status, 403)
      assert.equal((await request(port, '/api/logout', { host: local, origin: ORIGIN, cookie: localCookie }, {})).status, 403)
      cookieWithSecure(await request(port, '/api/logout', { host: HOST, origin: ORIGIN, cookie: publicCookie }, {}), true)
      assert.deepEqual(JSON.parse((await request(port, '/api/session', { host: HOST, cookie: publicCookie })).text), { authenticated: false })
      cookieWithSecure(await request(port, '/api/logout', { host: local, origin: localOrigin, cookie: localCookie }, {}), false)
    })
    await withWeb(dir, ORIGIN, '1', async (port) => {
      const local = `127.0.0.1:${port}`
      cookieWithSecure(await request(port, '/api/login', { host: local, origin: `http://${local}` }, login), true)
    })
    for (const invalid of [`http://${HOST}`, `${ORIGIN}/`, `${ORIGIN}:444`, 'https://*.example.com', 'https://127.0.0.1', 'https://x@example.com', `${ORIGIN},https://second.example.com`]) {
      const result = spawnSync(process.execPath, [path.join(ROOT, 'web/index.js')], {
        env: { ...process.env, PANEL_DATA_DIR: dir, PANEL_PUBLIC_ORIGIN: invalid }, encoding: 'utf8', timeout: 3000
      })
      assert.equal(result.status, 1, invalid)
      assert.match(result.stderr, /PANEL_PUBLIC_ORIGIN must be one canonical HTTPS DNS origin/)
    }
    console.log('exact HTTPS public origin, host/origin pairing, Secure cookies, and unchanged localhost login/logout passed')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1 })
