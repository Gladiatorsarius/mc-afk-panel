'use strict'

const assert = require('node:assert')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { startFakeStatusServer } = require('./fake-status-server')

const ROOT = path.join(__dirname, '..')
const NODE = process.execPath
const PASSWORD = 'test-password-123'
const PRELOAD = path.join(__dirname, 'panel-preload.js')
const WEB_PRELOAD = path.join(__dirname, 'web-preload.js')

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

function request({ port, socketPath, path: requestPath, method = 'GET', cookie, body, headers = {} }) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
  const requestHeaders = { ...headers }
  if (cookie) requestHeaders.cookie = cookie
  if (port && method !== 'GET' && !requestHeaders.origin) requestHeaders.origin = `http://127.0.0.1:${port}`
  if (payload) {
    requestHeaders['content-type'] = 'application/json'
    requestHeaders['content-length'] = payload.length
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, socketPath, path: requestPath, method, headers: requestHeaders }, (res) => {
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

function openEvents(port, cookie) {
  const events = []
  let buffer = ''
  const req = http.request({
    host: '127.0.0.1',
    port,
    path: '/api/events',
    headers: { cookie, accept: 'text/event-stream' }
  }, (res) => {
    res.setEncoding('utf8')
    res.on('data', (chunk) => {
      buffer += chunk
      for (;;) {
        const end = buffer.indexOf('\n\n')
        if (end < 0) break
        const block = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        let type = ''
        let data = ''
        for (const line of block.split('\n')) {
          if (line.startsWith('event: ')) type = line.slice(7)
          if (line.startsWith('data: ')) data += line.slice(6)
        }
        try { events.push({ type, data: JSON.parse(data) }) } catch {}
      }
    })
  })
  req.on('error', () => {})
  req.end()
  return { events, close: () => req.destroy() }
}

function spawnPanel(script, env) {
  const child = spawn(NODE, script, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let output = ''
  child.stdout.on('data', (chunk) => { output += chunk })
  child.stderr.on('data', (chunk) => { output += chunk })
  return { child, output: () => output }
}

async function stop(panel) {
  if (panel.child.exitCode !== null) return
  panel.child.kill('SIGTERM')
  await Promise.race([
    new Promise((resolve) => panel.child.once('exit', resolve)),
    delay(3000).then(() => { panel.child.kill('SIGKILL') })
  ])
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

async function login(port, cookie) {
  const res = await request({ port, path: '/api/login', method: 'POST', body: { password: PASSWORD } })
  assert.equal(res.status, 200)
  const value = String(res.headers['set-cookie'] && res.headers['set-cookie'][0] || '').split(';')[0]
  assert.ok(value.startsWith('panel_session='))
  return value
}

async function state(port, cookie) {
  const res = await request({ port, path: '/api/state', cookie })
  assert.equal(res.status, 200, res.text)
  return res.data
}

function botState(data, id = 'bot') {
  return data.bots.find((bot) => bot.id === id)
}

function accountState(data, id) {
  return data.accounts.find((account) => account.id === id)
}

async function enrollPush(port, cookie, label, loseReply = false) {
  const keys = crypto.createECDH('prime256v1')
  keys.generateKeys()
  const body = {
    endpoint: `https://fcm.googleapis.com/fcm/send/push-test-${label}`,
    keys: { p256dh: keys.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') }
  }
  const base = { port, path: '/api/push', method: 'PUT', cookie, body }
  assert.equal((await request(base)).status, 409, 'enrollment must not create a device without an established browser ID')
  const setup = await request({ port, path: '/api/push', cookie })
  const newTab = await request({ port, path: '/api/push', cookie })
  assert.deepEqual(newTab.headers['set-cookie'], setup.headers['set-cookie'], 'initial tabs must agree on a browser ID')
  assert.match(setup.headers['set-cookie'][0], /; HttpOnly; SameSite=Strict; /)
  const pushCookie = setup.headers['set-cookie'][0].split(';')[0]
  assert.match(pushCookie, /^panel_push=[0-9a-f]{64}$/)
  const known = { ...base, cookie: `${cookie}; ${pushCookie}` }
  const blocked = await request({ ...known, headers: { origin: 'https://foreign.example' } })
  assert.equal(blocked.status, 403)
  if (loseReply) {
    await assert.rejects(request({ ...known, headers: { 'X-Test-Lose-Push-Enrollment-Reply': '1' } }), { code: 'ECONNRESET' })
    const recovered = await request({ port, path: '/api/push', cookie: known.cookie })
    assert.equal(recovered.data.enabled, true, 'the server must have saved the registration before dropping the response')
    assert.equal(recovered.headers['set-cookie'], undefined, 'the original cookie must still identify the device')
  } else {
    const registered = await request(known)
    assert.equal(registered.status, 200, registered.text)
    assert.deepEqual(registered.data, { enabled: true })
    assert.equal(registered.headers['set-cookie'], undefined, 'enrolling must not rotate the browser ID')
  }
  return known.cookie
}

function settingsBody(joinCommand, extra = {}) {
  return {
    joinCommand,
    joinDelayMs: 50,
    extraCommands: ['/extra'],
    antiIdle: true,
    webhookUrl: '',
    version: null,
    ...extra
  }
}

async function testNewerStateWritesBlocked() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-panel-newer-'))
  const socketPath = path.join(dataDir, 'agent.sock')
  const stateFile = path.join(dataDir, 'state.json')
  const control = path.join(dataDir, 'control')
  fs.mkdirSync(control)
  const future = {
    version: 5,
    settings: { staggerMs: 4321, futureGlobal: { keep: true } },
    accounts: [],
    servers: [{ id: 'future-server', host: '127.0.0.1', port: 25565, favoriteCommands: ['/future'] }],
    bots: [{
      id: 'future-bot',
      name: 'Future',
      accountId: 'missing',
      serverId: 'missing',
      desiredState: 'stopped',
      joinCommand: '/future',
      settings: { joinDelayMs: 12, extraCommands: [], antiIdle: false, webhookUrl: '', detailedLogs: false, futureBot: { keep: true } },
      createdAt: Date.now()
    }]
  }
  fs.writeFileSync(stateFile, JSON.stringify(future, null, 2) + '\n', { mode: 0o600 })
  fs.copyFileSync(stateFile, stateFile + '.bak')
  const before = new Map()
  for (const file of [stateFile, stateFile + '.bak']) {
    before.set(file, { bytes: fs.readFileSync(file), mtime: fs.statSync(file).mtimeMs })
  }
  const panel = spawnPanel(['-r', PRELOAD, path.join(ROOT, 'agent/index.js')], {
    PANEL_DATA_DIR: dataDir,
    PANEL_SOCKET: socketPath,
    PANEL_TEST_CONTROL: control,
    PANEL_TEST_STATE: stateFile
  })
  try {
    await waitFor(async () => {
      try { return (await request({ socketPath, path: '/health' })).status === 200 } catch { return false }
    }, 'newer-state agent did not start')
    await delay(450)
    const res = await request({
      socketPath,
      path: '/bots/future-bot/settings',
      method: 'PUT',
      headers: { 'x-panel-session-id': 'verified-test-session' },
      body: settingsBody('/changed')
    })
    assert.equal(res.status, 409, res.text)
    assert.match(res.data.error, /newer settings format/)
    const favorite = await request({
      socketPath, path: '/servers/future-server/favorite-commands', method: 'PATCH',
      body: { command: '/changed', favorite: true }
    })
    assert.equal(favorite.status, 409, favorite.text)
    const stateRes = await request({ socketPath, path: '/state', headers: { 'x-panel-session-id': 'verified-test-session' } })
    assert.deepEqual(stateRes.data.servers[0].favoriteCommands, ['/future'])
    assert.equal(stateRes.data.bots[0].joinCommand, '/future')
    assert.deepEqual(stateRes.data.bots[0].settings.futureBot, { keep: true })
  } finally {
    await stop(panel)
    for (const [file, snapshot] of before) {
      assert.deepEqual(fs.readFileSync(file), snapshot.bytes, `${path.basename(file)} changed on a newer format`)
      assert.equal(fs.statSync(file).mtimeMs, snapshot.mtime, `${path.basename(file)} was rewritten on a newer format`)
    }
    assert.equal(fs.existsSync(stateFile + '.tmp'), false, 'newer format left a temp state file')
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
}

async function testPanel() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-panel-api-'))
  const socketPath = path.join(dataDir, 'agent.sock')
  const stateFile = path.join(dataDir, 'state.json')
  const control = path.join(dataDir, 'control')
  const headersFile = path.join(dataDir, 'upstream.jsonl')
  const clockFile = path.join(dataDir, 'clock')
  const chatFile = path.join(dataDir, 'chats.jsonl')
  fs.mkdirSync(control)
  writeCredentials(dataDir)
  const fakeServer = await startFakeStatusServer({ protocol: 765, version: '1.20.4' })
  const port = await freePort()
  const now = Date.now()
  const initial = {
    version: 2,
    settings: { staggerMs: 2000, futureGlobal: { keep: true } },
    accounts: [
      { id: 'account-buffer', label: 'Pending save', needsLogin: true, lastError: 'previous sign-in error', createdAt: now },
      { id: 'account-a', label: 'Account A', name: null, needsLogin: true, lastError: null, createdAt: now },
      { id: 'account-b', label: 'Account B', name: null, needsLogin: true, lastError: null, createdAt: now },
      { id: 'account-short', label: 'Short code', name: null, needsLogin: true, lastError: null, createdAt: now },
      { id: 'account-profile', label: 'Custom profile label', name: null, needsLogin: true, lastError: null, createdAt: now }
    ],
    servers: [{
      id: 'server', name: 'Fake server', host: '127.0.0.1', port: fakeServer.port,
      version: '1.20.4', protocol: 765, clamped: false, lastPing: now, lastError: null, createdAt: now
    }, {
      id: 'other-server', name: 'Separate profile', host: '127.0.0.1', port: fakeServer.port,
      version: '1.20.4', protocol: 765, clamped: false, lastPing: now, lastError: null, createdAt: now
    }],
    bots: [{
      id: 'bot', name: 'Bot', accountId: 'account-profile', serverId: 'server', desiredState: 'stopped',
      joinCommand: '/join', settings: {
        joinDelayMs: null, extraCommands: [], antiIdle: false, webhookUrl: '', detailedLogs: false,
        futureFlag: { keep: true }
      },
      createdAt: now
    }]
  }
  fs.writeFileSync(stateFile, JSON.stringify(initial, null, 2) + '\n', { mode: 0o600 })
  const agent = spawnPanel(['-r', PRELOAD, path.join(ROOT, 'agent/index.js')], {
    PANEL_DATA_DIR: dataDir,
    PANEL_SOCKET: socketPath,
    PANEL_TEST_CONTROL: control,
    PANEL_TEST_STATE: stateFile,
    PANEL_TEST_CLOCK: clockFile,
    PANEL_TEST_CHATS: chatFile
  })
  const web = spawnPanel(['-r', WEB_PRELOAD, path.join(ROOT, 'web/index.js')], {
    PANEL_DATA_DIR: dataDir,
    PANEL_SOCKET: socketPath,
    PANEL_PORT: String(port),
    PANEL_TEST_HEADERS: headersFile,
    PANEL_TEST_PUSH: path.join(dataDir, 'push-test.log'),
    PANEL_SECURE: '1',
    PANEL_HTTPS_ORIGIN: 'https://panel.example.com'
  })
  let eventsA = null
  let eventsB = null
  try {
    await waitFor(async () => {
      try { return (await request({ socketPath, path: '/health' })).status === 200 } catch { return false }
    }, 'agent did not start')
    await waitFor(async () => {
      try { return (await request({ port, path: '/api/session' })).status === 200 } catch { return false }
    }, 'web did not start')

    const cookieA = await login(port)
    const cookieB = await login(port)
    assert.notEqual(cookieA, cookieB, 'two sessions received the same cookie')
    assert.equal(cookieA.split('.')[0].split('=')[1].length, 24, 'session ID is not the expected random size')

    assert.equal((await request({ port, path: '/api/push' })).status, 401)
    assert.equal((await request({ port, path: '/push-worker.js' })).headers['cache-control'], 'no-store')
    const keyInfo = await request({ port, path: '/api/push', cookie: cookieA, headers: { host: 'panel.example.com' } })
    assert.equal(keyInfo.status, 200, keyInfo.text)
    assert.equal(keyInfo.data.enabled, false)
    assert.equal(keyInfo.data.publicKey.length, 87)
    assert.equal((await request({ port, path: '/api/push', cookie: cookieA, headers: { host: 'relative.example.com' } })).status, 403)
    const deviceA = await enrollPush(port, cookieA, 'a', true)
    const interimDevice = await enrollPush(port, cookieB, 'b')
    let pushRes = await request({ port, path: '/api/push', cookie: deviceA })
    assert.deepEqual(pushRes.data, { enabled: true, publicKey: keyInfo.data.publicKey })
    pushRes = await request({ port, path: '/api/push/test', method: 'POST', cookie: deviceA, body: {}, headers: { host: 'panel.example.com', origin: 'https://panel.example.com' } })
    assert.equal(pushRes.status, 200, pushRes.text)
    const relay = JSON.parse(fs.readFileSync(path.join(dataDir, 'push-test.log'), 'utf8'))
    assert.equal(relay.endpoint, 'https://fcm.googleapis.com/fcm/send/push-test-a')
    assert.match(relay.payload.body, /can receive mc-panel alerts/)
    pushRes = await request({ port, path: '/api/push', method: 'DELETE', cookie: interimDevice, body: {} })
    assert.equal(pushRes.status, 200, pushRes.text)
    assert.equal((await request({ port, path: '/api/push', cookie: interimDevice })).data.enabled, false)
    const deviceB = await enrollPush(port, cookieB, 'b')

    eventsA = openEvents(port, cookieA)
    eventsB = openEvents(port, cookieB)
    await delay(100)

    const [loginA, loginB] = await Promise.all([
      request({ port, path: '/api/accounts/account-a/login', method: 'POST', cookie: cookieA, body: {} }),
      request({ port, path: '/api/accounts/account-b/login', method: 'POST', cookie: cookieB, body: {} })
    ])
    assert.equal(loginA.status, 202, loginA.text)
    assert.equal(loginB.status, 202, loginB.text)
    assert.ok(loginA.data.attemptId && loginB.data.attemptId)
    assert.notEqual(loginA.data.attemptId, loginB.data.attemptId)

    const stolen = await request({ port, path: '/api/accounts/account-a/login', method: 'POST', cookie: cookieB, body: {} })
    assert.equal(stolen.status, 409, 'another session adopted an active sign-in')
    assert.match(stolen.data.error, /another session/)

    await waitFor(async () => {
      const [dataA, dataB] = await Promise.all([state(port, cookieA), state(port, cookieB)])
      return accountState(dataA, 'account-a').authCode && accountState(dataB, 'account-b').authCode
    }, 'concurrent fake codes were not issued')
    const stateA = await state(port, cookieA)
    const stateB = await state(port, cookieB)
    assert.equal(accountState(stateA, 'account-a').authCode.code, 'CODE-ACCOUNT-A-1')
    assert.equal(accountState(stateA, 'account-b').authCode, null)
    assert.equal(accountState(stateB, 'account-b').authCode.code, 'CODE-ACCOUNT-B-1')
    assert.equal(accountState(stateB, 'account-a').authCode, null)

    await waitFor(() => eventsA.events.some((event) => event.type === 'auth-code') && eventsB.events.some((event) => event.type === 'auth-code'), 'auth-code SSE did not arrive', 4000)
    const codesA = eventsA.events.filter((event) => event.type === 'auth-code').map((event) => event.data)
    const codesB = eventsB.events.filter((event) => event.type === 'auth-code').map((event) => event.data)
    assert.deepEqual(codesA.map((code) => code.code), ['CODE-ACCOUNT-A-1'])
    assert.deepEqual(codesB.map((code) => code.code), ['CODE-ACCOUNT-B-1'])
    assert.equal(codesA[0].attemptId, loginA.data.attemptId)
    assert.equal(codesB[0].attemptId, loginB.data.attemptId)
    assert.ok(codesA[0].expiresAt > Date.now())

    await request({ port, path: '/api/state', cookie: cookieA, headers: { 'x-panel-session-id': 'spoofed-session' } })
    await waitFor(() => fs.existsSync(headersFile), 'upstream header log missing')
    const upstream = fs.readFileSync(headersFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    assert.ok(upstream.length >= 3)
    for (const entry of upstream) {
      const keys = Object.keys(entry.headers).map((key) => key.toLowerCase())
      assert.equal(keys.includes('cookie'), false, 'web forwarded the login cookie')
      assert.match(String(entry.headers['x-panel-session-id']), /^[A-Za-z0-9_-]{16,64}$/)
    }
    assert.equal(upstream.some((entry) => entry.headers['x-panel-session-id'] === 'spoofed-session'), false, 'client session header was forwarded')

    const shortLogin = await request({ port, path: '/api/accounts/account-short/login', method: 'POST', cookie: cookieA, body: {} })
    assert.equal(shortLogin.status, 202)
    await waitFor(async () => {
      const code = accountState(await state(port, cookieA), 'account-short').authCode
      return code && code.expiresAt <= Date.now() + 1000
    }, 'short code was not issued')
    await waitFor(async () => accountState(await state(port, cookieA), 'account-short').authCode === null, 'expired code remained on the server', 4000)

    const profileLogin = await request({ port, path: '/api/accounts/account-profile/login', method: 'POST', cookie: cookieA, body: {} })
    assert.equal(profileLogin.status, 202)
    await waitFor(async () => {
      const account = accountState(await state(port, cookieA), 'account-profile')
      return account.name === 'ProfileName' && account.needsLogin === false
    }, 'fake profile sign-in did not finish')
    const profile = accountState(await state(port, cookieA), 'account-profile')
    assert.equal(profile.label, 'Custom profile label', 'sign-in overwrote a custom label')

    const favoritePath = '/api/servers/server/favorite-commands'
    const changeFavorite = (command, favorite, options = {}) => request({
      port, path: favoritePath, method: 'PATCH', cookie: cookieA, body: { command, favorite }, ...options
    })
    assert.deepEqual((await state(port, cookieA)).servers.map((server) => server.favoriteCommands), [[], []])
    assert.equal((await changeFavorite('/home', true, { cookie: undefined })).status, 401)
    assert.equal((await changeFavorite('/home', true, { headers: { origin: 'https://other.invalid' } })).status, 403)
    for (const command of ['', ['foo'], '/one\n/two', '/one\u2028/two', '/one\0', 'x'.repeat(257)]) {
      assert.equal((await changeFavorite(command, true)).status, 400)
    }
    assert.equal((await changeFavorite('/home', 'true')).status, 400)
    assert.equal((await changeFavorite('/home', true, { path: '/api/servers/unknown/favorite-commands' })).status, 404)

    const saves = await Promise.all([changeFavorite('  /home  ', true), changeFavorite('/status', true, { cookie: cookieB })])
    for (const save of saves) assert.equal(save.status, 200, save.text)
    const savedFavorites = (await state(port, cookieB)).servers[0].favoriteCommands
    assert.deepEqual(savedFavorites.slice().sort(), ['/home', '/status'])
    assert.deepEqual((await changeFavorite('/home', true)).data.favoriteCommands, savedFavorites, 'duplicate changed the list')
    const otherPath = '/api/servers/other-server/favorite-commands'
    assert.equal((await changeFavorite('/lobby', true, { path: otherPath })).status, 200)
    assert.deepEqual((await state(port, cookieA)).servers.map((server) => server.favoriteCommands), [savedFavorites, ['/lobby']])
    for (let i = 0; i < 18; i++) assert.equal((await changeFavorite('/favorite-' + i, true)).status, 200)
    assert.equal((await changeFavorite('/over-capacity', true)).status, 409)

    const diskBeforeFavoriteFailure = fs.readFileSync(stateFile, 'utf8')
    fs.writeFileSync(path.join(control, 'fail-rename'), '')
    try {
      const failedRemove = await changeFavorite('/status', false)
      assert.equal(failedRemove.status, 500, failedRemove.text)
      assert.equal((await state(port, cookieA)).servers[0].favoriteCommands.length, 20)
      assert.ok((await state(port, cookieA)).servers[0].favoriteCommands.includes('/status'))
      assert.equal(fs.readFileSync(stateFile, 'utf8'), diskBeforeFavoriteFailure)
    } finally {
      fs.rmSync(path.join(control, 'fail-rename'))
    }
    const removedFavorite = await changeFavorite('/status', false)
    assert.equal(removedFavorite.status, 200, removedFavorite.text)
    assert.equal(removedFavorite.data.favoriteCommands.length, 19)
    assert.ok(!removedFavorite.data.favoriteCommands.includes('/status'))
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).servers[0].favoriteCommands, removedFavorite.data.favoriteCommands)
    assert.equal(botState(await state(port, cookieA)).joinCommand, '/join', 'favorites changed the on-join command')

    const offered = (await state(port, cookieA)).versions
    assert.ok(offered.includes('1.20') && offered.includes('26.1.2'), 'the supported version list is not offered')
    const invalidPin = await request({ port, path: '/api/bots/bot/settings', method: 'PUT', cookie: cookieA, body: settingsBody('/invalid-pin', { version: '1.19.4' }) })
    assert.equal(invalidPin.status, 400, invalidPin.text)

    const beforeFailure = fs.readFileSync(stateFile, 'utf8')
    fs.writeFileSync(path.join(control, 'fail-write'), '')
    let res = await request({ port, path: '/api/bots/bot/settings', method: 'PUT', cookie: cookieA, body: settingsBody('/write-failed') })
    assert.equal(res.status, 500, res.text)
    assert.match(res.data.error, /previous settings kept/)
    let current = await state(port, cookieA)
    assert.equal(botState(current).joinCommand, '/join')
    assert.deepEqual(botState(current).settings.futureFlag, { keep: true })
    assert.equal(fs.readFileSync(stateFile, 'utf8'), beforeFailure)
    fs.rmSync(path.join(control, 'fail-write'))

    fs.writeFileSync(path.join(control, 'fail-rename'), '')
    res = await request({ port, path: '/api/bots/bot/settings', method: 'PUT', cookie: cookieA, body: settingsBody('/rename-failed') })
    assert.equal(res.status, 500, res.text)
    current = await state(port, cookieA)
    assert.equal(botState(current).joinCommand, '/join')
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).bots[0].joinCommand, '/join')
    fs.rmSync(path.join(control, 'fail-rename'))

    res = await request({ port, path: '/api/bots/bot/settings', method: 'PUT', cookie: cookieA, body: settingsBody('/saved', { version: '1.20' }) })
    assert.equal(res.status, 200, res.text)
    current = await state(port, cookieA)
    assert.equal(botState(current).joinCommand, '/saved')
    assert.equal(botState(current).settings.version, '1.20')
    assert.deepEqual(botState(current).settings.futureFlag, { keep: true })
    const savedDisk = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    assert.deepEqual(savedDisk.settings.futureGlobal, { keep: true })
    assert.equal(savedDisk.bots[0].joinCommand, '/saved')

    fs.writeFileSync(path.join(control, 'fail-chmod'), '')
    res = await request({ port, path: '/api/bots/bot/settings', method: 'PUT', cookie: cookieA, body: settingsBody('/post-commit') })
    assert.equal(res.status, 200, res.text)
    current = await state(port, cookieA)
    assert.equal(botState(current).joinCommand, '/post-commit', 'post-commit housekeeping rolled memory back')
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).bots[0].joinCommand, '/post-commit', 'post-commit housekeeping did not commit disk')
    fs.rmSync(path.join(control, 'fail-chmod'))

    const start = await request({ port, path: '/api/bots/bot/start', method: 'POST', cookie: cookieA, body: {} })
    assert.equal(start.status, 202, start.text)
    await waitFor(async () => botState(await state(port, cookieA)).status === 'online', 'fake bot did not start')
    const markerCommand = '/warp  fake-only token=FAKE_COMMAND_LOG_CONTENT'
    const sent = await request({ port, path: '/api/bots/command', method: 'POST', cookie: cookieA, body: { botId: 'bot', command: markerCommand } })
    assert.deepEqual(sent.data.sent, ['bot'])
    const logsPath = '/api/bots/bot/logs'
    assert.equal((await request({ port, path: logsPath + '?view=debug' })).status, 401)
    assert.equal((await request({ port, path: logsPath + '?view=bad', cookie: cookieA })).status, 400)
    const chat = await request({ port, path: logsPath + '?view=chat', cookie: cookieB })
    const debug = await request({ port, path: logsPath + '?view=debug', cookie: cookieB })
    assert.deepEqual(chat.data, { lines: [] })
    assert.equal(debug.headers['cache-control'], 'no-store')
    assert.ok(debug.data.lines.some((line) => line.type === 'command' && line.text === 'sent (manual): command'))
    assert.doesNotMatch(debug.text, /FAKE_COMMAND_LOG_CONTENT/)
    assert.equal(Object.hasOwn(botState(await state(port, cookieB)).settings, 'detailedLogs'), false)
    await waitFor(() => eventsA.events.some((event) => event.type === 'bot-logs-changed' && event.data.view === 'debug' && event.data.botIds.includes('bot')), 'log invalidation did not arrive')
    assert.doesNotMatch(JSON.stringify(eventsA.events), /FAKE_COMMAND_LOG_CONTENT/)
    assert.doesNotMatch(agent.output(), /FAKE_COMMAND_LOG_CONTENT/)
    assert.doesNotMatch(fs.readFileSync(stateFile, 'utf8'), /FAKE_COMMAND_LOG_CONTENT/)
    const stop = await request({ port, path: '/api/bots/bot/stop', method: 'POST', cookie: cookieA, body: {} })
    assert.equal(stop.status, 200, stop.text)
    await waitFor(async () => botState(await state(port, cookieA)).status === 'offline', 'fake bot did not stop')

    // Drive the real agent scheduler through the authenticated web proxy with a test-only clock and fake bot.
    const schedulePath = '/api/bots/bot/schedules'
    const advance = (time) => {
      fs.writeFileSync(clockFile + '.tmp', String(Date.parse(`2040-06-01T${time}:00Z`)))
      fs.renameSync(clockFile + '.tmp', clockFile)
    }
    const job = (time, action, commands) => ({ date: '2040-06-01', time, action, zone: 'UTC', repeat: 'once', commands })
    const scheduleCall = (method = 'GET', body, id = '', extra = {}) => request({
      port, path: schedulePath + id, method, body, cookie: cookieA, ...extra
    })
    advance('10:00')
    assert.equal((await scheduleCall('GET', undefined, '', { cookie: undefined })).status, 401)
    assert.equal((await scheduleCall('POST', job('10:01', 'start'), '', { headers: { origin: 'https://not-panel.test' } })).status, 403)
    assert.equal((await scheduleCall('POST', null)).status, 400)
    fs.writeFileSync(path.join(control, 'fail-write'), '')
    assert.equal((await scheduleCall('POST', job('10:01', 'start'))).status, 500)
    assert.deepEqual((await scheduleCall()).data.schedules, [])
    fs.rmSync(path.join(control, 'fail-write'))

    // Sign-in clears an unrelated account error in memory and queues the normal delayed write.
    const signIn = await request({ port, path: '/api/accounts/account-buffer/login', method: 'POST', cookie: cookieA, body: {} })
    assert.equal(signIn.status, 202, signIn.text)
    const savedAccountError = () => accountState(JSON.parse(fs.readFileSync(stateFile, 'utf8')), 'account-buffer').lastError
    assert.equal(savedAccountError(), 'previous sign-in error', 'unrelated save was not pending')
    fs.writeFileSync(path.join(control, 'fail-write-once'), '')
    assert.equal((await scheduleCall('POST', job('10:01', 'start'))).status, 500)
    assert.deepEqual((await scheduleCall()).data.schedules, [])
    await waitFor(() => savedAccountError() === null, 'failed schedule write canceled an unrelated queued save')

    for (const planned of [job('10:01', 'commands', ['/offline']), job('10:02', 'start'),
      job('10:03', 'commands', ['/a', '/b']), job('10:04', 'stop')]) {
      const added = await scheduleCall('POST', planned)
      assert.equal(added.status, 201, added.text)
    }
    let scheduled = (await scheduleCall()).data.schedules
    const lastId = '/' + scheduled.at(-1).id
    assert.equal((await scheduleCall('PATCH', { enabled: false }, lastId)).status, 200)
    assert.equal((await scheduleCall()).data.schedules.at(-1).next, null)
    assert.equal((await scheduleCall('PUT', job('10:04', 'stop'), lastId)).status, 200)
    assert.equal((await scheduleCall('PATCH', { enabled: true }, lastId)).status, 200)
    assert.equal((await state(port, cookieA)).bots[0].schedules, undefined, 'commands leaked into fleet state')
    advance('10:01')
    await waitFor(async () => /offline/.test((await scheduleCall()).data.schedules[0].last?.message), 'offline command job did not show a result')
    advance('10:02')
    await waitFor(async () => botState(await state(port, cookieA)).status === 'online', 'scheduled start did not connect the fake bot')
    advance('10:03')
    await waitFor(async () => /Submitted 2 of 2/.test((await scheduleCall()).data.schedules[2].last?.message), 'scheduled commands were not submitted')
    const scheduledChats = fs.readFileSync(chatFile, 'utf8').trim().split('\n').map(JSON.parse)
    assert.deepEqual(scheduledChats.filter((line) => ['/offline', '/a', '/b'].includes(line)), ['/a', '/b'])
    advance('10:04')
    await waitFor(async () => botState(await state(port, cookieA)).status === 'offline', 'scheduled stop did not stop the fake bot')
    const savedScheduleState = JSON.parse(fs.readFileSync(stateFile, 'utf8')).bots[0]
    assert.equal(savedScheduleState.desiredState, 'stopped')
    assert.equal(savedScheduleState.schedules.at(-1).last.action, 'stop')
    assert.equal((await scheduleCall('DELETE', {}, lastId)).status, 200)
    assert.equal((await scheduleCall()).data.schedules.length, 3)
    fs.rmSync(clockFile)

    const movedServer = await startFakeStatusServer({ protocol: 765, version: '1.20.4' })
    try {
      const moved = await request({ port, path: '/api/servers/server', method: 'PATCH', cookie: cookieA, body: { port: movedServer.port } })
      assert.equal(moved.status, 200, moved.text)
      current = await state(port, cookieA)
      assert.equal(current.servers[0].version, '1.20.4', 'the moved server was not re-resolved')
      assert.equal(Object.hasOwn(current.servers[0], 'versionCheck'), false, 'no probe snapshot may be exposed')
    } finally {
      await movedServer.close()
    }

    res = await request({ port, path: '/api/logout', method: 'POST', cookie: deviceA, body: {} })
    assert.equal(res.status, 200, res.text)
    assert.equal((await request({ port, path: '/api/state', cookie: cookieA })).status, 401, 'logout must revoke the session')
    assert.equal((await request({ port, path: logsPath + '?view=debug', cookie: cookieA })).status, 401, 'logout must revoke log reads')
    assert.equal((await state(port, cookieB)).bots.length > 0, true, 'logout must not revoke other sessions')

    const cookieC = await login(port)
    assert.equal((await request({ port, path: '/api/push', cookie: cookieC + '; ' + deviceA.split('; ')[1] })).data.enabled, false, 'logout must remove a registration even when its enrollment response was dropped')
    assert.equal((await request({ port, path: '/api/push', cookie: deviceB })).data.enabled, true)
    res = await request({ port, path: '/api/logout-everywhere', method: 'POST', cookie: cookieC, body: {} })
    assert.equal(res.status, 200, res.text)
    assert.equal((await request({ port, path: '/api/state', cookie: cookieB })).status, 401, 'logout everywhere must revoke other sessions')
    assert.equal((await request({ port, path: '/api/state', cookie: cookieC })).status, 401, 'logout everywhere must revoke the current session')
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'push-devices')), [], 'logout everywhere must remove all devices')
    const storedSessions = JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8')).sessions
    assert.deepEqual(storedSessions, {}, 'logout everywhere must clear sessions.json')

    for (let i = 0; i < 5; i++) {
      res = await request({
        port,
        path: '/api/login',
        method: 'POST',
        headers: { 'x-forwarded-for': `198.51.100.${i + 1}` },
        body: { password: 'wrong-password' }
      })
      assert.equal(res.status, 401, res.text)
    }
    res = await request({
      port,
      path: '/api/login',
      method: 'POST',
      headers: { 'x-forwarded-for': '198.51.100.200' },
      body: { password: PASSWORD }
    })
    assert.equal(res.status, 429, 'forwarded headers must not bypass the per-IP limiter')
    assert.ok(res.data.retryAfter > 0 && res.data.retryAfter <= 60)

    for (const name of ['sessions.json', 'login-attempts.json', 'security.log']) {
      assert.equal(fs.statSync(path.join(dataDir, name)).mode & 0o777, 0o600, `${name} must be 0600`)
    }
    const logEntries = fs.readFileSync(path.join(dataDir, 'security.log'), 'utf8').trim().split('\n').map(JSON.parse)
    assert.ok(logEntries.some((entry) => entry.event === 'login_success'), 'successful logins must be logged')
    assert.equal(logEntries.filter((entry) => entry.event === 'login_failed').length, 5, 'failed logins must be logged')
    assert.equal(logEntries.filter((entry) => entry.event === 'login_locked').length, 1, 'lockout must be logged once')
    assert.equal(logEntries.some((entry) => entry.ip === '127.0.0.1'), true, 'logs must record the socket IP')

    console.log('panel integration tests passed; sessions/settings/schedules and server favorites are isolated and atomic, limiter resists header spoofing, security log is private')
  } catch (err) {
    err.message += `\nagent output:\n${agent.output()}\nweb output:\n${web.output()}`
    throw err
  } finally {
    if (eventsA) eventsA.close()
    if (eventsB) eventsB.close()
    await stop(web)
    await stop(agent)
    await fakeServer.close()
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
}

async function main() {
  await testNewerStateWritesBlocked()
  await testPanel()
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
