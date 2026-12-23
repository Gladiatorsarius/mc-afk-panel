'use strict'

const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const fs = require('node:fs/promises')
const http = require('node:http')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

const root = path.join(__dirname, '..')
const listen = (server, ...args) => new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(...args, resolve)
})
const close = (server) => new Promise((resolve) => server.close(resolve))

function get(options) {
  return new Promise((resolve, reject) => {
    const req = http.get({ ...options, signal: AbortSignal.timeout(500) }, (res) => {
      res.setEncoding('utf8')
      let text = ''
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, text }))
      res.on('error', reject)
    })
    req.on('error', reject)
  })
}

async function main() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'panel-dev-'))
  const dataDir = path.join(dir, 'qa')
  const productionDataDir = path.join(dir, 'live-data')
  const productionSocket = path.join(dir, 'live.sock')
  const agentSocket = path.join(dataDir, 'agent.sock')
  const marker = path.join(dir, '.panel-qa.json')
  const children = new Set()
  const offline = { id: 'bot', accountId: 'account', status: 'offline', desiredState: 'stopped', retryAt: null }
  const methods = []
  const prod = http.createServer((req, res) => {
    methods.push(`${req.method} ${req.url}`)
    res.end(JSON.stringify({ bots: [offline] }))
  })
  const blocker = net.createServer()

  function run(npm = false) {
    const child = spawn(npm ? 'npm' : process.execPath, npm ? ['run', 'dev'] : ['scripts/local-panel.js', 'dev'], {
      cwd: dir, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PANEL_DATA_DIR: path.join(dir, 'must-not-use') }
    })
    children.add(child)
    let output = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk })
    const done = new Promise((resolve, reject) => {
      child.on('error', reject)
      child.on('close', (code, signal) => {
        children.delete(child)
        resolve({ code, signal, output })
      })
    })
    const finished = (ms = 10000) => Promise.race([done, delay(ms, null, { ref: false }).then(() => { throw new Error(output || 'panel dev timed out') })])
    return { child, finished, output: () => output }
  }

  try {
    for (const part of ['scripts', 'agent', 'web']) await fs.cp(path.join(root, part), path.join(dir, part), { recursive: true })
    await fs.copyFile(path.join(root, 'package.json'), path.join(dir, 'package.json'))
    await fs.symlink(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir')
    await fs.mkdir(dataDir, { mode: 0o700 })
    await fs.mkdir(productionDataDir, { mode: 0o700 })
    await listen(prod, productionSocket)
    await listen(blocker, 0, '127.0.0.1')
    const port = blocker.address().port
    const state = path.join(dataDir, 'state.json')
    await fs.writeFile(state, JSON.stringify({ version: 3, settings: {}, bots: [offline], accounts: [], servers: [] }))
    await fs.writeFile(path.join(dataDir, 'password.json'), JSON.stringify({ algorithm: 'scrypt', salt: 'a'.repeat(64), hash: 'b'.repeat(64), sessionSecret: 'c'.repeat(64) }))

    const missing = await run().finished()
    assert.equal(missing.code, 1)
    assert.match(missing.output, /needs .panel-qa.json/)
    await assert.rejects(fs.stat(path.join(dir, 'must-not-use')), { code: 'ENOENT' })

    await fs.writeFile(marker, JSON.stringify({ dataDir, productionDataDir, productionSocket, port }))
    const busy = await run().finished()
    assert.equal(busy.code, 1)
    assert.match(busy.output, /loopback port is unavailable/)
    assert.deepEqual(methods, [])
    await close(blocker)

    offline.status = 'online'
    const counterpart = await run().finished()
    assert.equal(counterpart.code, 1)
    assert.match(counterpart.output, /production copy.*not confirmed offline/)
    await assert.rejects(get({ host: '127.0.0.1', port, path: '/api/session' }), { code: 'ECONNREFUSED' })
    offline.status = 'offline'

    await fs.writeFile(state, JSON.stringify({ version: 3, settings: {}, bots: [offline, { ...offline, id: 'second-bot', accountId: 'second-account' }], accounts: [], servers: [] }))
    const live = run(true)
    const limits = performance.now() + 10000
    let health, web
    while (performance.now() < limits) {
      try {
        health = await get({ socketPath: agentSocket, path: '/health' })
        web = await get({ host: '127.0.0.1', port, path: '/api/session' })
        if (health.status === 200 && web.status === 200) break
      } catch {}
      await delay(100)
    }
    assert.deepEqual(JSON.parse(web?.text || '{}'), { authenticated: false }, live.output())
    assert.equal(JSON.parse(health.text).botsRunning, 0)
    assert.match(live.output(), /agent listening[\s\S]*web listening/)
    process.kill(-live.child.pid, 'SIGINT')
    await live.finished()
    await assert.rejects(fs.stat(agentSocket), { code: 'ENOENT' })
    await assert.rejects(fs.stat(path.join(dataDir, 'npm-agent.lock')), { code: 'ENOENT' })
    await assert.rejects(get({ host: '127.0.0.1', port, path: '/api/session' }), { code: 'ECONNREFUSED' })

    await fs.writeFile(path.join(dir, 'web', 'index.js'), 'process.exit(4)')
    const webFailure = await run().finished()
    assert.equal(webFailure.code, 1)
    assert.match(webFailure.output, /web exited \(4\); stopping the panel/)
    await assert.rejects(fs.stat(agentSocket), { code: 'ENOENT' })
    await assert.rejects(fs.stat(path.join(dataDir, 'npm-agent.lock')), { code: 'ENOENT' })
    assert.deepEqual(methods, ['GET /state', 'GET /state', 'GET /state'])
    console.log('npm dev: isolated real agent/web startup, no bot connection, Ctrl+C cleanup, missing config/occupied port/production guard, and sibling failure passed')
  } finally {
    for (const child of children) {
      try { process.kill(-child.pid, 'SIGKILL') } catch (err) { if (err.code !== 'ESRCH') throw err }
    }
    if (blocker.listening) await close(blocker)
    if (prod.listening) await close(prod)
    await fs.rm(dir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
