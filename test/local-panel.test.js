'use strict'

const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const fs = require('node:fs/promises')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { promisify } = require('node:util')

const exec = promisify(execFile)
const root = path.join(__dirname, '..')

async function main() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'panel-launch-'))
  const qa = path.join(dir, 'qa')
  const production = path.join(dir, 'live.sock')
  const productionDataDir = path.join(dir, 'live-data')
  const row = { id: 'bot', accountId: 'account', status: 'offline', desiredState: 'stopped', retryAt: null }
  const methods = []
  const server = http.createServer((req, res) => {
    methods.push(`${req.method} ${req.url}`)
    res.end(JSON.stringify({ bots: [row] }))
  })
  const run = (role, options = {}) => exec(process.execPath, ['scripts/local-panel.js', role], {
    cwd: dir, timeout: 6500, env: { ...process.env, ...options }
  }).then(({ stdout }) => JSON.parse(stdout))
  try {
    for (const part of ['scripts', 'agent', 'web', 'qa', 'live-data']) await fs.mkdir(path.join(dir, part), { mode: 0o700 })
    for (const file of ['scripts/credentials.js', 'scripts/local-panel.js']) await fs.copyFile(path.join(root, file), path.join(dir, file))
    for (const role of ['agent', 'web']) {
      await fs.writeFile(path.join(dir, role, 'index.js'), `console.log(JSON.stringify({ role: '${role}', data: process.env.PANEL_DATA_DIR, socket: process.env.PANEL_SOCKET, port: process.env.PANEL_PORT, origin: process.env.PANEL_PUBLIC_ORIGIN, secure: process.env.PANEL_SECURE }))`)
    }
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(production, resolve) })
    const env = { PANEL_DATA_DIR: '/unchanged', PANEL_SOCKET: '/unchanged/socket', PANEL_PORT: '3005', PANEL_PUBLIC_ORIGIN: 'https://unchanged.example', PANEL_SECURE: '1' }
    assert.deepEqual(await run('agent', env), { role: 'agent', data: env.PANEL_DATA_DIR, socket: env.PANEL_SOCKET, port: env.PANEL_PORT, origin: env.PANEL_PUBLIC_ORIGIN, secure: env.PANEL_SECURE })
    assert.deepEqual(methods, [])

    const marker = path.join(dir, '.panel-qa.json')
    const socket = path.join(qa, 'agent.sock')
    const config = { dataDir: qa, port: 3014, productionDataDir, productionSocket: production }
    await fs.writeFile(marker, JSON.stringify(config))
    await assert.rejects(run('agent'), /QA state or password is missing/)
    await fs.writeFile(path.join(qa, 'state.json'), JSON.stringify({ bots: [row] }))
    await fs.writeFile(path.join(qa, 'password.json'), JSON.stringify({
      algorithm: 'scrypt', salt: 'a'.repeat(64), hash: 'b'.repeat(64), sessionSecret: 'c'.repeat(64)
    }))

    const expected = { data: qa, socket, port: '3014', origin: '', secure: '0' }
    assert.deepEqual(await run('web', env), { role: 'web', ...expected })
    assert.deepEqual(methods, [], 'web must not need to probe the production bot')
    row.status = 'online'
    await assert.rejects(run('agent', env), /not confirmed offline and stopped/)
    row.status = 'offline'
    row.retryAt = Date.now() + 60000
    await assert.rejects(run('agent', env), /not confirmed offline and stopped/)
    row.retryAt = null
    assert.deepEqual(await run('agent', env), { role: 'agent', ...expected })
    assert.deepEqual(methods, ['GET /state', 'GET /state', 'GET /state'])

    await fs.writeFile(socket, 'leave an existing socket path alone')
    await assert.rejects(run('agent'), /QA agent socket already exists/)
    assert.equal(await fs.readFile(socket, 'utf8'), 'leave an existing socket path alone')
    await fs.writeFile(path.join(qa, 'npm-agent.lock'), 'existing lock')
    await assert.rejects(run('agent'), /EEXIST/)
    await fs.rm(socket)
    await fs.rm(path.join(qa, 'npm-agent.lock'))
    await fs.symlink(productionDataDir, path.join(qa, 'auth'))
    await assert.rejects(run('agent'), /QA auth directory must not be a symlink/)
    await fs.rm(path.join(qa, 'auth'))
    await fs.mkdir(path.join(qa, 'auth'))
    await fs.symlink(productionDataDir, path.join(qa, 'auth', 'account'))
    await assert.rejects(run('agent'), /QA auth files must not be symlinks/)
    await fs.writeFile(marker, JSON.stringify({ ...config, dataDir: productionDataDir }))
    await assert.rejects(run('web'), /disjoint from production/)
    await fs.writeFile(marker, JSON.stringify({ ...config, port: 3005 }))
    await assert.rejects(run('web'), /non-production port/)
    await fs.writeFile(marker, '{ bad json with private content')
    await assert.rejects(run('web'), (err) => err.stderr.includes('could not read QA JSON') && !err.stderr.includes('private content'))
    console.log('local npm startup: unchanged defaults, isolated QA settings, stopped live bot guard, existing socket/lock guard, and safe errors passed')
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve))
    await fs.rm(dir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
