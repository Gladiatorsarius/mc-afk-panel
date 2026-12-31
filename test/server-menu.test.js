'use strict'

const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { randomBytes, scryptSync } = require('node:crypto')
const { once } = require('node:events')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const mc = require('minecraft-protocol')
const data = require('minecraft-data')('1.21.8')

const host = '127.0.0.1'
const password = 'server-menu-fixture-password'
const menuPath = '/api/bots/chest-bot/menu'
const empty = { itemCount: 0 }
const chat = (value) => ({ type: 'string', value })
const stack = (item, itemCount, components = []) => ({
  itemId: data.itemsByName[item].id,
  itemCount,
  addedComponentCount: components.length,
  removedComponentCount: 0,
  components,
  removeComponents: []
})
const compass = stack('compass', 1, [
  { type: 'custom_name', data: chat('Lobby selector') },
  { type: 'lore', data: [chat('Join the Survival lobby')] }
])
const diamonds = stack('diamond', 4)
const apples = stack('apple', 2)
const contents = (first = compass) => [first, ...Array(12).fill(empty), diamonds, ...Array(49).fill(empty)]

async function waitFor(fn, label) {
  for (let i = 0; i < 200; i++) {
    const value = await fn()
    if (value) return value
    await delay(50)
  }
  throw new Error(`Timed out: ${label}`)
}

async function freePort() {
  const server = net.createServer().listen(0, host)
  await once(server, 'listening')
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}

