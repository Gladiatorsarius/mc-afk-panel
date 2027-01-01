'use strict'

const assert = require('node:assert/strict')
const { once, EventEmitter } = require('node:events')
const mineflayer = require('mineflayer')
const { VERSION, watchPlayerInventory, clickInventorySlot, returnInventoryCursor } = require('../agent/inventory')

async function createFixture() {
  // Exercise the installed 1.21.8 Mineflayer inventory plugin with decoded
  // packets. The transport is in memory; the viewer cannot generate commands.
  const client = new EventEmitter()
  const outgoing = []
  client.version = VERSION
  client.write = (...args) => outgoing.push(args)
  const bot = mineflayer.createBot({ client, loadInternalPlugins: false, plugins: { inventory: true } })
  const viewerResets = []
  const snapshot = watchPlayerInventory(bot, () => viewerResets.push(true))
  await once(bot, 'inject_allowed')
  const Item = require('prismarine-item')(bot.registry)
  const item = (name, count = 1) => Item.toNotch(name ? new Item(bot.registry.itemsByName[name].id, count) : null)
  function full(windowId, length, indexes) {
    const items = Array.from({ length }, () => item())
    for (const [i, data] of Object.entries(indexes)) items[i] = item(...data)
    client.emit('window_items', { windowId, items, stateId: 1, carriedItem: item('diamond', 64) })
  }
  function set(windowId, slot, ...stack) {
    client.emit('set_slot', { windowId, slot, item: item(...stack), stateId: 2 })
  }
  function cursor(...stack) {
    client.emit('set_cursor_item', { contents: item(...stack) })
  }
  return { bot, client, outgoing, viewerResets, snapshot, full, set, cursor, item }
}

// A click reaches the wire as a window_click packet; drop the carried item so
// the comparison only shows what the click itself carried.
function clicks(outgoing) {
  return outgoing.filter(([name]) => name === 'window_click').map(([, packet]) => packet)
}

