'use strict'

// Optional browser verification. Requires playwright-core and a Chrome executable:
// PLAYWRIGHT_CORE=/path/to/playwright-core CHROME_PATH=/path/to/chrome node scripts/verify-automation-ui.js
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const crypto = require('node:crypto')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core')

const ROOT = path.join(__dirname, '..')
const NODE = process.env.NODE_BINARY || process.execPath
const PORT = Number(process.env.PANEL_TEST_PORT || 3215)
const PASSWORD = 'test-password-123'
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-panel-automation-ui-'))
const SHOTS = process.env.SCREENSHOT_DIR || ''
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true })

function request(pathname, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body)
    const req = http.request({ host: '127.0.0.1', port: PORT, path: pathname, method, headers: payload ? { 'content-type': 'application/json', origin: `http://127.0.0.1:${PORT}` } : {} }, (res) => {
      let text = ''
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, text }))
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

async function waitFor(check, message, timeout = 10000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    try { if (await check()) return } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(message)
}

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name), fullPage: true })
}

async function dryRun(page, expected) {
  await page.click('#automation-dry-run')
  await page.waitForFunction((text) => document.getElementById('automation-test-output').textContent.includes(text), expected, { timeout: 10000 })
  return page.textContent('#automation-test-output')
}

async function customTest(page, expected) {
  await page.click('#custom-node-test')
  await page.waitForFunction((text) => document.getElementById('custom-test-output').textContent.includes(text), expected, { timeout: 10000 })
  return page.textContent('#custom-test-output')
}

