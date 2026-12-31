'use strict'

const assert = require('node:assert')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const { randomBytes } = require('node:crypto')
const { promisify } = require('node:util')
const os = require('node:os')
const path = require('node:path')
const { execFile, execFileSync } = require('node:child_process')
const exec = promisify(execFile)
const { SANDBOX_LIMITS, runScript } = require('../agent/script-sandbox')
const { LARGE_WINDOW_SCRIPT, LARGE_WINDOW_LOG } = require('./large-window-fixture')

const ROOT = path.join(__dirname, '..')
const NODE = process.execPath
const PRELOAD = path.join(__dirname, 'panel-preload.js')

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(check, message, timeout = 10000) {
  const deadline = Date.now() + timeout
  let last
  for (;;) {
    try {
      const value = await check()
      if (value) return value
    } catch (err) { last = err }
    if (Date.now() > deadline) throw new Error(message + (last ? `: ${last.message}` : ''))
    await delay(30)
  }
}

function request({ socketPath, requestPath, method = 'GET', body }) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
  return new Promise((resolve, reject) => {
    const headers = { 'x-panel-session-id': 'test-session' }
    if (payload) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = payload.length
    }
    const req = http.request({ socketPath, path: requestPath, method, headers }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let data = null
        try { data = text ? JSON.parse(text) : null } catch {}
        resolve({ status: res.statusCode, data, text })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function openEvents(socketPath) {
  const events = []
  let buffer = ''
  const req = http.request({ socketPath, path: '/events', headers: { accept: 'text/event-stream' } }, (res) => {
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
        try { events.push({ type, data: JSON.parse(data), raw: block }) } catch {}
      }
    })
  })
  req.on('error', () => {})
  req.end()
  return { events, close: () => req.destroy() }
}

function descendants(pid) {
  const out = []
  const queue = [pid]
  while (queue.length) {
    const current = queue.shift()
    let children = ''
    try { children = fs.readFileSync(`/proc/${current}/task/${current}/children`, 'utf8') } catch {}
    for (const text of children.trim().split(/\s+/).filter(Boolean)) {
      const child = Number(text)
      let cmdline = ''
      try { cmdline = fs.readFileSync(`/proc/${child}/cmdline`, 'utf8').replace(/\0/g, ' ') } catch {}
      out.push({ pid: child, cmdline })
      queue.push(child)
    }
  }
  return out
}

async function sandboxUnitChecks() {
  const guardCheck = execFileSync(path.join(ROOT, 'agent', '.panel-script-guard'), ['--check'], { encoding: 'utf8', timeout: 3000 })
  assert.match(guardCheck, /kernel denied subprocess creation/)
  assert.equal(SANDBOX_LIMITS.cpuSeconds, 10)
  assert.equal(SANDBOX_LIMITS.wallMs, 600000)
  const wallStarted = Date.now()
  let readyAt = 0
  const handle = runScript({
    source: "log('wall fixture running'); await new Promise(() => {})",
    wallMs: 4000,
    onLog: (line) => { if (line === 'wall fixture running' && !readyAt) readyAt = Date.now() },
    call: async () => null
  })
  await assert.rejects(handle.promise, (err) => err.code === 'TIMEOUT')
  assert.ok(readyAt > wallStarted, 'no readiness marker before timeout; startup failure is not a wall-limit pass')
  assert.ok(Date.now() - readyAt >= 500, 'timeout did not leave time for a running fixture')
  assert.ok(Date.now() - wallStarted < 9000, 'sandbox wall limit did not stop promptly')
  console.log('native subprocess policy and running sandbox wall limit verified')
}

