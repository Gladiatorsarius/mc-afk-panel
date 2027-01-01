'use strict'

const assert = require('node:assert/strict')
const { once, EventEmitter } = require('node:events')
const mineflayer = require('mineflayer')
const { VERSION, watchPlayerInventory } = require('../agent/inventory')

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
  return { bot, client, outgoing, viewerResets, snapshot, full, set }
}

async function main() {
  const { bot, client, outgoing, viewerResets, snapshot, full, set } = await createFixture()
  // Items with a maximum durability carry the damage taken so the panel can
  // warn before a tool breaks.
  const dur = (name) => ({ used: 0, max: bot.registry.itemsByName[name].maxDurability })
  assert.deepEqual(snapshot(), { status: 'loading' })
  full(0, 46, { 0: ['oak_planks', 4], 1: ['oak_log'], 5: ['iron_helmet'], 8: ['iron_boots'], 9: ['cobblestone', 64], 36: ['iron_pickaxe'], 45: ['shield'] })
  client.emit('held_item_slot', { slot: 2 })
  let data = snapshot()
  assert.equal(data.status, 'ready')
  assert.equal(data.slots.length, 46)
  assert.equal(data.slots.filter(Boolean).length, 7)
  assert.equal(data.selectedHotbar, 2)
  assert.deepEqual(data.slots[0], { name: 'Oak Planks', count: 4, id: 'oak_planks' })
  assert.deepEqual(data.slots[1], { name: 'Oak Log', count: 1, id: 'oak_log' })
  assert.deepEqual(data.slots[5], { name: 'Iron Helmet', count: 1, id: 'iron_helmet', durability: dur('iron_helmet') })
  assert.deepEqual(data.slots[8], { name: 'Iron Boots', count: 1, id: 'iron_boots', durability: dur('iron_boots') })
  assert.deepEqual(data.slots[9], { name: 'Cobblestone', count: 64, id: 'cobblestone' })
  assert.deepEqual(data.slots[36], { name: 'Iron Pickaxe', count: 1, id: 'iron_pickaxe', durability: dur('iron_pickaxe') })
  assert.deepEqual(data.slots[45], { name: 'Shield', count: 1, id: 'shield', durability: dur('shield') })

  // Generic 9x3 chest. Slots 0-26 are chest slots and must never leak into the
  // projection. Until the full menu sync, its preallocated empty slots are stale.
  client.emit('open_window', { windowId: 4, inventoryType: 2, windowTitle: { type: 'string', value: 'Test chest' } })
  assert.deepEqual(snapshot(), data)
  const window = bot.currentWindow
  const baseline = window.listenerCount('updateSlot')
  full(4, 63, { 0: ['diamond', 64], 26: ['gold_ingot', 27], 27: ['bread', 3], 54: ['iron_pickaxe'] })
  assert.equal(window.listenerCount('updateSlot'), baseline + 1)
  assert.deepEqual(snapshot().slots[9], { name: 'Bread', count: 3, id: 'bread' })
  assert.deepEqual(snapshot().slots[36], { name: 'Iron Pickaxe', count: 1, id: 'iron_pickaxe', durability: dur('iron_pickaxe') })
  assert.deepEqual(snapshot().slots[45], { name: 'Shield', count: 1, id: 'shield', durability: dur('shield') })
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
  assert.deepEqual(snapshot(), { status: 'loading' })
  assert.equal(viewerResets.length, 1)
  bot.emit('respawn')
  assert.deepEqual(snapshot(), { status: 'loading' })
  full(0, 46, { 9: ['stone', 3] })
  assert.deepEqual(snapshot().slots[9], { name: 'Stone', count: 3, id: 'stone' })
  assert.equal(snapshot().slots[45], null)
  bot.emit('login')
  assert.deepEqual(snapshot(), { status: 'loading' })
  assert.equal(viewerResets.length, 2)
  full(0, 46, {})
  assert.equal(snapshot().status, 'ready')
  const other = await createFixture()
  assert.deepEqual(other.snapshot(), { status: 'loading' })
  other.full(0, 46, { 9: ['lapis_lazuli', 3] })
  assert.deepEqual(other.snapshot().slots[9], { name: 'Lapis Lazuli', count: 3, id: 'lapis_lazuli' })
  assert.equal(snapshot().slots[9], null)
  client.emit('end')
  assert.deepEqual(snapshot(), { status: 'loading' })
  other.bot.version = '26.1.2'
  assert.deepEqual(other.snapshot(), { status: 'unsupported' })
  console.log('inventory tests passed; all 46 slots, first sync, held selection, open and closed chest, bot isolation, disconnect, and version guard')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