async function main() {
  const salt = crypto.randomBytes(32)
  const params = { N: 32768, r: 8, p: 1, keylen: 32 }
  const hash = crypto.scryptSync(PASSWORD, salt, params.keylen, { ...params, maxmem: 128 * 1024 * 1024 })
  fs.writeFileSync(path.join(DIR, 'password.json'), JSON.stringify({ algorithm: 'scrypt', ...params, salt: salt.toString('hex'), hash: hash.toString('hex') }), { mode: 0o600 })
  fs.writeFileSync(path.join(DIR, 'session-secret'), crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600 })
  fs.writeFileSync(path.join(DIR, 'state.json'), JSON.stringify({
    version: 3,
    settings: { staggerMs: 2000 },
    accounts: [], servers: [], automations: [], customNodes: [],
    bots: [{ id: 'bot1', name: 'TestBot', accountId: 'missing', serverId: 'missing', desiredState: 'stopped', settings: { webhookUrl: '', detailedLogs: false }, variables: {}, automationAttachments: [], createdAt: Date.now() }]
  }), { mode: 0o600 })

  const children = []
  const launch = (script) => {
    const child = spawn(NODE, [script], {
      cwd: ROOT,
      env: { ...process.env, PANEL_DATA_DIR: DIR, PANEL_SOCKET: path.join(DIR, 'agent.sock'), PANEL_PORT: String(PORT), NOTIFY_SOCKET: '' },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })
    child.testOutput = () => output
    children.push(child)
    return child
  }
  let browser
  try {
    launch(path.join(ROOT, 'agent/index.js'))
    await waitFor(async () => fs.existsSync(path.join(DIR, 'agent.sock')), 'agent socket missing')
    launch(path.join(ROOT, 'web/index.js'))
    await waitFor(async () => (await request('/api/session')).status === 200, 'web did not start')

    browser = await chromium.launch({
      ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
      headless: true,
      env: { ...process.env, ...(process.env.CHROME_LD_LIBRARY_PATH ? { LD_LIBRARY_PATH: process.env.CHROME_LD_LIBRARY_PATH } : {}) }
    })
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
    const errors = []
    page.on('pageerror', (error) => errors.push(`pageerror: ${error.stack || error.message}`))
    page.on('console', (message) => { if (message.type() === 'error') errors.push(`console: ${message.text()}`) })
    await page.goto(`http://127.0.0.1:${PORT}`)
    await page.fill('#password', PASSWORD)
    await page.click('#login-form button[type="submit"]')
    await page.waitForSelector('#app-view:not([hidden])')
    await page.waitForFunction(() => window.MCAutomation && !!window.MCAutomation.catalog)

    // Flow 1: Conditions palette and real dry-run evaluation.
    await page.click('[data-panel="automations"]')
    await page.click('[data-node-id="trigger"]')
    await page.selectOption('select[aria-label="Automation trigger"]', 'chat_message')
    await page.click('#automation-add-node')
    await page.waitForSelector('#node-picker:not([hidden])')
    await page.fill('#node-picker-search', 'Is inventory open?')
    assert.equal(await page.locator('.picker-item', { hasText: 'Is inventory open?' }).count(), 0)
    await page.fill('#node-picker-search', 'Is container open?')
    assert.equal(await page.locator('.picker-item', { hasText: 'Is container open?' }).count(), 0)
    await page.fill('#node-picker-search', '')
    const actionKeys = await page.locator('.picker-item[data-picker-key^="action:"]').evaluateAll((nodes) => nodes.map((node) => node.dataset.pickerKey.slice(7)).sort())
    const expectedActions = ['left_click', 'right_click', 'toggle_sneak', 'toggle_sprint', 'jump', 'forward', 'backward', 'hold_sneak', 'ctrl', 'open_inventory', 'hotbar_slot', 'swap_offhand', 'set_variable', 'increment_variable', 'clear_variable', 'cancel_run', 'command', 'transfer_step', 'window_click_item'].sort()
    assert.deepEqual(actionKeys, expectedActions, 'picker shows player, logic, chat, friendly transfer, and named GUI actions')
    const triggerKeys = await page.locator('.picker-item[data-picker-key^="trigger:"]').count()
    assert.equal(triggerKeys, 0, 'Add node excludes triggers; triggers remain editable from the trigger inspector')
    const triggerOptions = await page.locator('select[aria-label="Automation trigger"] option').count()
    assert.equal(triggerOptions, await page.evaluate(() => window.MCAutomation.catalog.triggers.length), 'trigger inspector keeps the full trigger list')
    assert.ok(await page.evaluate(() => window.MCAutomation.catalog.actions.length > 16), 'full backend action catalog remains available for validation')
    await page.locator('.picker-item[data-picker-key="if"]').click()
    await page.waitForSelector('.condition-editor')
    assert.equal(await page.locator('.cond-tile', { hasText: 'Is inventory open?' }).count(), 1)
    assert.equal(await page.locator('.cond-tile', { hasText: 'Is container open?' }).count(), 1)
    assert.ok(await page.locator('.cond-tile').count() >= 30)
    await page.locator('.cond-tile[data-condition-block="trigger.text"]').click()
    assert.equal(await page.locator('.cond-block').count(), 2)
    await page.locator('.cond-block[data-condition-index="0"] .cond-block-head button').click()
    assert.equal(await page.locator('.cond-block').count(), 1)
    await page.locator('.cond-block[data-condition-index="0"] input').fill('/afk')
    await page.locator('.cond-tail .cond-connector').click()
    assert.equal(await page.locator('.cond-tail .cond-connector').textContent(), 'OR')
    await page.locator('.cond-tile[data-condition-block="bot.inventoryOpen"]').click()
    assert.equal(await page.locator('.cond-block').count(), 2)
    assert.equal(await page.locator('.cond-connector[data-connector="0"]').textContent(), 'OR')
    const booleanOperators = await page.locator('.cond-block[data-condition-index="1"] .cond-op option').allTextContents()
    assert.deepEqual(booleanOperators, ['is true', 'is false'])
    await page.locator('.cond-block[data-condition-index="1"] .cond-block-head button').click()
    await page.locator('.cond-tile[data-condition-block="trigger.distance"]').click()
    const distance = page.locator('.cond-block[data-condition-index="1"]')
    await distance.locator('select[aria-label="Math operator"]').selectOption('add')
    await distance.locator('select[aria-label="Math operator"]').locator('..').locator('input[type="number"]').first().fill('2')
    await distance.locator('.cond-op').selectOption('lt')
    assert.ok((await distance.locator('.cond-op option').allTextContents()).includes('>'))
    await distance.locator('.cond-block-head button').click()
    // Drag/drop uses the same snapped model; no freeform condition wires are created.
    await page.evaluate(() => {
      const tile = document.querySelector('.cond-tile[data-condition-block="constant"]')
      const board = document.querySelector('.cond-board')
      const transfer = new DataTransfer()
      tile.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: transfer }))
      board.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer }))
      board.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }))
    })
    assert.equal(await page.locator('.cond-block').count(), 2)
    await page.locator('.cond-block[data-condition-index="1"] .cond-block-head button').click()
    await page.locator('.automation-branch-add', { hasText: 'Then' }).click()
    await page.locator('.picker-item[data-picker-key="action:left_click"]').click()
    await page.fill('#automation-name', 'Condition check')
    await page.click('#automation-save')
    await page.waitForFunction(() => document.getElementById('automation-status').textContent.includes('Automation saved'))
    let output = await dryRun(page, '"status": "succeeded"')
    assert.ok(output.includes('If condition: true'), output)
    assert.ok(output.includes('Would swing right arm'), output)
    await page.locator('.automation-node.if').click()
    await page.locator('.cond-block[data-condition-index="0"] input').fill('/never')
    output = await dryRun(page, '"status": "succeeded"')
    assert.ok(output.includes('If condition: false'), output)
    assert.equal(await page.locator('#automation-run-panel').isVisible(), true, 'automation dry run opens the canvas log overlay')
    assert.ok((await page.textContent('#automation-run-log')).includes('If condition: false'))
    await page.click('#automation-save')
    await page.waitForFunction(() => document.getElementById('automation-status').textContent.includes('Automation saved'))
    // Freeform node dragging persists with the saved layout.
    await page.click('#automation-fit')
    const triggerCard = page.locator('.automation-node[data-node-id="trigger"]')
    const beforeDrag = await triggerCard.boundingBox()
    assert.ok(beforeDrag)
    await page.mouse.move(beforeDrag.x + beforeDrag.width / 2, beforeDrag.y + 18)
    await page.mouse.down()
    await page.mouse.move(beforeDrag.x + beforeDrag.width / 2 + 90, beforeDrag.y + 18 + 45, { steps: 8 })
    await page.mouse.up()
    await page.waitForTimeout(120)
    const dragged = await page.evaluate(() => window.MCAutomation.editor.layout.nodes.find((node) => node.id === 'trigger'))
    assert.ok(dragged && Number.isFinite(dragged.x) && Number.isFinite(dragged.y), 'dragging stores trigger coordinates')
    const movedPos = await triggerCard.boundingBox()
    assert.ok(movedPos && (movedPos.x !== beforeDrag.x || movedPos.y !== beforeDrag.y), 'node visibly moves when dragged')
    await page.click('#automation-save')
    await page.waitForFunction(() => document.getElementById('automation-status').textContent.includes('Automation saved'))
    await page.reload()
    await page.waitForFunction(() => window.MCAutomation && !!window.MCAutomation.catalog)
    await page.click('[data-panel="automations"]')
    await page.locator('#automation-nav-list .sub-nav-item', { hasText: 'Condition check' }).click()
    await page.waitForSelector('.automation-node[data-node-id="trigger"]')
    const reloaded = await page.evaluate(() => window.MCAutomation.editor.layout.nodes.find((node) => node.id === 'trigger'))
    assert.equal(reloaded.x, dragged.x, 'dragged x coordinate survives save and reload')
    assert.equal(reloaded.y, dragged.y, 'dragged y coordinate survives save and reload')
    // Dragging an execution port onto a branch node moves it into the root sequence.
    await page.click('#automation-fit')
    const leftClickId = await page.evaluate(() => window.MCAutomation.collectNodes(window.MCAutomation.editor.nodes).find((node) => node.action === 'left_click').id)
    const outPort = await page.locator('.automation-port-dot[data-direction="out"][data-node="trigger"]').boundingBox()
    const inPort = await page.locator(`.automation-port-dot[data-direction="in"][data-node="${leftClickId}"]`).boundingBox()
    assert.ok(outPort && inPort)
    await page.mouse.move(outPort.x + outPort.width / 2, outPort.y + outPort.height / 2)
    await page.mouse.down()
    await page.mouse.move(inPort.x + inPort.width / 2, inPort.y + inPort.height / 2, { steps: 8 })
    await page.mouse.up()
    await page.waitForTimeout(150)
    const reparented = await page.evaluate((id) => {
      const context = window.MCAutomation.nodeContext(id)
      return { parent: context ? context.parent : null, rootFirst: window.MCAutomation.editor.nodes[0].id }
    }, leftClickId)
    assert.equal(reparented.parent, null, 'port wiring reparents the target node')
    assert.equal(reparented.rootFirst, leftClickId, 'trigger output wires the target as the first command')
    await shot(page, 'real-conditions.png')
    console.log('FLOW 1 real Conditions palette, Nodes exclusion, persistence, drag layout, and dry-run evaluation passed')

    // Flow 2: Custom Nodes workspace and graph-derived values.
    await page.click('#new-custom-node')
    await page.waitForSelector('#custom-settings-modal:not([hidden])')
    await page.fill('#custom-settings-name', 'Alert router')
    await page.fill('#custom-settings-description', 'Route alerts and compute typed returns')
    await page.check('#custom-settings-triggers input[value="chat_message"]')
    await page.click('#custom-settings-add-return')
    await page.locator('#custom-settings-returns .custom-setting-row').nth(1).locator('input').fill('ok')
    await page.locator('#custom-settings-returns .custom-setting-row').nth(1).locator('select').selectOption('boolean')
    await page.click('#custom-settings-save')
    await page.waitForSelector('#custom-settings-modal', { state: 'hidden' })
    assert.equal(await page.locator('[data-custom-node-id="input"]').count(), 1)
    assert.equal(await page.locator('[data-custom-node-id="output"]').count(), 1)
    assert.equal(await page.locator('[data-custom-node-id="threshold"]').count(), 1)
    assert.equal(await page.locator('[data-custom-node-id="health-check"]').count(), 1)
    // Remove and recreate a typed wire through the actual port interaction.
    await page.locator('[data-edge-id="edge-threshold"]').dblclick()
    assert.equal(await page.locator('[data-edge-id="edge-threshold"]').count(), 0)
    const from = await page.locator('.custom-port-dot[data-direction="out"][data-node="threshold"][data-handle="data:value"]').boundingBox()
    const to = await page.locator('.custom-port-dot[data-direction="in"][data-node="health-check"][data-handle="data:B"]').boundingBox()
    assert.ok(from && to)
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
    await page.mouse.down()
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 })
    await page.mouse.up()
    await page.waitForTimeout(150)
    assert.equal(await page.locator('#custom-edges [data-edge-id]').count(), 4)
    let values = await customTest(page, 'return ok (boolean) = true')
    assert.ok(values.includes('return result (string) = "/afk"'), values)
    await page.locator('[data-custom-node-id="threshold"]').click()
    await page.locator('#custom-inspector input[aria-label="Constant value"]').fill('20')
    values = await customTest(page, 'return ok (boolean) = false')
    assert.ok(values.includes('return result (string) = "/afk"'), values)
    await shot(page, 'real-custom-node-test.png')
    const customProjects = await page.evaluate(() => ({
      edges: window.MCAutomation.customEditor.graph.edges.length,
      nodes: window.MCAutomation.customEditor.graph.nodes.length,
      paletteActions: document.querySelectorAll('#custom-block-palette [data-custom-block^="action:"]').length,
      paletteControls: [...document.querySelectorAll('#custom-block-palette [data-custom-block]')].filter((node) => ['if', 'repeat', 'while', 'toggle'].includes(node.dataset.customBlock)).length
    }))
    assert.equal(customProjects.paletteActions, 19, 'custom quick palette exposes the same 19 automation actions')
    assert.equal(customProjects.paletteControls, 4, 'custom quick palette exposes the same 4 automation controls')
    await page.click('#custom-node-add-block')
    await page.waitForSelector('#node-picker:not([hidden])')
    const customPickerKeys = await page.locator('#node-picker-results .picker-item').evaluateAll((nodes) => nodes.map((node) => node.dataset.pickerKey))
    assert.equal(customPickerKeys.filter((key) => key.startsWith('action:')).length, 19, 'custom Add block picker exposes all 19 automation actions')
    assert.equal(customPickerKeys.filter((key) => ['if', 'repeat', 'while', 'toggle'].includes(key)).length, 4, 'custom Add block picker exposes all 4 automation controls')
    assert.equal(customPickerKeys.filter((key) => ['input', 'output', 'constant', 'bot', 'add', 'subtract', 'compare', 'concat'].includes(key)).length, 8, 'custom Add block picker keeps all typed blocks')
    assert.equal(customPickerKeys.filter((key) => key.startsWith('trigger:')).length, 0, 'custom Add block picker excludes triggers')
    await page.locator('.picker-item[data-picker-key="action:left_click"]').click()
    await page.waitForFunction(() => window.MCAutomation.customEditor.graph.nodes.some((node) => node.kind === 'action' && node.action === 'left_click'))
    const actionId = await page.evaluate(() => window.MCAutomation.customEditor.graph.nodes.find((node) => node.kind === 'action' && node.action === 'left_click').id)
    await page.click('#custom-fit')
    const wire = async (fromNode, fromHandle, toNode, toHandle) => {
      const from = await page.locator(`.custom-port-dot[data-direction="out"][data-node="${fromNode}"][data-handle="${fromHandle}"]`).boundingBox()
      const to = await page.locator(`.custom-port-dot[data-direction="in"][data-node="${toNode}"][data-handle="${toHandle}"]`).boundingBox()
      assert.ok(from && to, `ports exist for ${fromNode}:${fromHandle} -> ${toNode}:${toHandle}`)
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
      await page.mouse.down()
      await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 })
      await page.mouse.up()
      await page.waitForTimeout(120)
    }
    await wire('input', 'flow:out', actionId, 'flow:in')
    await wire(actionId, 'flow:out', 'output', 'flow:in')
    const flowEdges = await page.evaluate(({ actionId }) => window.MCAutomation.customEditor.graph.edges.filter((edge) => String(edge.fromPort).startsWith('flow:')).map((edge) => `${edge.from}:${edge.fromPort}->${edge.to}:${edge.toPort}`), { actionId })
    assert.ok(flowEdges.includes(`input:flow:out->${actionId}:flow:in`), 'execution wire connects Input to action')
    assert.ok(flowEdges.includes(`${actionId}:flow:out->output:flow:in`), 'execution wire connects action to Output')
    values = await customTest(page, 'Would swing right arm')
    assert.ok(values.includes('return result (string) = "/afk"'), values)
    assert.equal(await page.locator('#custom-run-panel').isVisible(), true, 'custom dry run opens the canvas log overlay')
    assert.ok((await page.textContent('#custom-run-log')).includes('Would swing right arm'))
    await shot(page, 'real-custom-flow.png')
    await page.click('#custom-run-close')
    assert.equal(await page.locator('#custom-run-panel').isVisible(), false, 'custom run overlay closes from its header button')
    await page.click('#custom-node-save')
    await page.waitForFunction(() => document.getElementById('custom-node-status').textContent.includes('Custom node saved'))
    assert.ok((await page.textContent('#custom-nav-list')).includes('Alert router'))
    // Place the saved custom node into the real automation tree.
    await page.click('[data-panel="automations"]')
    await page.click('#automation-add-node')
    await page.locator('.picker-item[data-picker-key^="custom:"]', { hasText: 'Alert router' }).click()
    await page.waitForFunction(() => document.getElementById('automation-inspector').textContent.includes('Run-local result prefix'))
    await page.click('#automation-save')
    await page.waitForFunction(() => document.getElementById('automation-status').textContent.includes('Automation saved'))
    assert.equal(await page.locator('.automation-node[data-node-id="trigger"]').count(), 1, 'adding a node keeps the trigger node')
    await page.click('#automation-fit')
    await page.click('.automation-node[data-node-id="trigger"]')
    assert.equal(await page.locator('select[aria-label="Automation trigger"]').inputValue(), 'chat_message')
    console.log('FLOW 2 custom node creation, typed rewiring, graph-derived test values, persistence, and placement passed')

    // Flow 3: Real bot automation attachments.
    await page.click('[data-panel="bots"]')
    await page.click('.bot-nav-item[data-bot-id="bot1"]')
    await page.click('[data-bot-tab="automations"]')
    const card = page.locator('.bot-assignment[data-bot-card="bot1"]')
    await card.locator('select[aria-label="Automation to attach to TestBot"]').selectOption({ label: 'Condition check' })
    await card.locator('button', { hasText: 'Attach' }).click()
    await page.waitForSelector('[data-assigned-automation]')
    assert.ok((await card.textContent()).includes('Condition check'))
    const enabled = card.locator('input[aria-label="Enable Condition check"]')
    await enabled.uncheck()
    await page.waitForTimeout(350)
    assert.equal(await card.locator('input[aria-label="Enable Condition check"]').isChecked(), false)
    await enabled.check()
    await page.waitForTimeout(350)
    await shot(page, 'real-bot-assignments.png')
    await card.locator('button', { hasText: 'Remove' }).click()
    await page.waitForTimeout(350)
    assert.equal(await card.locator('[data-assigned-automation]').count(), 0)
    assert.ok((await card.textContent()).includes('No automations assigned'))
    await card.locator('select[aria-label="Automation to attach to TestBot"]').selectOption({ label: 'Condition check' })
    await card.locator('button', { hasText: 'Attach' }).click()
    await page.waitForSelector('[data-assigned-automation]')
    await page.click('[data-panel="automations"]')
    assert.ok((await page.textContent('#automation-meta')).includes('1 bot attached'))
    console.log('FLOW 3 real bot attach, enable/disable, remove, reattach, and automation metadata passed')

    assert.deepEqual(errors, [])
    await browser.close()
    browser = null
    console.log('ALL REAL UI BROWSER FLOWS PASSED')
  } finally {
    if (browser) await browser.close().catch(() => {})
    for (const child of children) {
      if (child.exitCode === null) {
        child.kill('SIGTERM')
        await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 2000))])
      }
    }
    fs.rmSync(DIR, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
