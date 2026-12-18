'use strict'

const assert = require('node:assert')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { SANDBOX_LIMITS, runScript } = require('../agent/script-sandbox')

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
  assert.equal(SANDBOX_LIMITS.cpuSeconds, 10)
  assert.equal(SANDBOX_LIMITS.wallMs, 30000)
  const wallStarted = Date.now()
  const handle = runScript({
    source: 'await new Promise(() => {})',
    wallMs: 500,
    call: async () => null
  })
  await assert.rejects(handle.promise, (err) => err.code === 'TIMEOUT')
  assert.ok(Date.now() - wallStarted < 3000, 'sandbox wall limit did not stop promptly')

  const mem = runScript({
    source: `
      const p = this.constructor.constructor('return process')()
      const Buffer = p.getBuiltinModule('buffer').Buffer
      const held = []
      for (let i = 0; i < 400; i++) held.push(Buffer.alloc(1024 * 1024, 1))
    `,
    call: async () => null
  })
  await assert.rejects(mem.promise, (err) => err.code === 'MEMORY_LIMIT')
  console.log('script sandbox unit checks passed; wall timeout and memory limit stop the child')
}

async function main() {
  await sandboxUnitChecks()

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-panel-scripts-'))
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
  fs.writeFileSync(stateFile, JSON.stringify(initial, null, 2) + '\n', { mode: 0o600 })

  const agent = spawn(NODE, ['-r', PRELOAD, path.join(ROOT, 'agent/index.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PANEL_DATA_DIR: dataDir,
      PANEL_SOCKET: socketPath,
      PANEL_TEST_CONTROL: control,
      PANEL_TEST_STATE: stateFile
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let agentOutput = ''
  agent.stdout.on('data', (chunk) => { agentOutput += chunk })
  agent.stderr.on('data', (chunk) => { agentOutput += chunk })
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
    await waitFor(async () => {
      try { return (await api('/health')).status === 200 } catch { return false }
    }, 'agent did not start')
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

    // Narrow API and isolation inside the real service.
    const isolation = await createPublished('Isolation', `
const p = this.constructor.constructor('return process')()
const get = (name) => p.getBuiltinModule(name)
const out = { api: Object.keys(bot).sort() }
out.raw = typeof bot.clickWindow + ':' + typeof bot._client
try { get('fs').readFileSync('/etc/passwd'); out.fs = 'ALLOWED' } catch (e) { out.fs = e.code || e.message }
try { get('child_process').execSync('id'); out.child = 'ALLOWED' } catch (e) { out.child = e.code || e.message }
try { new (get('worker_threads').Worker)('', { eval: true }); out.worker = 'ALLOWED' } catch (e) { out.worker = e.code || e.message }
out.env = Object.keys(p.env).sort()
out.envHasPanel = Object.keys(p.env).some((key) => key.startsWith('PANEL_'))
out.net = await new Promise((resolve) => {
  const s = get('net').connect({ host: '127.0.0.1', port: 3005 })
  s.setTimeout(1000)
  s.on('connect', () => { s.destroy(); resolve('CONNECTED') })
  s.on('error', (e) => resolve(e.code || e.message))
  s.on('timeout', () => { s.destroy(); resolve('TIMEOUT') })
})
const snap = await bot.snapshot()
out.snapshot = { username: snap.username, pos: !!snap.position, inventory: Array.isArray(snap.inventory), window: snap.window === null }
log(JSON.stringify(out))
`)
    const isolationRun = await runToEnd(isolation.id)
    const iso = logObject(isolationRun, 'api')
    assert.deepEqual(iso.api, ['chat', 'clickSlot', 'snapshot', 'waitForChat', 'waitForWindow'])
    assert.equal(iso.raw, 'undefined:undefined')
    assert.equal(iso.fs, 'ERR_ACCESS_DENIED')
    assert.equal(iso.child, 'ERR_ACCESS_DENIED')
    assert.equal(iso.worker, 'ERR_ACCESS_DENIED')
    assert.notEqual(iso.net, 'CONNECTED')
    assert.notEqual(iso.net, 'TIMEOUT')
    assert.equal(iso.envHasPanel, false)
    assert.equal(iso.snapshot.username, 'FakeBot')
    assert.equal(iso.snapshot.pos, true)
    assert.equal(iso.snapshot.inventory, true)
    assert.equal(iso.snapshot.window, true)

    const memory = await createPublished('Memory', `
const p = this.constructor.constructor('return process')()
const Buffer = p.getBuiltinModule('buffer').Buffer
const held = []
for (let i = 0; i < 400; i++) held.push(Buffer.alloc(1024 * 1024, 1))
`)
    const memRun = await runToEnd(memory.id, 8000)
    assert.equal(memRun.status, 'failed')
    assert.equal(memRun.error.code, 'MEMORY_LIMIT')
    assert.equal((await api('/state')).data.bots[0].status, 'online')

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
    assert.ok(descendants(agent.pid).some((proc) => proc.cmdline.includes('/app/runner.js')), 'sandbox process not running')
    const canceled = await api(`/runs/${heldRunId}/cancel`, 'POST', {})
    assert.equal(canceled.status, 200, canceled.text)
    assert.equal(canceled.data.run.status, 'canceled')
    assert.equal(canceled.data.run.reserved, true)
    await waitFor(() => descendants(agent.pid).every((proc) => !proc.cmdline.includes('/app/runner.js')), 'sandbox survived cancel', 5000)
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
    await waitFor(() => descendants(agent.pid).every((proc) => !proc.cmdline.includes('/app/runner.js')), 'sandbox survived bot stop', 5000)
    await delay(200)
    assert.equal((await api(`/runs/${longStart.data.runId}`)).data.run.status, 'canceled')
    assert.equal((await api(`/runs/${longStart.data.runId}`)).data.run.reserved, false)
    assert.equal((await api('/bots/bot/start', 'POST', {})).status, 202)
    await waitFor(async () => (await api('/state')).data.bots[0].status === 'online', 'bot did not come back online')
    await delay(250)
    assert.equal((await api(`/runs/${longStart.data.runId}`)).data.run.status, 'canceled', 'cancelled run resumed after reconnect')
    assert.equal(descendants(agent.pid).some((proc) => proc.cmdline.includes('/app/runner.js')), false)

    // Source stays out of SSE and agent logs; run metadata and logs flow over SSE.
    const marker = 'SOURCE_SHOULD_NOT_LEAK_MARKER_42'
    const sseScript = await createPublished('SSE Check', `// ${marker}\nlog('sse-log-line')`)
    const sseRun = await runToEnd(sseScript.id)
    assert.equal(sseRun.status, 'succeeded')
    await waitFor(() => events.events.some((event) => event.type === 'script-log' && event.data.line === 'sse-log-line'), 'script log SSE missing', 4000)
    await waitFor(() => events.events.some((event) => event.type === 'script-run' && event.data.id === sseRun.id && event.data.status === 'succeeded'), 'script run SSE missing', 4000)
    assert.equal(events.events.some((event) => event.raw.includes(marker)), false, 'source leaked into SSE')
    assert.equal(agentOutput.includes(marker), false, 'source leaked into agent logs')
    assert.equal(fs.readFileSync(stateFile, 'utf8').includes(marker), false, 'source leaked into state.json')

    console.log('scripts integration tests passed; isolation, limits, window tokens, cancel reservation, revisions and privacy verified')
  } finally {
    if (events) events.close()
    if (agent.exitCode === null) {
      agent.kill('SIGTERM')
      await Promise.race([
        new Promise((resolve) => agent.once('exit', resolve)),
        delay(3000).then(() => agent.kill('SIGKILL'))
      ])
    }
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err)
  process.exit(1)
})