async function nativeBoundaries(temp) {
  const fixture = path.join(temp, 'trusted-boundary-fixture')
  execFileSync('cc', ['-static', '-O2', '-Wall', '-Wextra', '-Werror', path.join(ROOT, 'test/script-boundary-fixture.c'), '-o', fixture], { timeout: 15000 })
  const scope = () => `mc-panel-proof-${randomBytes(8).toString('hex')}.scope`
  const run = (unit, properties, args) => exec('/usr/bin/systemd-run', [
    '--user', '--scope', '--quiet', '--collect', `--unit=${unit}`, '--property=RuntimeMaxSec=10s',
    ...properties.map((p) => `--property=${p}`), ...args
  ], { encoding: 'utf8', timeout: 20000 })

  // No access-denial or pressure payload is evaluated by Node's script VM.
  // Keep this fixture in a disposable CI guest, away from any production service.
  assert.ok(fs.existsSync('/etc/passwd'), 'host path is needed for the existence-only boundary check')
  const listener = net.createServer((socket) => socket.destroy())
  await new Promise((resolve, reject) => {
    listener.once('error', (err) => reject(err.code === 'EADDRINUSE' ?
      new Error('Fixture loopback port 42191 is already in use; no boundary probe was run') : err))
    listener.listen(42191, '127.0.0.1', resolve)
  })
  try {
    const probe = net.createConnection({ host: '127.0.0.1', port: 42191 })
    await new Promise((resolve, reject) => { probe.once('connect', resolve); probe.once('error', reject) })
    probe.destroy()
    const unit = scope()
    const limits = SANDBOX_LIMITS
    const libs = [...new Set([...execFileSync('/usr/bin/ldd', [NODE], { encoding: 'utf8', timeout: 5000 })
      .matchAll(/(\/\S+)\s+\(0x/g)].map((m) => m[1]))]
    const result = await run(unit, [`MemoryMax=${limits.scopeMemoryBytes}`, `TasksMax=${limits.scopeTasks}`, `MemorySwapMax=${limits.swapBytes}`], [
      '/usr/bin/env', '-i', '/usr/bin/unshare', '--user', '--map-root-user', '--mount', '--net', '--pid', '--fork', '--ipc', '--uts',
      '--propagation', 'private', '--kill-child', '/usr/bin/bash', '--noprofile', '--norc', path.join(ROOT, 'agent/script-sandbox-entry.sh'),
      NODE, path.join(ROOT, 'agent/script-runner.js'), fixture, unit,
      ...['scopeMemoryBytes', 'scopeTasks', 'cpuSeconds', 'addressSpaceKb', 'noFile', 'heapMb', 'swapBytes'].map((key) => String(limits[key])), ...libs
    ])
    assert.match(result.stdout, /chroot hid the existing host path; runner namespace could not reach the host loopback fixture/)
  } finally { await new Promise((resolve) => listener.close(resolve)) }

  console.log('Resource-pressure counters are a separate disposable-CI test.')
}

function ctl(...args) {
  return execFileSync('/usr/bin/systemctl', ['--user', ...args], { encoding: 'utf8', timeout: 20000 }).trim()
}

function sandboxProcesses(pid) {
  return descendants(pid).filter((proc) => proc.cmdline.includes('/app/runner.js'))
}

function assertScope(agentPid, childPid) {
  const cgroup = (pid) => fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8').trim().split('::')[1]
  const group = cgroup(childPid)
  assert.match(group, /\/mc-panel-script-[a-f0-9]{24}\.scope$/)
  assert.notEqual(group, cgroup(agentPid))
  const readLimit = (name) => fs.readFileSync(path.join('/sys/fs/cgroup', group, name), 'utf8').trim()
  assert.equal(readLimit('memory.max'), String(SANDBOX_LIMITS.scopeMemoryBytes))
  assert.equal(readLimit('pids.max'), String(SANDBOX_LIMITS.scopeTasks))
  assert.equal(readLimit('memory.swap.max'), String(SANDBOX_LIMITS.swapBytes))
  const unit = path.basename(group)
  const property = (name) => ctl('show', unit, '-p', name, '--value')
  const killMode = property('KillMode')
  const killSignal = property('KillSignal')
  const timeoutStop = property('TimeoutStopUSec')
  assert.equal(killMode, 'control-group')
  assert.match(killSignal, /^(9|SIGKILL)$/)
  assert.match(timeoutStop, /^(5s|5000000)$/)
  const status = fs.readFileSync(`/proc/${childPid}/status`, 'utf8')
  assert.match(status, /^NoNewPrivs:\s+1$/m)
  assert.match(status, /^CapEff:\s+0+$/m)
  assert.match(status, /^CapBnd:\s+0+$/m)
  assert.match(status, /^Seccomp:\s+2$/m)
  console.log(JSON.stringify({ evidence: 'effective-scope-limits', pid: childPid, group, memoryMax: readLimit('memory.max'), pidsMax: readLimit('pids.max'), swapMax: readLimit('memory.swap.max'), killMode, killSignal, timeoutStop }))
  for (const ns of ['net', 'mnt', 'pid', 'user']) {
    assert.notEqual(fs.readlinkSync(`/proc/${childPid}/ns/${ns}`), fs.readlinkSync(`/proc/${agentPid}/ns/${ns}`))
  }
  return group
}

async function main() {
  await sandboxUnitChecks()

  const temp = fs.mkdtempSync(path.join(os.homedir(), '.mc-panel-scripts-'))
  const dataDir = path.join(temp, 'data')
  const control = path.join(temp, 'control')
  const socketPath = path.join(dataDir, 'agent.sock')
  const stateFile = path.join(dataDir, 'state.json')
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(control, { recursive: true, mode: 0o700 })
  const now = Date.now()
  const initial = {
    version: 2,
    settings: { staggerMs: 2000 },
    accounts: [{ id: 'account', label: 'Test Account', name: 'TestName', needsLogin: false, lastError: null, createdAt: now }],
    servers: [{
      id: 'server', name: 'Test Server', host: '127.0.0.1', port: 25565,
      version: '1.20.4', protocol: 765, clamped: false, lastPing: now, lastError: null, createdAt: now,
      versionCheck: { acceptedVersions: ['1.20.4'], checkedAt: now, candidates: [], lastRun: null }
    }],
    bots: [{
      id: 'bot', name: 'ScriptBot', accountId: 'account', serverId: 'server', desiredState: 'stopped',
      joinCommand: '', createdAt: now,
      settings: { joinDelayMs: 0, extraCommands: [], antiIdle: false, webhookUrl: '', detailedLogs: false, version: '1.20.4' }
    }]
  }
  initial.accounts.push({ id: 'account-two', label: 'Second fake account', needsLogin: false })
  initial.bots.push({ ...initial.bots[0], id: 'bot-two', accountId: 'account-two' })
  fs.writeFileSync(stateFile, JSON.stringify(initial, null, 2) + '\n', { mode: 0o600 })

  await nativeBoundaries(temp).catch((err) => { fs.rmSync(temp, { recursive: true, force: true }); throw err })

  // Start a uniquely named copy of the actual checked-in panel unit. Only fixture
  // paths, local logs and the deterministic fake Mineflayer preload are changed.
  const runtime = `/run/user/${process.getuid()}`
  const unit = `mc-panel-script-test-${path.basename(temp)}.service`
  const unitDir = path.join(runtime, 'systemd', 'user')
  const unitPath = path.join(unitDir, unit)
  const agentLog = path.join(temp, 'agent.log')
  const unitText = fs.readFileSync(path.join(ROOT, 'deploy', 'panel-agent.service'), 'utf8')
    .replace(/^ExecStart=.*$/m, `ExecStart=${NODE} --require ${PRELOAD} ${path.join(ROOT, 'agent/index.js')}`)
    .replace(/^WorkingDirectory=.*$/m, `WorkingDirectory=${ROOT}`)
    .replace('[Install]', [
      `Environment=PANEL_DATA_DIR=${dataDir}`,
      `Environment=PANEL_SOCKET=${socketPath}`,
      `Environment=PANEL_TEST_CONTROL=${control}`,
      `Environment=PANEL_TEST_STATE=${stateFile}`,
      `StandardOutput=append:${agentLog}`,
      `StandardError=append:${agentLog}`,
      '', '[Install]'
    ].join('\n'))
  assert.ok([ROOT, NODE, temp].every((p) => /^[A-Za-z0-9_./-]+$/.test(p)), 'use a normal test checkout and Node path')
  fs.mkdirSync(unitDir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(unitPath, unitText, { flag: 'wx', mode: 0o600 })
  let agentPid = null
  let events = null
  const api = (requestPath, method, body) => request({ socketPath, requestPath, method, body })

  async function createPublished(name, source) {
    const created = await api('/scripts', 'POST', { name })
    assert.equal(created.status, 201, created.text)
    const id = created.data.script.id
    const saved = await api(`/scripts/${id}/draft`, 'PUT', { baseVersion: 1, source })
    assert.equal(saved.status, 200, saved.text)
    const published = await api(`/scripts/${id}/publish`, 'POST', { draftVersion: saved.data.version, basePublished: 0 })
    assert.equal(published.status, 200, published.text)
    return { id, draftVersion: saved.data.version, revision: published.data.revision }
  }

  async function runToEnd(scriptId, timeout = 10000) {
    const started = await api(`/scripts/${scriptId}/run`, 'POST', { botId: 'bot' })
    assert.equal(started.status, 202, started.text)
    const runId = started.data.runId
    return waitFor(async () => {
      const res = await api(`/runs/${runId}`)
      assert.equal(res.status, 200, res.text)
      return res.data.run.status !== 'running' ? res.data.run : null
    }, 'script run did not finish', timeout)
  }

  function logObject(run, key) {
    assert.equal(run.status, 'succeeded', JSON.stringify(run))
    const line = run.logs.find((item) => item.startsWith('{') && item.includes(`"${key}"`))
    assert.ok(line, `missing log object for ${key}: ${JSON.stringify(run.logs)}`)
    return JSON.parse(line)
  }

  try {
    ctl('daemon-reload')
    ctl('start', unit)
    agentPid = Number(ctl('show', unit, '-p', 'MainPID', '--value'))
    assert.ok(agentPid > 1)
    await waitFor(async () => {
      try { return (await api('/health')).data.pid === agentPid } catch { return false }
    }, 'isolated agent service did not start')
    events = openEvents(socketPath)
    assert.equal((await api('/bots/bot/start', 'POST', {})).status, 202)
    await waitFor(async () => (await api('/state')).data.bots[0].status === 'online', 'fake bot did not come online')

    // Drafts, conflicts, source limits, permissions, revisions and rollback.
    const created = await api('/scripts', 'POST', { name: 'Storage Check' })
    assert.equal(created.status, 201, created.text)
    const scriptId = created.data.script.id
    const scriptDir = path.join(dataDir, 'scripts', scriptId)
    const detail0 = await api(`/scripts/${scriptId}`)
    assert.equal(detail0.data.draft.version, 1)
    assert.equal(detail0.data.published, null)

    const tooBig = await api(`/scripts/${scriptId}/draft`, 'PUT', { baseVersion: 1, source: 'a'.repeat(8193) })
    assert.equal(tooBig.status, 400, tooBig.text)
    const tooLargeJson = await api(`/scripts/${scriptId}/draft`, 'PUT', { baseVersion: 1, source: '"'.repeat(7000) })
    assert.equal(tooLargeJson.status, 400, tooLargeJson.text)
    assert.match(tooLargeJson.data.error, /JSON escaping/)

    const source = `const x = 1\nlog('draft one')`
    const saved = await api(`/scripts/${scriptId}/draft`, 'PUT', { baseVersion: 1, source })
    assert.equal(saved.status, 200, saved.text)
    assert.equal(saved.data.version, 2)
    const staleSave = await api(`/scripts/${scriptId}/draft`, 'PUT', { baseVersion: 1, source: 'log("stale")' })
    assert.equal(staleSave.status, 409, staleSave.text)
    assert.equal(staleSave.data.currentVersion, 2)
    const storedDraft = await api(`/scripts/${scriptId}`)
    assert.equal(storedDraft.data.draft.source, source)

    const stalePublish = await api(`/scripts/${scriptId}/publish`, 'POST', { draftVersion: 1, basePublished: 0 })
    assert.equal(stalePublish.status, 409, stalePublish.text)
    const published = await api(`/scripts/${scriptId}/publish`, 'POST', { draftVersion: 2, basePublished: 0 })
    assert.equal(published.status, 200, published.text)
    assert.equal(published.data.revision, 1)
    const publishedDetail = await api(`/scripts/${scriptId}`)
    assert.equal(publishedDetail.data.published.revision, 1)
    assert.equal(publishedDetail.data.published.source, source)
    assert.equal(publishedDetail.data.revisions.length, 1)
    const publishedContent = await api(`/scripts/${scriptId}/revisions/1`)
    assert.equal(publishedContent.data.revision.source, source)

    const saved2 = await api(`/scripts/${scriptId}/draft`, 'PUT', { baseVersion: 2, source: `log('draft two')` })
    assert.equal(saved2.status, 200, saved2.text)
    const published2 = await api(`/scripts/${scriptId}/publish`, 'POST', { draftVersion: 3, basePublished: 1 })
    assert.equal(published2.status, 200, published2.text)
    assert.equal(published2.data.revision, 2)
    const staleRollback = await api(`/scripts/${scriptId}/rollback`, 'POST', { revision: 1, basePublished: 1 })
    assert.equal(staleRollback.status, 409, staleRollback.text)
    assert.equal(staleRollback.data.currentPublished, 2)
    const rollback = await api(`/scripts/${scriptId}/rollback`, 'POST', { revision: 1, basePublished: 2 })
    assert.equal(rollback.status, 200, rollback.text)
    assert.equal((await api(`/scripts/${scriptId}`)).data.published.revision, 1)

    assert.equal(fs.statSync(scriptDir).mode & 0o777, 0o700)
    for (const rel of ['meta.json', 'draft.json', 'published.json', path.join('revisions', '1.json'), path.join('revisions', '2.json')]) {
      assert.equal(fs.statSync(path.join(scriptDir, rel)).mode & 0o777, 0o600, `${rel} must be 0600`)
    }
    assert.equal(fs.readFileSync(stateFile, 'utf8').includes('draft one'), false, 'script source leaked into state.json')

    // Bounded revision history (keeps newest 20 plus published).
    const bounded = await createPublished('History', `log('base')`)
    let currentDraftVersion = bounded.draftVersion
    let publishedRevision = bounded.revision
    for (let i = 2; i <= 23; i++) {
      const savedNext = await api(`/scripts/${bounded.id}/draft`, 'PUT', { baseVersion: currentDraftVersion, source: `log('rev ${i}')` })
      assert.equal(savedNext.status, 200, savedNext.text)
      currentDraftVersion = savedNext.data.version
      const pub = await api(`/scripts/${bounded.id}/publish`, 'POST', { draftVersion: currentDraftVersion, basePublished: publishedRevision })
      assert.equal(pub.status, 200, pub.text)
      publishedRevision = pub.data.revision
    }
    const history = await api(`/scripts/${bounded.id}`)
    assert.equal(history.data.revisions.length, 20)
    assert.ok(history.data.revisions.every((rev) => rev.revision >= 4 && rev.revision <= 23))
    assert.equal((await api(`/scripts/${bounded.id}/revisions/1`)).status, 404)

    // Narrow API and isolation without untrusted sandbox-escape probes.
    const isolation = await createPublished('Isolation', `
const snap = await bot.snapshot()
log(JSON.stringify({ api: Object.keys(bot).sort(), raw: typeof bot.clickWindow + ':' + typeof bot._client,
  snapshot: { username: snap.username, pos: !!snap.position, inventory: Array.isArray(snap.inventory), window: snap.window === null } }))
`)
    const isolationRun = await runToEnd(isolation.id)
    const iso = logObject(isolationRun, 'api')
    assert.deepEqual(iso.api, ['chat', 'clickSlot', 'closeWindow', 'deleteVar', 'getVar', 'setVar', 'snapshot', 'trigger', 'waitForChat', 'waitForWindow'])
    assert.equal(iso.raw, 'undefined:undefined')
    assert.equal(iso.snapshot.username, 'FakeBot')
    assert.equal(iso.snapshot.pos, true)
    assert.equal(iso.snapshot.inventory, true)
    assert.equal(iso.snapshot.window, true)

    // Simultaneous benign runs must have independently enforced kernel limits.
    assert.equal((await api('/bots/bot-two/start', 'POST', {})).status, 202)
    await waitFor(async () => (await api('/state')).data.bots.every((bot) => bot.status === 'online'), 'second fake bot did not come online')
    const concurrent = await createPublished('Separate scopes', `log('running'); await new Promise(() => {})`)
    const first = await api(`/scripts/${concurrent.id}/run`, 'POST', { botId: 'bot' })
    const second = await api(`/scripts/${concurrent.id}/run`, 'POST', { botId: 'bot-two' })
    assert.equal(first.status, 202, first.text)
    assert.equal(second.status, 202, second.text)
    await waitFor(async () => {
      const a = await api(`/runs/${first.data.runId}`)
      const b = await api(`/runs/${second.data.runId}`)
      return a.data.run.logs.includes('running') && b.data.run.logs.includes('running')
    }, 'simultaneous scoped runners did not start')
    const workers = sandboxProcesses(agentPid)
    assert.equal(workers.length, 2)
    const groups = workers.map((worker) => assertScope(agentPid, worker.pid))
    assert.notEqual(groups[0], groups[1])
    for (const run of [first, second]) await api(`/runs/${run.data.runId}/cancel`, 'POST', {})
    await waitFor(() => sandboxProcesses(agentPid).length === 0, 'cancelled scopes did not drain')
    for (const group of groups) await waitFor(() => !fs.existsSync(path.join('/sys/fs/cgroup', group)), 'cancelled scope was not removed')
    assert.equal((await api('/bots/bot-two/stop', 'POST', {})).status, 200)

    // Window-token binding: stale clicks never reach the bot.
    const windows = await createPublished('Windows', `
await bot.chat('/open')
const w1 = await bot.waitForWindow(2000)
await bot.chat('/swap')
let stale = null
try { await bot.clickSlot(w1.token, 0, { button: 0, mode: 0 }) } catch (e) { stale = e.code || e.message }
const w2 = await bot.waitForWindow(2000)
let clicked = null
try { await bot.clickSlot(w2.token, 1, { button: 1, mode: 2 }); clicked = 'clicked' } catch (e) { clicked = e.code || e.message }
await bot.chat('/close')
let closed = null
try { await bot.clickSlot(w2.token, 0, { button: 0, mode: 0 }) } catch (e) { closed = e.code || e.message }
log(JSON.stringify({ sameId: w1.id === w2.id, differentToken: w1.token !== w2.token, stale, clicked, closed }))
`)
    const winRun = await runToEnd(windows.id)
    const win = logObject(winRun, 'stale')
    assert.equal(win.sameId, true)
    assert.equal(win.differentToken, true)
    assert.equal(win.stale, 'STALE_WINDOW')
    assert.equal(win.clicked, 'clicked')
    assert.equal(win.closed, 'STALE_WINDOW')
    const clicks = fs.readFileSync(path.join(control, 'clicks.log'), 'utf8').trim().split('\n').map(JSON.parse)
    assert.deepEqual(clicks, [{ slot: 1, button: 1, mode: 2 }])

    // Cancelled in-flight click keeps the bot reserved until it settles.
    const heldScript = await createPublished('Held click', `
let ticks = 0
setInterval(() => log('tick ' + (++ticks)), 50)
await bot.chat('/open')
const w = await bot.waitForWindow(2000)
await bot.clickSlot(w.token, 0, { button: 0, mode: 0 })
log('click returned')
`)
    fs.writeFileSync(path.join(control, 'hold-click'), '')
    const heldStart = await api(`/scripts/${heldScript.id}/run`, 'POST', { botId: 'bot' })
    assert.equal(heldStart.status, 202, heldStart.text)
    const heldRunId = heldStart.data.runId
    await waitFor(() => {
      try { return fs.readFileSync(path.join(control, 'clicks.log'), 'utf8').split('\n').filter(Boolean).length >= 2 } catch { return false }
    }, 'held click did not reach the bot')
    await waitFor(async () => (await api(`/runs/${heldRunId}`)).data.run.logs.some((line) => line.startsWith('tick ')), 'held script did not tick')
    assert.ok(descendants(agentPid).some((proc) => proc.cmdline.includes('/app/runner.js')), 'sandbox process not running')
    const canceled = await api(`/runs/${heldRunId}/cancel`, 'POST', {})
    assert.equal(canceled.status, 200, canceled.text)
    assert.equal(canceled.data.run.status, 'canceled')
    assert.equal(canceled.data.run.reserved, true)
    await waitFor(() => descendants(agentPid).every((proc) => !proc.cmdline.includes('/app/runner.js')), 'sandbox survived cancel', 5000)
    const busyRun = await api(`/scripts/${isolation.id}/run`, 'POST', { botId: 'bot' })
    assert.equal(busyRun.status, 409, busyRun.text)
    const busyCommand = await api('/bots/command', 'POST', { botId: 'bot', command: '/afk' })
    assert.equal(busyCommand.status, 409, busyCommand.text)
    assert.equal((await api(`/runs/${heldRunId}`)).data.run.reserved, true)
    fs.rmSync(path.join(control, 'hold-click'))
    await waitFor(async () => (await api(`/runs/${heldRunId}`)).data.run.reserved === false, 'reservation did not clear')
    assert.deepEqual((await api('/bots/command', 'POST', { botId: 'bot', command: '/afk' })).data.sent, ['bot'])

    // Active runs keep their captured revision while publish changes only the next run.
    const snapScript = await createPublished('Revision snapshot', `
log('one')
await new Promise((resolve) => setTimeout(resolve, 700))
log('one-done')
`)
    const snapStart = await api(`/scripts/${snapScript.id}/run`, 'POST', { botId: 'bot' })
    assert.equal(snapStart.status, 202, snapStart.text)
    const snapRunId = snapStart.data.runId
    const secondSave = await api(`/scripts/${snapScript.id}/draft`, 'PUT', { baseVersion: snapScript.draftVersion, source: `log('two')` })
    assert.equal(secondSave.status, 200, secondSave.text)
    const secondPub = await api(`/scripts/${snapScript.id}/publish`, 'POST', { draftVersion: secondSave.data.version, basePublished: 1 })
    assert.equal(secondPub.status, 200, secondPub.text)
    const snapRun = await waitFor(async () => {
      const res = await api(`/runs/${snapRunId}`)
      return res.data.run.status !== 'running' ? res.data.run : null
    }, 'revision snapshot run did not finish')
    assert.equal(snapRun.status, 'succeeded')
    assert.deepEqual(snapRun.logs, ['one', 'one-done'])
    assert.equal(snapRun.revision, 1)
    const nextRun = await runToEnd(snapScript.id)
    assert.equal(nextRun.status, 'succeeded')
    assert.deepEqual(nextRun.logs, ['two'])
    assert.equal(nextRun.revision, 2)
    assert.equal((await api('/state')).data.bots[0].status, 'online')

    const fourRow = await createPublished('Four-row chest', LARGE_WINDOW_SCRIPT)
    const fourRowRun = await runToEnd(fourRow.id)
    assert.equal(fourRowRun.status, 'succeeded', JSON.stringify(fourRowRun))
    assert.deepEqual(fourRowRun.logs, [LARGE_WINDOW_LOG])
    console.log('four-row chest fixture transferred slot 71 and confirmed paper through the real systemd runner')

    // One run per bot, blocked manual commands, and Stop cancels without resuming.
    const longScript = await createPublished('Long', `await new Promise(() => {})`)
    const longStart = await api(`/scripts/${longScript.id}/run`, 'POST', { botId: 'bot' })
    assert.equal(longStart.status, 202, longStart.text)
    const duplicate = await api(`/scripts/${longScript.id}/run`, 'POST', { botId: 'bot' })
    assert.equal(duplicate.status, 409, duplicate.text)
    assert.equal((await api('/bots/command', 'POST', { botId: 'bot', command: '/home' })).status, 409)
    const stopped = await api('/bots/bot/stop', 'POST', {})
    assert.equal(stopped.status, 200, stopped.text)
    await waitFor(async () => (await api(`/runs/${longStart.data.runId}`)).data.run.status === 'canceled', 'stop did not cancel run')
    await waitFor(() => descendants(agentPid).every((proc) => !proc.cmdline.includes('/app/runner.js')), 'sandbox survived bot stop', 5000)
    await delay(200)
    assert.equal((await api(`/runs/${longStart.data.runId}`)).data.run.status, 'canceled')
    assert.equal((await api(`/runs/${longStart.data.runId}`)).data.run.reserved, false)
    assert.equal((await api('/bots/bot/start', 'POST', {})).status, 202)
    await waitFor(async () => (await api('/state')).data.bots[0].status === 'online', 'bot did not come back online')
    await delay(250)
    assert.equal((await api(`/runs/${longStart.data.runId}`)).data.run.status, 'canceled', 'cancelled run resumed after reconnect')
    assert.equal(descendants(agentPid).some((proc) => proc.cmdline.includes('/app/runner.js')), false)

    // The 500 ms attachment drives real bounded scopes on the fake bot. A
    // still-running scope spans a tick, without starting a second run.
    const repeating = await createPublished('Real scope interval', `log('interval-ready'); await new Promise((resolve) => setTimeout(resolve, 1200))`)
    const attachmentPath = `/bots/bot/script-attachments/${repeating.id}`
    assert.equal((await api(attachmentPath, 'PUT', { trigger: 'interval', intervalMs: 500 })).status, 200)
    assert.equal((await api(`${attachmentPath}/start`, 'POST', {})).status, 200)
    const repeatingRuns = async () => (await api('/runs')).data.runs.filter((run) => run.scriptId === repeating.id)
    const firstRepeat = await waitFor(async () => {
      const [run] = await repeatingRuns()
      if (!run) return null
      const detail = (await api(`/runs/${run.id}`)).data.run
      return detail.logs.includes('interval-ready') ? run : null
    }, 'real interval runner never became ready')
    const [repeatWorker] = sandboxProcesses(agentPid)
    assert.ok(repeatWorker)
    assertScope(agentPid, repeatWorker.pid)
    await delay(530)
    assert.equal((await repeatingRuns()).length, 1)
    assert.equal((await api(`/runs/${firstRepeat.id}`)).data.run.status, 'running')
    const secondRepeat = await waitFor(async () => {
      const runs = await repeatingRuns()
      const run = runs.find((entry) => entry.id !== firstRepeat.id && entry.status === 'running')
      if (!run) return null
      const detail = (await api(`/runs/${run.id}`)).data.run
      return detail.status === 'running' && detail.logs.includes('interval-ready') ? run : null
    }, 'second real interval runner never became ready', 5000)
    const [secondWorker] = sandboxProcesses(agentPid)
    assert.ok(secondWorker && secondWorker.pid !== repeatWorker.pid)
    const secondGroup = assertScope(agentPid, secondWorker.pid)
    const stoppedRepeat = await api(`${attachmentPath}/stop`, 'POST', {})
    assert.equal(stoppedRepeat.status, 200)
    assert.equal(stoppedRepeat.data.attachments.find((entry) => entry.scriptId === repeating.id).active, false)
    assert.equal((await api(`/runs/${secondRepeat.id}`)).data.run.status, 'canceled')
    await waitFor(() => {
      if (fs.existsSync(`/proc/${secondWorker.pid}`)) return false
      try {
        return /^populated 0$/m.test(fs.readFileSync(path.join('/sys/fs/cgroup', secondGroup, 'cgroup.events'), 'utf8'))
      } catch (err) {
        if (err.code === 'ENOENT') return true
        throw err
      }
    }, 'stopped interval scope did not drain')
    await delay(550)
    assert.equal((await repeatingRuns()).length, 2)
    console.log('500 ms attachment used real bounded scopes; busy tick skipped and Stop drained the scope')

    // Source stays out of SSE and agent logs; run metadata and logs flow over SSE.
    const marker = 'SOURCE_SHOULD_NOT_LEAK_MARKER_42'
    const sseScript = await createPublished('SSE Check', `// ${marker}\nlog('sse-log-line')`)
    const sseRun = await runToEnd(sseScript.id)
    assert.equal(sseRun.status, 'succeeded')
    await waitFor(() => events.events.some((event) => event.type === 'script-log' && event.data.line === 'sse-log-line'), 'script log SSE missing', 4000)
    await waitFor(() => events.events.some((event) => event.type === 'script-run' && event.data.id === sseRun.id && event.data.status === 'succeeded'), 'script run SSE missing', 4000)
    assert.equal(events.events.some((event) => event.raw.includes(marker)), false, 'source leaked into SSE')
    assert.equal(fs.readFileSync(agentLog, 'utf8').includes(marker), false, 'source leaked into agent logs')
    assert.equal(fs.readFileSync(stateFile, 'utf8').includes(marker), false, 'source leaked into state.json')

    // The scope follows the exact original panel PID, not only a scripted Cancel.
    const lifetime = await createPublished('Service lifetime', `log('lifetime-ready'); await new Promise(() => {})`)
    for (const transition of ['stop', 'restart', 'forced exit']) {
      const run = await api(`/scripts/${lifetime.id}/run`, 'POST', { botId: 'bot' })
      assert.equal(run.status, 202, run.text)
      await waitFor(async () => (await api(`/runs/${run.data.runId}`)).data.run.logs.includes('lifetime-ready'), 'lifetime runner did not start')
      const [worker] = sandboxProcesses(agentPid)
      assert.ok(worker)
      const group = assertScope(agentPid, worker.pid)
      const oldAgent = agentPid
      const transitionStarted = performance.now()
      if (transition === 'forced exit') ctl('kill', '--kill-who=main', '--signal=KILL', unit)
      else ctl(transition, unit)
      await waitFor(() => !fs.existsSync(`/proc/${worker.pid}`) && !fs.existsSync(path.join('/sys/fs/cgroup', group)), `old runner or scope survived ${transition}`)
      const elapsedMs = Math.round(performance.now() - transitionStarted)
      console.log(JSON.stringify({ evidence: 'service-scope-cleanup', transition, oldAgent, oldRunner: worker.pid, scope: group, elapsedMs }))
      assert.ok(elapsedMs < 15000, `${transition} did not promptly remove the old runner and scope (${elapsedMs}ms)`)
      if (transition === 'stop') ctl('start', unit)
      agentPid = await waitFor(() => {
        const pid = Number(ctl('show', unit, '-p', 'MainPID', '--value'))
        return pid > 1 && pid !== oldAgent ? pid : null
      }, 'new fixture service PID missing')
      await waitFor(async () => (await api('/health')).data.pid === agentPid && (await api('/state')).data.bots[0].status === 'online', 'new fixture service or bot not ready')
      await delay(100)
    }

    console.log('scripts integration tests passed; actual systemd unit, effective scope limits, cancellation, revisions and privacy checked')
  } finally {
    if (events) events.close()
    try {
      ctl('stop', unit)
    } finally {
      fs.rmSync(unitPath, { force: true })
      ctl('daemon-reload')
    }
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err)
  process.exit(1)
})
