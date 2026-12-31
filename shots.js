'use strict'

// Screenshot driver for the mc-panel PR screenshots.
// Usage: node shots.js <liveview|inventory|menu|diag>
// Env: PANEL_PORT, SHOT_PASSWORD, SHOT_OUT, SHOT_BOT, SHOT_COMMAND

const fs = require('node:fs')
const path = require('node:path')
const { chromium } = require('playwright')

const PORT = process.env.PANEL_PORT || '3015'
const PASSWORD = process.env.SHOT_PASSWORD || ''
const OUT = process.env.SHOT_OUT || '/tmp/shots'
const MODE = process.argv[2] || 'liveview'
const BOT_NAME = process.env.SHOT_BOT || '1'
const COMMAND = process.env.SHOT_COMMAND || '/sell'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const log = (...args) => console.log(...args)

fs.mkdirSync(OUT, { recursive: true })

async function login(page) {
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'domcontentloaded' })
  const loginVisible = await page.locator('#login-view').isVisible().catch(() => false)
  if (loginVisible) {
    await page.fill('#password', PASSWORD)
    await page.click('#login-form button[type="submit"]')
    await page.waitForSelector('#login-view', { state: 'hidden', timeout: 30000 })
  }
  await page.waitForSelector('#bots-list', { timeout: 30000 })
}

async function openBot(page) {
  await page.click('.nav-item[data-panel="bots"]')
  await page.waitForSelector('#bots-list button.bot-open', { timeout: 30000 })
  await page.click(`#bots-list button.bot-open[aria-label="Open ${BOT_NAME}"]`)
  await page.waitForSelector('#bot-detail-view:not([hidden])', { timeout: 30000 })
}

async function ensureOnline(page) {
  const badge = () => page.textContent('#detail-bot-status').catch(() => '')
  let status = (await badge()) || ''
  log('bot status at open:', status.trim())
  if (!/online/i.test(status)) {
    log('starting bot', BOT_NAME)
    await page.click('#detail-toggle')
    await page.waitForFunction(
      () => /online/i.test(document.querySelector('#detail-bot-status')?.textContent || ''),
      null, { timeout: 180000 }
    )
  }
  log('bot online:', (await badge() || '').trim())
}

async function shot(page, name) {
  const file = path.join(OUT, `${name}.png`)
  await page.screenshot({ path: file })
  const size = fs.statSync(file).size
  log('saved', file, size)
  return file
}

async function runLiveView(page, tag) {
  await page.click('[data-bot-tab="live-view"]')
  await page.waitForSelector('#live-view-toggle', { timeout: 30000 })
  const already = await page.locator('#live-view-canvas').isVisible().catch(() => false)
  if (!already) await page.click('#live-view-toggle')
  await page.waitForSelector('#live-view-canvas canvas', { timeout: 90000 })
  await sleep(35000)
  const info = await page.evaluate(() => {
    const canvas = document.querySelector('#live-view-canvas canvas')
    const status = document.querySelector('#live-view-status')?.textContent || ''
    return { canvas: !!canvas, w: canvas?.width || 0, h: canvas?.height || 0, status }
  })
  log('live view:', JSON.stringify(info))
  await shot(page, `12-live-view-${tag}`)
}

async function runInventory(page, tag, touch) {
  await page.click('[data-bot-tab="inventory"]')
  await page.waitForSelector('#inventory-slots li.mc-slot', { timeout: 30000 })
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll('#inventory-slots img.mc-icon')]
    const loaded = imgs.filter((img) => img.complete && img.naturalWidth > 0)
    return imgs.length >= 1 && loaded.length >= Math.min(4, imgs.length)
  }, null, { timeout: 60000 })
  const counts = await page.evaluate(() => ({
    slots: document.querySelectorAll('#inventory-slots li.mc-slot').length,
    icons: document.querySelectorAll('#inventory-slots img.mc-icon').length,
    counts: document.querySelectorAll('#inventory-slots .mc-count').length
  }))
  log('inventory:', JSON.stringify(counts))
  // Pick the most interesting filled slot: a stack with a count badge, else any filled slot.
  const target = await page.evaluate(() => {
    const filled = [...document.querySelectorAll('#inventory-slots li.mc-slot')].filter((slot) => slot.tabIndex === 0)
    const stacked = filled.filter((slot) => slot.querySelector('.mc-count'))
    const pick = stacked[0] || filled[0]
    if (!pick) return null
    const box = pick.getBoundingClientRect()
    return { x: box.x + box.width / 2, y: box.y + box.height / 2, label: pick.getAttribute('aria-label') }
  })
  log('hover target:', JSON.stringify(target))
  if (!target) throw new Error('no filled inventory slot to hover')
  if (touch) await page.touchscreen.tap(target.x, target.y)
  else await page.mouse.move(target.x, target.y, { steps: 6 })
  await page.waitForFunction(() => {
    const tip = document.querySelector('#item-tooltip')
    return tip && !tip.hidden && (tip.textContent || '').trim().length > 0
  }, null, { timeout: 15000 })
  const tip = await page.evaluate(() => (document.querySelector('#item-tooltip')?.textContent || '').trim())
  log('tooltip:', tip)
  await shot(page, `13-inventory-${tag}`)
}

