'use strict'

const assert = require('node:assert')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { chromium } = require('playwright')
const { startFakeStatusServer } = require('./fake-status-server')
const { LARGE_WINDOW_SCRIPT, LARGE_WINDOW_LOG } = require('./large-window-fixture')

const ROOT = path.join(__dirname, '..')
const NODE = process.execPath
const PASSWORD = 'browser-test-password-123'
const PRELOAD = path.join(__dirname, 'panel-preload.js')
const FIXTURE_RUNNER = process.env.PANEL_BROWSER_FIXTURE_RUNNER === '1'
const SCREENSHOTS = process.env.PANEL_BROWSER_SCREENSHOTS

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(check, message, timeout = 15000) {
  const deadline = Date.now() + timeout
  let last
  for (;;) {
    try {
      const value = await check()
      if (value) return value
    } catch (err) { last = err }
    if (Date.now() > deadline) throw new Error(message + (last ? `: ${last.message}` : ''))
    await delay(40)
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

function socketRequest(socketPath, requestPath, method = 'GET', body) {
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

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-panel-scripts-browser-'))
  const dataDir = path.join(temp, 'data')
  const control = path.join(temp, 'control')
  const socketPath = path.join(dataDir, 'agent.sock')
  const stateFile = path.join(dataDir, 'state.json')
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(control, { recursive: true, mode: 0o700 })
  writeCredentials(dataDir)
  const fakeServer = await startFakeStatusServer({ protocol: 765, version: '1.20.4' })
  const port = await freePort()
  const now = Date.now()
  fs.writeFileSync(stateFile, JSON.stringify({
    version: 2,
    settings: { staggerMs: 2000 },
    accounts: [{ id: 'account', label: 'Browser Account', name: 'BrowserName', needsLogin: false, lastError: null, createdAt: now }],
    servers: [{
      id: 'server', name: 'Browser Server', host: '127.0.0.1', port: fakeServer.port,
      version: '1.20.4', protocol: 765, clamped: false, lastPing: now, lastError: null, createdAt: now,
      versionCheck: { acceptedVersions: ['1.20.4'], checkedAt: now, candidates: [], lastRun: null }
    }],
    bots: [{
      id: 'bot', name: 'BrowserBot', accountId: 'account', serverId: 'server', desiredState: 'stopped',
      joinCommand: '', createdAt: now,
      settings: { joinDelayMs: 0, extraCommands: [], antiIdle: false, webhookUrl: '', detailedLogs: false, version: '1.20.4' }
    }]
  }, null, 2) + '\n', { mode: 0o600 })

  const spawnPanel = (script, env) => {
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
  const stop = async (panel) => {
    if (panel.child.exitCode !== null) return
    panel.child.kill('SIGTERM')
    await Promise.race([
      new Promise((resolve) => panel.child.once('exit', resolve)),
      delay(3000).then(() => { panel.child.kill('SIGKILL') })
    ])
  }

  const spawnAgent = () => spawnPanel([
    '-r', PRELOAD,
    ...(FIXTURE_RUNNER ? ['-r', path.join(__dirname, 'script-browser-runner-preload.js')] : []),
    path.join(ROOT, 'agent/index.js')
  ], { PANEL_DATA_DIR: dataDir, PANEL_SOCKET: socketPath, PANEL_TEST_CONTROL: control, PANEL_TEST_STATE: stateFile })
  let agent = spawnAgent()
  const web = spawnPanel([path.join(ROOT, 'web/index.js')], {
    PANEL_DATA_DIR: dataDir,
    PANEL_SOCKET: socketPath,
    PANEL_PORT: String(port)
  })
  let browser = null
  try {
    await waitFor(async () => {
      try { return (await socketRequest(socketPath, '/health')).status === 200 } catch { return false }
    }, 'agent did not start')
    await waitFor(async () => {
      try { return (await fetch(`http://127.0.0.1:${port}/api/session`)).status === 200 } catch { return false }
    }, 'web did not start')
    assert.equal((await socketRequest(socketPath, '/bots/bot/start', 'POST', {})).status, 202)
    await waitFor(async () => (await socketRequest(socketPath, '/state')).data.bots[0].status === 'online', 'fake bot did not come online')

    browser = await chromium.launch({ headless: true })
    const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } })
    await context.addInitScript(() => {
      const BrowserEventSource = window.EventSource
      window.EventSource = class extends BrowserEventSource {
        constructor(...args) {
          super(...args)
          window.fixtureEventStream = this
        }
      }
    })
    const page = await context.newPage()
    const browserErrors = []
    page.on('pageerror', (err) => browserErrors.push(err.message))
    let signingOut = false
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return
      const { url } = msg.location()
      // Revocation closes the stream before the browser processes the sign-out reply.
      if (signingOut && url.endsWith('/api/events') && msg.text().includes('ERR_INCOMPLETE_CHUNKED_ENCODING')) return
      browserErrors.push(`${url}: ${msg.text()}`)
    })

    await page.goto(`http://127.0.0.1:${port}/`)
    await page.locator('#login-view').waitFor({ state: 'visible' })
    await page.locator('#password').fill(PASSWORD)
    await page.locator('#login-form button[type="submit"]').click()
    await page.locator('#app-view').waitFor({ state: 'visible' })

    const openConsole = async (panel) => {
      await panel.getByRole('button', { name: 'Open BrowserBot', exact: true }).click()
      await panel.locator('[data-bot-tab="console"]').click()
    }
    const emitConsoleFixture = () => socketRequest(socketPath, '/bots/command', 'POST', { botId: 'bot', command: '/emit-chat' })
    await openConsole(page)
    const consoleOutput = page.locator('#bot-console-output')
    await consoleOutput.getByText('No entries yet.').waitFor()
    await page.waitForFunction(() => window.fixtureEventStream?.readyState === EventSource.OPEN)
    const sessionsFile = path.join(dataDir, 'sessions.json')
    const sessionBeforeReconnect = fs.readFileSync(sessionsFile, 'utf8')
    const probe = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/session')
    const reopenedStream = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/events' && res.status() === 200)
    await page.evaluate(() => {
      const stream = window.fixtureEventStream
      stream.close()
      stream.dispatchEvent(new Event('error'))
    })
    const probeResponse = await probe
    assert.equal(new URL(probeResponse.url()).searchParams.get('passive'), '1', 'automatic EventSource reconnect used an active session probe')
    assert.deepEqual(await probeResponse.json(), { authenticated: true })
    await reopenedStream
    assert.equal(fs.readFileSync(sessionsFile, 'utf8'), sessionBeforeReconnect, 'EventSource reconnection advanced session activity')
    assert.deepEqual((await emitConsoleFixture()).data.sent, ['bot'])
    await consoleOutput.getByText('<Tester> hello from fake').waitFor()
    const chatRows = consoleOutput.locator('.chat-line')
    assert.deepEqual(await chatRows.locator('.chat-kind').allTextContents(), ['Player', 'Server', 'Unknown', 'Server'])
    assert.deepEqual(await chatRows.locator('.chat-body').allTextContents(), [
      '<Tester> hello from fake', '  Fixture notice  <b>not markup</b>\nsecond line', '[Trade] unknown sender', ''
    ])
    assert.equal(await consoleOutput.locator('b').count(), 0, 'incoming chat became HTML')
    assert.doesNotMatch(await consoleOutput.textContent(), /Fixture HUD/)
    const repeatChat = (command) => socketRequest(socketPath, '/bots/command', 'POST', { botId: 'bot', command })
    await repeatChat('/emit-chat-repeat')
    await consoleOutput.getByText('Repeat sample', { exact: true }).waitFor()
    assert.equal(await chatRows.count(), 5)
    await repeatChat('/emit-chat-repeat')
    await consoleOutput.getByText('Repeat sample x2', { exact: true }).waitFor()
    assert.equal(await chatRows.count(), 5, 'count-only SSE updates must replace the visible row, not add one')
    await repeatChat('/emit-chat-repeat-burst')
    await consoleOutput.getByText('Repeat sample x100', { exact: true }).waitFor()
    const stored = await socketRequest(socketPath, '/bots/bot/logs?view=chat')
    assert.equal(stored.data.lines.length, 5)
    const { text, count } = stored.data.lines.at(-1)
    assert.deepEqual({ text, count }, { text: 'Repeat sample', count: 100 })

    await page.getByRole('button', { name: 'Debug', exact: true }).click()
    await consoleOutput.getByText(/sent \(manual\): command/).waitFor()
    assert.doesNotMatch(await consoleOutput.textContent(), /\/emit-chat|not markup|Fixture HUD/)
    const commandInput = page.locator('#detail-command-text')
    const commandRequests = []
    page.on('request', (req) => {
      if (new URL(req.url()).pathname === '/api/bots/command') commandRequests.push(req.postDataJSON())
    })
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    const paste = async (text) => {
      await page.evaluate((value) => navigator.clipboard.writeText(value), text)
      await commandInput.press('Control+V')
    }
    await commandInput.fill('/home')
    await commandInput.press('Enter')
    assert.equal(await commandInput.inputValue(), '/home', 'Enter must neither send nor insert a newline')
    await commandInput.press('Control+A')
    await paste('/home sell\r\n/afk')
    await page.locator('#detail-command-error').getByText('Enter one command on one line. Your draft is unchanged.').waitFor()
    assert.equal(await commandInput.inputValue(), '/home', 'a blocked paste must not replace the selection or concatenate commands')
    assert.equal(commandRequests.length, 0, 'typing Enter or blocking a paste sent a command')
    await paste('/afk')
    await page.locator('#detail-command-error').waitFor({ state: 'hidden' })
    assert.equal(await commandInput.inputValue(), '/afk')
    const send = page.locator('#detail-command-send')
    await send.press('Enter')
    await page.locator('#detail-command-status').getByText('Sent by BrowserBot.').waitFor()
    assert.deepEqual(commandRequests.map((body) => body.command), ['/afk'], 'activating Send must send one command')
    assert.equal(await commandInput.inputValue(), '')
    const limitCommand = '/' + 'x'.repeat(255)
    await paste(limitCommand + 'overflow')
    assert.equal(await commandInput.inputValue(), limitCommand)
    await send.click()
    await page.locator('#detail-command-status').getByText('Sent by BrowserBot.').waitFor()
    assert.deepEqual(commandRequests.map((body) => body.command), ['/afk', limitCommand])
    await page.locator('#detail-command-text').fill('/home')
    await page.locator('#favorite-toggle').click()
    await page.locator('#detail-command-status').getByText('Favorite saved.').waitFor()
    await page.locator('#detail-command-text').fill('')
    await page.locator('#detail-command-favorites').selectOption('/home')
    assert.equal(await page.locator('#detail-command-text').inputValue(), '/home')
    await page.locator('#favorite-toggle').click()
    await page.locator('#detail-command-status').getByText('Favorite removed.').waitFor()
    await page.locator('[data-bot-tab="settings"]').click()
    assert.equal(await page.locator('#detailed-logs').count(), 0)
    assert.equal(await page.locator('#favorite-toggle').count(), 1, 'rebase lost favorite commands')
    assert.equal(await page.locator('#change-password').count(), 1, 'rebase lost password settings')

    const libraryTab = () => page.locator('[data-panel="scripts"]').click()
    const botScripts = async () => {
      await page.getByRole('button', { name: 'Open BrowserBot', exact: true }).click()
      await page.locator('[data-bot-tab="scripts"]').click()
      await page.locator('#bot-script-library').waitFor({ state: 'visible' })
    }
    const attachment = page.locator('[data-script-attachment]')
    const runNow = async () => {
      await botScripts()
      await attachment.getByRole('button', { name: 'Run now' }).click()
    }
    await libraryTab()
    await page.locator('#script-create-form input[name="name"]').fill('Browser Script')
    await page.locator('#script-create-form button[type="submit"]').click()
    await page.locator('#script-editor-view').waitFor({ state: 'visible' })
    await page.locator('#script-editor-name').waitFor({ state: 'visible' })
    assert.equal(await page.locator('#script-editor-name').textContent(), 'Browser Script')

    const scripts = (await socketRequest(socketPath, '/scripts')).data.scripts
    assert.equal(scripts.length, 1)
    const scriptId = scripts[0].id

    // Edit, save draft, publish revision 1, and run it.
    const firstSource = `const event = await bot.trigger()
if (event) {
  if (!Object.isFrozen(event) || event.text !== 'open the fixture shop') throw new Error('invalid automatic trigger context')
  log('automatic ' + event.type + ' run from ' + event.sender)
} else {
  const old = await bot.getVar('balance')
  if (old === undefined) await bot.setVar('balance', 41)
  log('browser run one, previous balance ' + old)
}`
    await page.locator('#script-source').fill(firstSource)
    await page.locator('#script-save').click()
    await waitFor(async () => (await page.locator('#script-editor-status').textContent()).includes('Draft saved as v2'), 'draft save confirmation missing')
    assert.equal((await socketRequest(socketPath, `/scripts/${scriptId}`)).data.draft.source, firstSource)
    assert.equal(await page.locator('#script-save').isDisabled(), true)
    await page.locator('#script-publish').click()
    await waitFor(async () => (await page.locator('#script-editor-status').textContent()).includes('Published revision r1'), 'publish confirmation missing')
    await waitFor(async () => (await page.locator('#script-revisions').textContent()).includes('Revision r1 (published)'), 'published revision not listed')
    assert.equal(await page.locator('#panel-scripts').getByRole('button', { name: /run now|run published/i }).count(), 0)
    await botScripts()
    await page.locator('#bot-script-library').selectOption(scriptId)
    await page.getByRole('button', { name: 'Attach script' }).click()
    await attachment.waitFor()
    await page.getByText('Runs are capped at 10 minutes.', { exact: false }).waitFor()
    await runNow()
    await waitFor(async () => (await page.locator('#script-run-status').textContent()).includes('succeeded'), 'first run did not succeed', 15000)
    await waitFor(async () => (await page.locator('#script-log-output').textContent()).includes('browser run one, previous balance undefined'), 'first run log missing')
    const firstRun = (await socketRequest(socketPath, '/runs')).data.runs.find((run) => run.scriptId === scriptId)
    assert.equal(firstRun.revision, 1)
    assert.equal(firstRun.status, 'succeeded')

    const dialog = page.getByRole('dialog')
    const startRule = async (type) => {
      await attachment.getByRole('button', { name: 'Add automatic trigger' }).click()
      await dialog.locator('[name=type]').selectOption(type)
    }
    const saveRule = async () => {
      await dialog.getByRole('button', { name: 'Save trigger' }).click()
      await dialog.waitFor({ state: 'hidden' })
    }
    await startRule('global')
    await dialog.getByLabel('Text contains').fill('fixture shop')
    await saveRule()
    await attachment.locator('[data-trigger-type=global]').waitFor()
    await startRule('whisper')
    await dialog.getByLabel('From player').fill('Tester')
    await saveRule()
    await attachment.locator('[data-trigger-type=whisper]').waitFor()
    await startRule('time')
    await dialog.getByLabel('Repeat').selectOption('daily')
    await dialog.getByLabel('Date', { exact: true }).fill('2099-04-11')
    await dialog.getByLabel('Time', { exact: true }).fill('18:00')
    await dialog.getByLabel('Time zone', { exact: true }).fill('Europe/Berlin')
    await saveRule()
    await attachment.locator('[data-trigger-type=time]').getByText(/Next:/).waitFor()
    await openConsole(page)
    await page.getByRole('button', { name: 'Chat', exact: true }).click()
    assert.equal((await socketRequest(socketPath, '/bots/command', 'POST', { botId: 'bot', command: '/emit-trigger-chat' })).status, 200)
    await waitFor(async () => (await consoleOutput.textContent()).includes('open the fixture shop x2'), 'classified repeat missing from Console')
    await botScripts()
    await attachment.locator('[data-trigger-type=global]').getByText(/Last: Succeeded/).waitFor()
    assert.equal(await attachment.locator('[data-trigger-type=whisper]').getByText(/Last:/).count(), 0)
    const triggered = (await socketRequest(socketPath, '/runs')).data.runs.filter((r) => r.scriptId === scriptId && r.id !== firstRun.id)
    assert.equal(triggered.length, 1, 'identical network messages stack visually and have no duplicate trigger run in cooldown')
    const triggerRun = (await socketRequest(socketPath, `/runs/${triggered[0].id}`)).data
    assert.ok(JSON.stringify(triggerRun).includes('automatic global run from Tester'))
    await attachment.getByRole('button', { name: 'Edit Whisper trigger' }).click()
    await dialog.getByLabel('Enabled').uncheck()
    await saveRule()
    await attachment.locator('[data-trigger-type=whisper]').getByText(/Paused/).waitFor()
    await attachment.getByRole('button', { name: 'Edit Whisper trigger' }).click()
    await dialog.getByLabel('Enabled').check()
    await saveRule()
    await waitFor(async () => (await attachment.locator('[data-trigger-type=whisper]').getByText(/Paused/).count()) === 0, 'rule did not resume')
    await startRule('global')
    await dialog.getByLabel('Text contains').fill('never match this fixture')
    await saveRule()
    await attachment.getByText(/never match this fixture/).waitFor()
    const disposable = attachment.locator('[data-trigger-type=global]').filter({ hasText: 'never match this fixture' })
    await disposable.getByRole('button', { name: 'Edit Global chat trigger' }).click()
    page.once('dialog', (confirmation) => confirmation.accept())
    await dialog.getByRole('button', { name: 'Delete' }).click()
    await disposable.waitFor({ state: 'detached' })


    // Edit and publish revision 2 with a long-running script, then cancel it from the UI.
    await libraryTab()
    const longSource = `
if (await bot.getVar('balance') !== 41) throw new Error('revision did not see the saved balance')
await bot.setVar('balance', 73)
await bot.setVar('temporary', null)
if (await bot.getVar('temporary') !== null || !(await bot.deleteVar('temporary')) ||
    await bot.getVar('temporary') !== undefined) throw new Error('null or delete did not round trip')
log('browser waiting')
await new Promise(() => {})`
    await page.locator('#script-source').fill(longSource)
    await page.locator('#script-save').click()
    await waitFor(async () => (await page.locator('#script-editor-status').textContent()).includes('Draft saved as v3'), 'second draft save missing')
    await page.locator('#script-publish').click()
    await waitFor(async () => (await page.locator('#script-editor-status').textContent()).includes('Published revision r2'), 'second publish missing')
    await waitFor(async () => (await page.locator('#script-revisions').textContent()).includes('Revision r2 (published)'), 'revision 2 not listed')

    await runNow()
    await waitFor(async () => (await page.locator('#script-log-output').textContent()).includes('browser waiting'), 'long run log missing')
    await waitFor(async () => {
      const text = await page.locator('#script-run-status').textContent()
      return text.includes('running') && !(await page.locator('#script-cancel').isDisabled())
    }, 'running state with cancel control missing')
    const running = (await socketRequest(socketPath, '/runs')).data.runs
      .filter((run) => run.scriptId === scriptId)
      .sort((a, b) => b.startedAt - a.startedAt)[0]
    assert.equal(running.revision, 2)
    assert.equal(running.status, 'running')

    await page.locator('#script-cancel').click()
    await waitFor(async () => {
      const text = await page.locator('#script-run-status').textContent()
      return text.includes('canceled') && text.includes('CANCELLED')
    }, 'cancel status missing', 10000)
    assert.equal(await page.locator('#script-cancel').isDisabled(), true)
    const canceled = (await socketRequest(socketPath, `/runs/${running.id}`)).data.run
    assert.equal(canceled.status, 'canceled')
    assert.equal(canceled.revision, 2)
    assert.deepEqual(canceled.logs, ['browser waiting'])

    // Roll back to revision 1 and prove the next run uses it.
    await libraryTab()
    const r1Row = page.locator('#script-revisions .script-revision-item').filter({ hasText: 'Revision r1' })
    await r1Row.locator('button', { hasText: 'Rollback' }).click()
    await waitFor(async () => (await page.locator('#script-editor-status').textContent()).includes('rolled back'), 'rollback confirmation missing')
    await waitFor(async () => {
      const text = await page.locator('#script-revisions').textContent()
      return text.includes('Revision r1 (published)') && !text.includes('Revision r2 (published)')
    }, 'rollback did not update published marker')
    const detail = (await socketRequest(socketPath, `/scripts/${scriptId}`)).data
    assert.equal(detail.published.revision, 1)
    assert.equal(detail.published.source, firstSource)

    await runNow()
    await waitFor(async () => {
      const status = await page.locator('#script-run-status').textContent()
      const log = await page.locator('#script-log-output').textContent()
      return status.includes('succeeded') && status.includes('revision r1') && log.includes('browser run one')
    }, 'rolled back run did not use revision 1', 15000)
    const finalMeta = (await socketRequest(socketPath, '/runs')).data.runs.find((run) => run.id !== firstRun.id && run.id !== running.id)
    const finalRun = (await socketRequest(socketPath, `/runs/${finalMeta.id}`)).data.run
    assert.equal(finalRun.revision, 1)
    assert.equal(finalRun.status, 'succeeded')
    assert.deepEqual(finalRun.logs, ['browser run one, previous balance 73'])

    // A delayed successful save must not mark newer editor text saved or publishable.
    await libraryTab()
    let releaseSave
    let signalSave
    const saveStarted = new Promise((resolve) => { signalSave = resolve })
    const holdSave = new Promise((resolve) => { releaseSave = resolve })
    await page.route(`**/api/scripts/${scriptId}/draft`, async (route) => {
      signalSave()
      await holdSave
      await route.continue()
    }, { times: 1 })
    await page.locator('#script-source').fill('log("capture at save")')
    await page.locator('#script-save').click()
    await saveStarted
    await page.locator('#script-source').fill('log("newer unsaved text")')
    releaseSave()
    await waitFor(async () => (await page.locator('#script-editor-status').textContent()).includes('Newer edits are not saved'), 'newer edits were not marked unsaved')
    assert.equal(await page.locator('#script-publish').isDisabled(), true)
    assert.equal(await page.locator('#script-source').inputValue(), 'log("newer unsaved text")')
    assert.equal((await socketRequest(socketPath, `/scripts/${scriptId}`)).data.draft.source, 'log("capture at save")')

    // Set a 500 ms trigger through the UI; verify repeated bounded runs and stop.
    await botScripts()
    const restartOnConnect = attachment.getByRole('checkbox', { name: 'Restart repeat when the bot connects' })
    assert.equal(await restartOnConnect.isVisible(), false, 'manual trigger exposed the interval checkbox')
    await attachment.getByRole('combobox', { name: /trigger for/i }).selectOption('interval')
    await restartOnConnect.waitFor()
    assert.equal(await restartOnConnect.isChecked(), false, 'new interval must default to off')
    await attachment.getByRole('spinbutton', { name: /interval in milliseconds/i }).fill('500')
    await attachment.getByRole('button', { name: 'Save trigger' }).click()
    await waitFor(async () => /Every 500 ms/.test(await attachment.textContent()), '500 ms interval was not saved')
    const beforeRepeat = (await socketRequest(socketPath, '/runs')).data.runs.length
    await attachment.getByRole('button', { name: 'Start repeat' }).click()
    await waitFor(async () => /Repeating/.test(await attachment.textContent()), 'repeat did not start')
    await waitFor(async () => (await socketRequest(socketPath, '/runs')).data.runs.length >= beforeRepeat + 2, 'repeat did not trigger twice')
    await attachment.getByRole('button', { name: 'Stop repeat' }).click()
    await waitFor(async () => /Stopped/.test(await attachment.textContent()), 'repeat did not stop')
    const afterStop = (await socketRequest(socketPath, '/runs')).data.runs.length
    await delay(1100)
    assert.equal((await socketRequest(socketPath, '/runs')).data.runs.length, afterStop, 'repeat continued after Stop')

    // A library request delayed while an attachment SSE event arrives must
    // still update the picker. The event updates the row before releasing it.
    const extraScript = await socketRequest(socketPath, '/scripts', 'POST', { name: 'Created in another tab' })
    assert.equal(extraScript.status, 201)
    const attachmentPath = `/bots/bot/script-attachments/${scriptId}`
    let releaseCatalog
    let signalCatalog
    const catalogStarted = new Promise((resolve) => { signalCatalog = resolve })
    const heldCatalog = new Promise((resolve) => { releaseCatalog = resolve })
    await page.route('**/api/scripts', async (route) => {
      signalCatalog()
      await heldCatalog
      await route.continue()
    }, { times: 1 })
    await page.locator('[data-bot-tab="overview"]').click()
    await page.locator('[data-bot-tab="scripts"]').click()
    await catalogStarted
    try {
      assert.equal((await socketRequest(socketPath, attachmentPath, 'PUT', { trigger: 'interval', intervalMs: 650 })).status, 200)
      await waitFor(async () => /Every 650 ms/.test(await attachment.textContent()), 'attachment SSE was not applied during the held library request')
      assert.equal(await page.locator('#bot-script-library option').filter({ hasText: 'Created in another tab' }).count(), 0)
    } finally {
      releaseCatalog()
    }
    await waitFor(async () => (await page.locator('#bot-script-library option').filter({ hasText: 'Created in another tab' }).count()) === 1,
      'same-bot attachment SSE discarded the slow library response')
    assert.equal((await socketRequest(socketPath, attachmentPath, 'PUT', { trigger: 'interval', intervalMs: 500 })).status, 200)
    await waitFor(async () => /Every 500 ms/.test(await attachment.textContent()), 'SSE did not restore the 500 ms setting')

    // Reorder without altering the trigger controls, including keyboard access.
    const extraId = extraScript.data.script.id
    const scriptsCard = page.locator('#bot-tab-scripts > .card').first()
    await page.locator('#bot-script-library').selectOption(extraId)
    await page.getByRole('button', { name: 'Attach script', exact: true }).click()
    const grips = scriptsCard.getByRole('button', { name: /^Reorder / })
    const extraRow = page.locator(`[data-script-attachment="${extraId}"]`)
    await extraRow.waitFor()
    const grip = extraRow.getByRole('button', { name: /^Reorder / })
    assert.equal(await scriptsCard.locator('.script-command-priority .script-rank').textContent(), '#0')
    assert.equal(await scriptsCard.locator('.script-command-priority button').count(), 0)
    assert.equal(await grips.count(), 2)
    await grip.press('ArrowUp')
    await waitFor(async () => (await extraRow.locator('.script-rank').textContent()) === '#1', 'keyboard priority was not saved')
    const grabbedGrip = await grip.elementHandle()
    const beforeDragTrigger = (await socketRequest(socketPath, '/bots/bot/script-attachments')).data.attachments
      .find((row) => row.scriptId === scriptId).rules.find((rule) => rule.type === 'global').last.at
    await grip.evaluate((node) => node.scrollIntoView({ block: 'center' }))
    const start = await grip.boundingBox()
    assert.ok(start)
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2)
    await page.mouse.down()
    const triggerRefresh = page.waitForResponse(async (response) => {
      if (!response.url().endsWith('/api/bots/bot/script-attachments') || response.request().method() !== 'GET' || response.status() !== 200) return false
      const { attachments } = await response.json()
      return attachments.find((row) => row.scriptId === scriptId)?.rules.some((rule) => rule.type === 'global' && rule.last?.at > beforeDragTrigger)
    })
    assert.equal((await socketRequest(socketPath, '/bots/command', 'POST', { botId: 'bot', command: '/emit-trigger-chat' })).status, 200)
    await triggerRefresh
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await grabbedGrip.evaluate((node) => node.isConnected), true, 'trigger status refresh removed the active drag handle')
    // Scroll the destination's lower half into view while holding the grip.
    const destination = page.locator(`[data-script-attachment="${scriptId}"]`)
    await destination.evaluate((node) => node.scrollIntoView({ block: 'end' }))
    const goal = await destination.boundingBox()
    assert.ok(goal)
    const dropY = Math.min(goal.y + goal.height - 12, page.viewportSize().height - 65)
    assert.ok(dropY > goal.y + goal.height / 2, 'lower half of destination must be visible')
    await page.mouse.move(goal.x + 25, dropY)
    await waitFor(async () => (await destination.getAttribute('class')).includes('script-drop-after'), 'drag did not reach the intended drop target')
    await page.mouse.up()
    await waitFor(async () => (await extraRow.locator('.script-rank').textContent()) === '#2', 'drag priority was not saved')
    if (SCREENSHOTS) {
      await page.setViewportSize({ width: 390, height: 844 })
      await scriptsCard.screenshot({ path: path.join(SCREENSHOTS, '08-priority-reordered.png') })
      await page.setViewportSize({ width: 1280, height: 1000 })
    }
    assert.equal((await socketRequest(socketPath, `/bots/bot/script-attachments/${extraId}`, 'DELETE')).status, 200)
    await extraRow.waitFor({ state: 'detached' })

    // Restart while armed; settings persist but execution does not re-arm.
    await attachment.getByRole('button', { name: 'Start repeat' }).click()
    await waitFor(async () => /Repeating/.test(await attachment.textContent()), 'repeat did not re-arm')
    // Leave the UI before deliberately taking its event-stream backend offline.
    await page.goto('about:blank')
    await stop(agent)
    agent = spawnAgent()
    await waitFor(async () => (await socketRequest(socketPath, '/health')).status === 200, 'agent failed to restart')
    const restored = (await socketRequest(socketPath, '/bots/bot/script-attachments')).data.attachments[0]
    assert.equal(restored.scriptId, scriptId)
    assert.equal(restored.trigger, 'interval')
    assert.equal(restored.intervalMs, 500)
    assert.equal(restored.active, false)
    await delay(650)
    assert.equal((await socketRequest(socketPath, '/runs')).data.runs.length, 0)
    await waitFor(async () => (await socketRequest(socketPath, '/state')).data.bots[0]?.status === 'online', 'fake bot did not recover after restart')
    await delay(2700)
    assert.equal((await socketRequest(socketPath, '/bots/bot/script-attachments')).data.attachments[0].active, false,
      'unchecked repeat re-armed on the new agent')

    // Enable only the checkbox, save it, and verify it re-arms on a fresh agent.
    await page.goto(`http://127.0.0.1:${port}/`)
    await botScripts()
    await restartOnConnect.check()
    await attachment.getByRole('button', { name: 'Save trigger' }).click()
    const readAttachment = async () => (await socketRequest(socketPath, '/bots/bot/script-attachments')).data.attachments[0]
    await waitFor(async () => (await readAttachment()).restartOnConnect === true, 'checkbox value not saved')
    // Leave the UI before deliberately taking its event-stream backend offline.
    await page.goto('about:blank')
    await stop(agent)
    agent = spawnAgent()
    await waitFor(async () => (await socketRequest(socketPath, '/health')).status === 200, 'agent failed to restart with checkbox on')
    const optedIn = await readAttachment()
    assert.equal(optedIn.active, false, 'repeat was already running before spawn')
    assert.equal(optedIn.restartOnConnect, true, 'checkbox value did not survive process restart')
    await waitFor(async () => (await socketRequest(socketPath, '/state')).data.bots[0]?.status === 'online', 'fake bot did not spawn with checkbox on')
    assert.equal((await readAttachment()).active, false, 'repeat armed immediately on spawn')
    await waitFor(async () => (await readAttachment()).active, 'checked repeat did not re-arm after process restart')
    await waitFor(async () => {
      const run = (await socketRequest(socketPath, '/runs')).data.runs.find((item) => item.scriptId === scriptId && item.status === 'succeeded')
      if (!run) return false
      const detail = (await socketRequest(socketPath, `/runs/${run.id}`)).data.run
      return detail.logs.includes('browser run one, previous balance 73')
    }, 'saved balance was not read by the re-armed repeat after agent restart')
    await page.goto(`http://127.0.0.1:${port}/`)
    await botScripts()
    await attachment.getByRole('button', { name: 'Stop repeat' }).click()
    await waitFor(async () => !(await readAttachment()).active, 'could not stop the re-armed repeat')

    assert.deepEqual((await emitConsoleFixture()).data.sent, ['bot'])
    await repeatChat('/emit-chat-repeat')
    await repeatChat('/emit-chat-repeat')
    await repeatChat('/emit-chat-repeat-burst')
    for (const width of [320, 390]) {
      const mobile = await browser.newContext({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true })
      const phone = await mobile.newPage()
      await phone.goto(`http://127.0.0.1:${port}/`)
      await phone.locator('#password').fill(PASSWORD)
      await phone.locator('#login-form button[type="submit"]').click()
      await phone.getByRole('button', { name: 'Open BrowserBot', exact: true }).waitFor()
      const noOverflow = async () => {
        const layout = await phone.evaluate(() => ({
          scroll: document.documentElement.scrollWidth,
          viewport: window.innerWidth,
          controls: Math.max(...[...document.querySelectorAll('.top > *')].map((el) => el.getBoundingClientRect().right))
        }))
        assert.ok(layout.scroll <= width && layout.viewport <= width && layout.controls <= width + 0.5,
          `phone layout overflows at ${width}px: ${JSON.stringify(layout)}`)
      }
      const screenshot = async (name) => {
        await noOverflow()
        if (SCREENSHOTS && (width === 390 || /^0[3-7]-/.test(name))) {
          const suffix = width === 390 ? '' : `-${width}px`
          await phone.screenshot({ path: path.join(SCREENSHOTS, name + suffix + '.png'), fullPage: name !== '07-time-trigger' })
        }
      }
      await phone.locator('[data-panel="bots"]').click()
      assert.equal(await phone.locator('.nav-bots-group').getByRole('button', { name: 'Open BrowserBot', exact: true }).count(), 1)
      await screenshot('01-bots')
      await phone.locator('[data-panel="scripts"]').click()
      await phone.locator('#script-editor-name').waitFor({ state: 'visible' })
      await screenshot('02-library')
      await phone.getByRole('button', { name: 'Open BrowserBot', exact: true }).click()
      await phone.locator('[data-bot-tab="scripts"]').click()
      await phone.getByText('Published r1 · Every 500 ms · Stopped', { exact: true }).waitFor()
      assert.equal(await phone.getByRole('checkbox', { name: 'Restart repeat when the bot connects' }).isChecked(), true)
      await screenshot('03-bot-scripts')
      await phone.getByRole('button', { name: 'Edit At a time trigger' }).click()
      await phone.getByRole('dialog').getByLabel('Time zone', { exact: true }).waitFor()
      await screenshot('07-time-trigger')
      await phone.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
      await openConsole(phone)
      await phone.locator('#bot-console-output').getByText('<Tester> hello from fake').waitFor()
      await phone.locator('#bot-console-output').getByText('Repeat sample x100', { exact: true }).waitFor()
      await screenshot('04-console-chat')
      await phone.getByRole('button', { name: 'Debug', exact: true }).click()
      await phone.locator('#bot-console-output').getByText(/sent \(manual\): command/).waitFor()
      await screenshot('05-console-debug')
      await phone.locator('[data-bot-tab="settings"]').click()
      assert.equal(await phone.locator('#detailed-logs').count(), 0)
      await screenshot('06-bot-settings')
      await mobile.close()

    }

    // Drive the large fixture from the bot's Run now button. It must see and
    // actually move a stack at slot 71, then press the paper button.
    const large = await socketRequest(socketPath, '/scripts', 'POST', { name: 'Four-row chest' })
    assert.equal(large.status, 201)
    const largeId = large.data.script.id
    const largeDraft = await socketRequest(socketPath, `/scripts/${largeId}/draft`, 'PUT', { baseVersion: 1, source: LARGE_WINDOW_SCRIPT })
    assert.equal(largeDraft.status, 200)
    assert.equal((await socketRequest(socketPath, `/scripts/${largeId}/publish`, 'POST', { draftVersion: largeDraft.data.version, basePublished: 0 })).status, 200)
    await botScripts()
    await waitFor(async () => (await page.locator('#bot-script-library option').filter({ hasText: 'Four-row chest' }).count()) === 1,
      'four-row fixture not available in the picker')
    await page.locator('#bot-script-library').selectOption(largeId)
    await page.getByRole('button', { name: 'Attach script' }).click()
    await page.locator(`[data-script-attachment="${largeId}"]`).getByRole('button', { name: 'Run now' }).click()
    const largeRun = await waitFor(async () => {
      const runs = (await socketRequest(socketPath, '/runs')).data.runs
      return runs.find((run) => run.scriptId === largeId && run.status !== 'running')
    }, 'four-row run did not finish')
    assert.equal(largeRun.status, 'succeeded', JSON.stringify(largeRun))
    assert.deepEqual((await socketRequest(socketPath, `/runs/${largeRun.id}`)).data.run.logs, [LARGE_WINDOW_LOG])
    await page.getByRole('button', { name: `Open run ${largeRun.id}`, exact: true }).click()
    await waitFor(async () => (await page.locator('#script-run-status').textContent()).includes('succeeded') &&
      (await page.locator('#script-log-output').textContent()).includes(LARGE_WINDOW_LOG), 'four-row result missing in the UI run details')

    await openConsole(page)
    await consoleOutput.getByText('<Tester> hello from fake').waitFor()
    signingOut = true
    await page.locator('#logout').click()
    await page.locator('#login-view').waitFor()
    assert.equal(await consoleOutput.textContent(), '', 'chat stayed on screen after sign-out')
    assert.deepEqual(browserErrors, [], `browser reported errors: ${JSON.stringify(browserErrors)}`)
    console.log(`scripts browser test passed (${FIXTURE_RUNNER ? 'fake runner, no OS isolation claim' : 'real sandbox'}): library, attach, run/cancel, interval/stop, automatic triggers, opt-in restart persistence, Console and favorites, logout, 320/390px layout, four-row high-slot transfer`)
  } catch (err) {
    err.message += `\nagent output:\n${agent.output()}\nweb output:\n${web.output()}`
    throw err
  } finally {
    if (browser) await browser.close()
    await stop(web)
    await stop(agent)
    await fakeServer.close()
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err)
  process.exit(1)
})