async function run() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-menu-'))
  const processes = []
  const logs = []
  let browser
  const server = mc.createServer({ version: '1.21.8', host, port: 0, 'online-mode': false, hideErrors: true })
  let client
  let stateId = 0
  const clicks = []
  const errors = []
  server.on('error', (error) => errors.push(error))
  server.on('playerJoin', (player) => {
    client = player
    player.on('error', (error) => errors.push(error))
    player.write('login', { ...data.loginPacket, entityId: 1 })
    player.write('position', { teleportId: 1, x: 0, y: 64, z: 0, dx: 0, dy: 0, dz: 0, yaw: 0, pitch: 0, flags: {} })
    player.write('update_health', { health: 20, food: 20, foodSaturation: 5 })
    player.on('window_click', (click) => {
      clicks.push(click)
      // Model the two normal left-click outcomes exercised below: the lobby
      // selector refreshes and leaves no stack on the cursor; a chest item can
      // be picked up. These updates go back over the real 1.21.8 protocol.
      if (click.slot === 0) update(contents(stack('compass', 1)))
      if (click.slot === 1) {
        const items = contents()
        items[1] = diamonds
        update(items)
      }
      if (click.slot === 13) {
        const items = contents()
        items[13] = empty
        update(items, diamonds)
      }
    })
  })

  function update(items = contents(), carriedItem = empty) {
    client.write('window_items', { windowId: 1, stateId: ++stateId, items, carriedItem })
  }

  function open(title, inventoryType = 2) {
    client.write('open_window', { windowId: 1, inventoryType, windowTitle: chat(title) })
  }

  try {
    await once(server, 'listening')
    const port = await freePort()
    const origin = `http://${host}:${port}`
    const salt = randomBytes(32)
    const params = { N: 32768, r: 8, p: 1, keylen: 32 }
    const hash = scryptSync(password, salt, 32, { ...params, maxmem: 128 * 1024 * 1024 })
    fs.writeFileSync(path.join(dir, 'password.json'), JSON.stringify({
      algorithm: 'scrypt', ...params, salt: salt.toString('hex'), hash: hash.toString('hex')
    }))
    fs.writeFileSync(path.join(dir, 'session-secret'), randomBytes(32).toString('hex'))
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
      version: 3, settings: { staggerMs: 0 },
      accounts: [{ id: 'MenuFixture', label: 'Fixture account' }],
      servers: [{ id: 'loopback', name: 'Loopback 1.21.8', host, port: server.socketServer.address().port,
        version: '1.21.8', protocol: data.version.version, lastPing: Date.now() }],
      bots: [{ id: 'chest-bot', name: 'Chest bot', accountId: 'MenuFixture', serverId: 'loopback', desiredState: 'running' },
        { id: 'offline-bot', name: 'Offline bot', accountId: 'MenuFixture', serverId: 'loopback', desiredState: 'stopped' }]
    }))
    for (const [label, args] of [
      ['agent', ['--require', './test/server-menu-preload.js', 'agent/index.js']],
      ['web', ['web/index.js']]
    ]) {
      const child = spawn(process.execPath, args, {
        cwd: path.join(__dirname, '..'),
        env: { ...process.env, PANEL_DATA_DIR: dir, PANEL_SOCKET: path.join(dir, 'agent.sock'),
          PANEL_PORT: String(port), PANEL_SECURE: '0' },
        stdio: ['ignore', 'pipe', 'pipe']
      })
      for (const output of [child.stdout, child.stderr]) output.on('data', (line) => logs.push(`${label}: ${line}`))
      processes.push(child)
    }

    await waitFor(() => fetch(`${origin}/api/session`).then((res) => res.ok, () => false), 'web started')
    assert.equal((await fetch(`${origin}${menuPath}`)).status, 401)
    assert.equal((await fetch(`${origin}${menuPath}/click`, { method: 'POST' })).status, 401)
    assert.equal((await fetch(`${origin}${menuPath}/close`, { method: 'POST' })).status, 401)
    const login = await fetch(`${origin}/api/login`, {
      method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ password })
    })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const read = (route = menuPath) => fetch(`${origin}${route}`, { headers: { cookie } }).then((res) => res.json())
    const post = (payload, requestOrigin = origin, route = menuPath) => fetch(`${origin}${route}/click`, {
      method: 'POST', headers: { cookie, origin: requestOrigin, 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    })
    await waitFor(async () => client && (await read()).status === 'closed', 'Mineflayer spawned and no menu open')
    assert.deepEqual(await read('/api/bots/offline-bot/menu'), { status: 'offline' })

    open('Chest menu | <Test>')
    update()
    const first = await waitFor(async () => {
      const menu = await read()
      return menu.status === 'ready' && menu
    }, 'chest open and synced')
    assert.equal(first.title, 'Chest menu | <Test>')
    assert.equal(first.containerSlots, 27)
    assert.equal(first.slots.length, 63)
    assert.deepEqual(first.slots[0], { name: 'Lobby selector', count: 1, lore: ['Join the Survival lobby'], id: 'compass' })
    assert.equal(first.slots[1], null)
    assert.equal(first.slots[13].name, 'Diamond')
    assert.equal(first.cursor, null)
    assert.equal((await post({ ...first, slot: 0 }, 'http://elsewhere.invalid')).status, 403)
    assert.equal((await post({ token: first.token, slot: -1 })).status, 400)
    assert.equal((await post({ token: first.token, slot: 63 })).status, 400)
    assert.equal((await post({ token: first.token, slot: 0 }, origin, '/api/bots/offline-bot/menu')).status, 409)
    assert.equal(clicks.length, 0)

    if (process.env.PANEL_TEST_PLAYWRIGHT) {
      const { chromium } = require(process.env.PANEL_TEST_PLAYWRIGHT)
      browser = await chromium.launch()
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
      const pageErrors = []
      page.on('pageerror', (err) => pageErrors.push(err))
      await page.goto(origin)
      await page.getByLabel('Password').fill(password)
      await page.getByRole('button', { name: 'Sign in' }).click()
      await page.getByRole('button', { name: 'Open Chest bot', exact: true }).first().click()
      await page.getByRole('tab', { name: 'Server menu' }).tap()
      const slot = page.getByRole('button', { name: 'Slot 1: Lobby selector', exact: true })
      await slot.waitFor()
      assert.equal(await page.locator('#server-menu-status').textContent(), first.title)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      if (process.env.PANEL_TEST_SCREENSHOT) {
        await page.locator('#bot-tab-menu').screenshot({ path: process.env.PANEL_TEST_SCREENSHOT })
      }
      await slot.tap()
      await page.getByText('Click sent.', { exact: true }).waitFor()
      await page.getByRole('button', { name: 'Slot 1: Compass', exact: true }).waitFor()
      assert.deepEqual(pageErrors, [])
    } else {
      const results = await Promise.all([0, 0].map((slot) => post({ token: first.token, slot })))
      assert.deepEqual(results.map((res) => res.status).sort(), [200, 409])
    }

    await waitFor(() => clicks.length === 1, 'one protocol click')
    const [click] = clicks
    assert.equal(click.windowId, 1)
    assert.equal(click.slot, 0)
    assert.equal(click.mouseButton, 0)
    assert.equal(click.mode, 0)
    assert.equal(click.stateId, 1)
    assert.equal(click.cursorItem.itemId, data.itemsByName.compass.id)
    assert.equal((await post({ token: first.token, slot: 0 })).status, 409)

    const refreshed = await waitFor(async () => {
      const menu = await read()
      return menu.slots?.[0]?.name === 'Compass' && menu
    }, 'authoritative refresh')
    client.write('close_window', { windowId: 1 })
    await waitFor(async () => (await read()).status === 'closed', 'closed window removed')
    assert.equal((await post({ token: refreshed.token, slot: 0 })).status, 409)
    open('Same numeric window ID')
    assert.equal((await read()).status, 'closed')
    update()
    const second = await waitFor(async () => {
      const menu = await read()
      return menu.title === 'Same numeric window ID' && menu
    }, 'reused ID opened')
    assert.notEqual(second.token, refreshed.token)
    assert.equal((await post({ token: refreshed.token, slot: 0 })).status, 409)
    assert.equal((await post({ token: second.token, slot: 13 })).status, 200)
    await waitFor(() => clicks.length === 2, 'second protocol click')
    const pickedUp = await waitFor(async () => {
      const menu = await read()
      return menu.cursor?.name === 'Diamond' && menu
    }, 'chest stack moved to cursor')
    assert.equal(pickedUp.slots[13], null)
    client.write('set_cursor_item', { contents: empty })
    await waitFor(async () => (await read()).cursor === null, 'server corrected cursor')
    assert.equal((await post({ token: pickedUp.token, slot: 0 })).status, 409)
    client.write('close_window', { windowId: 1 })
    await waitFor(async () => (await read()).status === 'closed', 'closed before initial cursor checks')

    open('Open before contents')
    client.write('set_cursor_item', { contents: apples })
    update(contents(), diamonds)
    const openFirst = await waitFor(async () => {
      const menu = await read()
      return menu.title === 'Open before contents' && menu
    }, 'open-first contents synced')
    assert.deepEqual(openFirst.cursor, { name: 'Diamond', count: 4, lore: [], id: 'diamond' })
    client.write('close_window', { windowId: 1 })
    await waitFor(async () => (await read()).status === 'closed', 'closed before contents-first sync')

    update(contents(), diamonds)
    open('Contents before open')
    const contentsFirst = await waitFor(async () => {
      const menu = await read()
      return menu.title === 'Contents before open' && menu
    }, 'buffered contents synced')
    assert.deepEqual(contentsFirst.cursor, { name: 'Diamond', count: 4, lore: [], id: 'diamond' })
    assert.equal((await post({ token: contentsFirst.token, slot: 1 })).status, 200)
    const placement = await waitFor(() => clicks[2], 'click used the initial carried stack')
    assert.equal(placement.cursorItem.itemCount, 0)
    assert.equal(placement.changedSlots[0].location, 1)
    assert.equal(placement.changedSlots[0].item.itemCount, 4)
    await waitFor(async () => (await read()).slots?.[1]?.name === 'Diamond', 'server acknowledged the placement with contents')
    client.write('close_window', { windowId: 1 })
    await waitFor(async () => (await read()).status === 'closed', 'closed before pre-ready correction')

    update(contents(), diamonds)
    client.write('set_cursor_item', { contents: apples })
    open('Corrected before ready')
    const corrected = await waitFor(async () => {
      const menu = await read()
      return menu.title === 'Corrected before ready' && menu
    }, 'pre-ready cursor correction synced')
    assert.deepEqual(corrected.cursor, { name: 'Apple', count: 2, lore: [], id: 'apple' })

    open('Unsupported anvil', 8)
    await waitFor(async () => (await read()).status === 'unsupported-window', 'unsupported replacement hides the old menu')
    assert.equal((await post({ token: pickedUp.token, slot: 0 })).status, 409)
    assert.deepEqual(errors, [])
    assert.equal(clicks.length, 3)
    console.log('server menu: real Java 1.21.8 chest open, click and stale-view checks passed')
  } catch (error) {
    console.error(logs.join(''), errors)
    throw error
  } finally {
    if (browser) await browser.close()
    for (const child of processes) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit')
        child.kill('SIGTERM')
        const timer = setTimeout(() => child.kill('SIGKILL'), 3000)
        await exited
        clearTimeout(timer)
      }
    }
    server.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1 })