async function main() {
  const { bot, client, outgoing, viewerResets, snapshot, full, set, cursor } = await createFixture()
  assert.deepEqual(snapshot(), { status: 'loading' })
  full(0, 46, { 0: ['oak_planks', 4], 1: ['oak_log'], 5: ['iron_helmet'], 8: ['iron_boots'], 9: ['cobblestone', 64], 36: ['iron_pickaxe'], 45: ['shield'] })
  client.emit('held_item_slot', { slot: 2 })
  let data = snapshot()
  assert.equal(data.status, 'ready')
  assert.equal(data.slots.length, 46)
  assert.equal(data.slots.filter(Boolean).length, 7)
  assert.equal(data.selectedHotbar, 2)
  assert.match(data.token, /^[a-f0-9]{24}:\d{1,16}$/)
  assert.deepEqual(data.slots[0], { name: 'Oak Planks', count: 4, id: 'oak_planks' })
  assert.deepEqual(data.slots[1], { name: 'Oak Log', count: 1, id: 'oak_log' })
  assert.deepEqual(data.slots[5], { name: 'Iron Helmet', count: 1, id: 'iron_helmet' })
  assert.deepEqual(data.slots[8], { name: 'Iron Boots', count: 1, id: 'iron_boots' })
  assert.deepEqual(data.slots[9], { name: 'Cobblestone', count: 64, id: 'cobblestone' })
  assert.deepEqual(data.slots[36], { name: 'Iron Pickaxe', count: 1, id: 'iron_pickaxe' })
  assert.deepEqual(data.slots[45], { name: 'Shield', count: 1, id: 'shield' })
  // The full contents packet carries the cursor stack too.
  assert.deepEqual(data.cursor, { name: 'Diamond', count: 64, id: 'diamond' })
  cursor()
  assert.equal(snapshot().cursor, null)

  // The token is stable while nothing moves and retires on every change.
  const stable = snapshot().token
  assert.equal(snapshot().token, stable)
  set(0, 10, 'dirt', 2)
  const moved = snapshot().token
  assert.notEqual(moved, stable)
  assert.equal(snapshot().token, moved)

  // Generic 9x3 chest. Slots 0-26 are chest slots and must never leak into the
  // projection. Until the full menu sync, its preallocated empty slots are stale.
  const beforeMenu = snapshot().slots
  client.emit('open_window', { windowId: 4, inventoryType: 2, windowTitle: { type: 'string', value: 'Test chest' } })
  assert.deepEqual(snapshot().slots, beforeMenu)
  const window = bot.currentWindow
  const baseline = window.listenerCount('updateSlot')
  full(4, 63, { 0: ['diamond', 64], 26: ['gold_ingot', 27], 27: ['bread', 3], 54: ['iron_pickaxe'] })
  assert.equal(window.listenerCount('updateSlot'), baseline + 1)
  assert.deepEqual(snapshot().slots[9], { name: 'Bread', count: 3, id: 'bread' })
  assert.deepEqual(snapshot().slots[36], { name: 'Iron Pickaxe', count: 1, id: 'iron_pickaxe' })
  assert.deepEqual(snapshot().slots[45], { name: 'Shield', count: 1, id: 'shield' })
  assert.ok(!snapshot().slots.some((stack) => ['Diamond', 'Gold Ingot'].includes(stack?.name)))
  set(4, 1, 'gold_ingot', 2)
  set(4, 27, 'bread', 5)
  set(4, 62, 'torch', 16)
  assert.deepEqual(snapshot().slots[9], { name: 'Bread', count: 5, id: 'bread' })
  assert.deepEqual(snapshot().slots[44], { name: 'Torch', count: 16, id: 'torch' })
  client.emit('close_window', { windowId: 4 })
  assert.equal(window.listenerCount('updateSlot'), baseline)
  window.updateSlot(27, null)
  assert.deepEqual(snapshot().slots[9], { name: 'Bread', count: 5, id: 'bread' })
  set(0, 9)
  assert.equal(snapshot().slots[9], null)

  const beforeRead = outgoing.length
  for (let i = 0; i < 10; i++) snapshot()
  assert.equal(outgoing.length, beforeRead, 'viewer emitted Minecraft traffic')

  // A dimension transfer without a new inventory packet retains known player
  // slots. A death really does invalidate the view until the replacement sync.
  const beforeTransfer = snapshot()
  bot.emit('respawn')
  assert.deepEqual(snapshot(), beforeTransfer)
  assert.equal(viewerResets.length, 0)
  bot.emit('death')
  assert.equal(snapshot().status, 'loading')
  assert.equal(viewerResets.length, 1)
  bot.emit('respawn')
  assert.equal(snapshot().status, 'loading')
  full(0, 46, { 9: ['stone', 3] })
  assert.deepEqual(snapshot().slots[9], { name: 'Stone', count: 3, id: 'stone' })
  assert.equal(snapshot().slots[45], null)
  bot.emit('login')
  assert.equal(snapshot().status, 'loading')
  assert.equal(viewerResets.length, 2)
  full(0, 46, {})
  assert.equal(snapshot().status, 'ready')

  // ---- clicking ----------------------------------------------------------
  const runtime = { status: 'online', bot, scriptRun: null, scriptReservation: null, manualMenuClick: null, manualInventoryClick: null }
  const click = (body, options) => clickInventorySlot(runtime, body, { confirmMs: 50, holdMs: 60, ...options })

  assert.equal((await click({ token: snapshot().token, slot: 46 })).status, 400, 'slot past the inventory was accepted')
  assert.equal((await click({ token: snapshot().token, slot: -1 })).status, 400)
  assert.equal((await click({ token: 'nope', slot: 9 })).status, 400)
  assert.equal((await click({ token: snapshot().token, slot: 9, button: 2 })).status, 400)
  assert.equal((await click({ token: 'ffffffffffffffffffffffff:1', slot: 9 })).status, 409, 'stale token was accepted')
  assert.equal((await clickInventorySlot({ status: 'offline', bot: null }, { token: snapshot().token, slot: 9 })).status, 409)

  const token = snapshot().token
  assert.equal((await click({ token, slot: 36 })).status, 200)
  const sent = clicks(outgoing).at(-1)
  assert.equal(sent.windowId, 0)
  assert.equal(sent.slot, 36)
  assert.equal(sent.mouseButton, 0)
  assert.equal(sent.mode, 0)
  assert.ok(Number.isInteger(sent.stateId) && sent.stateId >= 0, 'the click did not carry a window state id')
  // The view is consumed by the click, so the same token cannot click twice.
  assert.equal((await click({ token, slot: 37 })).status, 409, 'a consumed token was accepted twice')

  const rightClickToken = snapshot().token
  assert.equal((await click({ token: rightClickToken, slot: 9, button: 1 })).status, 200)
  assert.equal(clicks(outgoing).at(-1).mouseButton, 1)

  // A menu click or a script run owns the bot; inventory clicks wait.
  runtime.manualMenuClick = bot
  assert.equal((await click({ token: snapshot().token, slot: 9 })).status, 409)
  runtime.manualMenuClick = null
  runtime.scriptRun = { id: 'run' }
  assert.equal((await click({ token: snapshot().token, slot: 9 })).status, 409)
  runtime.scriptRun = null

  // An open server menu is the menu view's business, not the player inventory's.
  client.emit('open_window', { windowId: 5, inventoryType: 2, windowTitle: { type: 'string', value: 'Test chest' } })
  full(5, 63, {})
  assert.equal((await click({ token: snapshot().token, slot: 9 })).status, 409)
  client.emit('close_window', { windowId: 5 })
  full(0, 46, { 9: ['stone', 3] })

  // A click the server never answers (an empty crafting slot) returns anyway,
  // and the bot stays busy only until the click settles or the hold expires.
  const slowToken = snapshot().token
  const started = Date.now()
  assert.equal((await click({ token: slowToken, slot: 1 })).status, 200)
  assert.ok(Date.now() - started < 2000, 'an unanswered click held the request open')
  assert.equal(runtime.manualInventoryClick, bot, 'the unanswered click did not keep the bot busy')
  assert.equal((await click({ token: snapshot().token, slot: 9 })).status, 409)
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(runtime.manualInventoryClick, null, 'the unanswered click never released the bot')
  // The crafting-result resync the server would send ends the pending wait.
  set(0, 0, 'oak_planks', 4)

  // ---- putting a held stack back ----------------------------------------
  full(0, 46, { 9: ['cobblestone', 64], 10: ['cobblestone', 3], 11: ['stone', 1] })
  cursor()
  assert.equal((await returnInventoryCursor(runtime, { token: snapshot().token })).status, 409, 'return ran with an empty cursor')
  cursor('cobblestone', 20)
  const heldToken = snapshot().token
  assert.deepEqual(snapshot().cursor, { name: 'Cobblestone', count: 20, id: 'cobblestone' })
  assert.equal((await returnInventoryCursor(runtime, { token: heldToken }, { confirmMs: 50, holdMs: 60 })).status, 200)
  assert.equal(clicks(outgoing).at(-1).slot, 10, 'the held stack did not merge into the partial stack')
  cursor('dirt', 5)
  assert.equal((await returnInventoryCursor(runtime, { token: snapshot().token }, { confirmMs: 50, holdMs: 60 })).status, 200)
  assert.equal(clicks(outgoing).at(-1).slot, 12, 'the held stack did not go to the first empty slot')

  const packed = {}
  for (let index = 9; index < 45; index++) packed[index] = ['stone', 64]
  full(0, 46, packed)
  cursor('dirt', 5)
  assert.equal((await returnInventoryCursor(runtime, { token: snapshot().token }, { confirmMs: 50, holdMs: 60 })).status, 409, 'a full inventory accepted a held stack')

  // ---- isolation and teardown -------------------------------------------
  const other = await createFixture()
  assert.equal(other.snapshot().status, 'loading')
  other.full(0, 46, { 9: ['lapis_lazuli', 3] })
  assert.deepEqual(other.snapshot().slots[9], { name: 'Lapis Lazuli', count: 3, id: 'lapis_lazuli' })
  assert.deepEqual(snapshot().slots[9], { name: 'Stone', count: 64, id: 'stone' })
  assert.notEqual(other.snapshot().token, snapshot().token, 'two bots shared an inventory token')
  client.emit('end')
  assert.equal(snapshot().status, 'loading')
  other.bot.version = '26.1.2'
  assert.deepEqual(other.snapshot(), { status: 'unsupported' })
  assert.equal((await clickInventorySlot({ status: 'online', bot: other.bot }, { token: 'ffffffffffffffffffffffff:1', slot: 9 })).status, 409)
  console.log('inventory tests passed; all 46 slots, first sync, held selection, open and closed chest, token-bound clicks, held-stack return, bot isolation, disconnect, and version guard')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