async function runMenu(page, tag, touch) {
  // Open a real server menu by sending the command from the console tab.
  await page.click('[data-bot-tab="console"]')
  await page.fill('#detail-command-text', COMMAND)
  await page.click('#detail-command-send')
  log('sent command', COMMAND)
  await page.click('[data-bot-tab="menu"]')
  await page.waitForFunction(
    () => document.querySelectorAll('#server-menu-slots button.server-menu-slot').length > 0,
    null, { timeout: 45000 }
  )
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll('#server-menu-slots img.mc-icon')]
    return imgs.length >= 1 && imgs.filter((img) => img.complete && img.naturalWidth > 0).length >= Math.min(3, imgs.length)
  }, null, { timeout: 45000 })
  const info = await page.evaluate(() => ({
    status: (document.querySelector('#server-menu-status')?.textContent || '').trim(),
    slots: document.querySelectorAll('#server-menu-slots button.server-menu-slot').length,
    filled: document.querySelectorAll('#server-menu-slots button.server-menu-slot:not(.empty)').length,
    icons: document.querySelectorAll('#server-menu-slots img.mc-icon').length
  }))
  log('menu:', JSON.stringify(info))
  const target = await page.evaluate(() => {
    const slots = [...document.querySelectorAll('#server-menu-slots button.server-menu-slot:not(.empty)')]
    const pick = slots.find((slot) => slot.querySelector('.mc-count')) || slots[0]
    if (!pick) return null
    const box = pick.getBoundingClientRect()
    return { x: box.x + box.width / 2, y: box.y + box.height / 2, label: pick.getAttribute('aria-label') }
  })
  log('hover target:', JSON.stringify(target))
  if (!target) throw new Error('no filled server menu slot to hover')
  if (touch) await page.touchscreen.tap(target.x, target.y)
  else await page.mouse.move(target.x, target.y, { steps: 6 })
  await page.waitForFunction(() => {
    const tip = document.querySelector('#item-tooltip')
    return tip && !tip.hidden && (tip.textContent || '').trim().length > 0
  }, null, { timeout: 15000 })
  log('tooltip:', (await page.evaluate(() => (document.querySelector('#item-tooltip')?.textContent || '').trim())))
  await shot(page, `16-menu-${tag}`)
}

async function runDiag(page) {
  const state = await page.evaluate(async () => {
    const res = await fetch('/api/state')
    return res.ok ? await res.json() : { error: res.status }
  })
  log('bots:', JSON.stringify((state.bots || []).map((bot) => ({
    name: bot.name, account: bot.accountId, server: bot.serverId, status: bot.status, desired: bot.desiredState
  }))))
  log('accounts:', JSON.stringify((state.accounts || []).map((account) => ({ id: account.id, label: account.label, name: account.name, needsLogin: account.needsLogin }))))
  log('servers:', JSON.stringify((state.servers || []).map((server) => ({ id: server.id, name: server.name, host: server.host, version: server.version }))))
}

async function main() {
  const browser = await chromium.launch({
    channel: 'chromium',
    args: [
      '--no-sandbox',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist'
    ]
  })
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await desktop.newPage()
  page.on('console', (message) => { if (message.type() === 'error') log('page error:', message.text()) })
  await login(page)
  if (MODE === 'diag') {
    await runDiag(page)
    await browser.close()
    return
  }
  await openBot(page)
  await ensureOnline(page)
  if (MODE === 'liveview') await runLiveView(page, 'desktop')
  else if (MODE === 'inventory') await runInventory(page, 'desktop', false)
  else if (MODE === 'menu') await runMenu(page, 'desktop', false)
  else throw new Error('unknown mode ' + MODE)

  // Phone width in the same browser context so the session cookie carries over.
  await page.close()
  const phone = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
  })
  const phonePage = await phone.newPage()
  await login(phonePage)
  await openBot(phonePage)
  await ensureOnline(phonePage)
  if (MODE === 'liveview') await runLiveView(phonePage, 'phone')
  else if (MODE === 'inventory') await runInventory(phonePage, 'phone', true)
  else if (MODE === 'menu') await runMenu(phonePage, 'phone', true)

  await browser.close()
  log('done')
}

main().catch((error) => { console.error('FAILED:', error.message); process.exit(1) })
