'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { describeItem, collectItems, MAX_ITEMS } = require('../agent/item-detail')

test('a custom item keeps the fields the inventory summary throws away', () => {
  const item = {
    name: 'minecraft:paper',
    displayName: 'Monster Spawner',
    count: 1,
    customName: '{"text":"Monster Spawner"}',
    lore: ['{"text":"Place to spawn mobs"}'],
    customModelData: 1001,
    components: { 'minecraft:custom_model_data': { floats: [1001] } },
    nbt: { type: 'compound', name: '', value: { CustomModelData: { type: 'int', value: 1001 } } },
    enchants: [{ name: 'unbreaking', lvl: 1 }]
  }
  const described = describeItem(item)
  assert.equal(described.name, 'minecraft:paper')
  assert.equal(described.displayName, 'Monster Spawner')
  assert.equal(described.customName, '{"text":"Monster Spawner"}')
  assert.deepEqual(described.lore, ['{"text":"Place to spawn mobs"}'])
  assert.equal(described.customModelData, 1001)
  assert.deepEqual(described.components, { 'minecraft:custom_model_data': { floats: [1001] } })
  assert.equal(described.nbt.value.CustomModelData.value, 1001)
})

test('an empty slot and a nameless item describe nothing', () => {
  assert.equal(describeItem(null), null)
  assert.equal(describeItem(undefined), null)
  assert.equal(describeItem({ count: 3 }), null)
  assert.equal(describeItem({ name: '', count: 1 }), null)
})

test('an oversized blob is cut to a readable length instead of filling the response', () => {
  const huge = { value: { blob: { type: 'string', value: 'x'.repeat(20000) } } }
  const described = describeItem({ name: 'minecraft:paper', count: 1, nbt: huge })
  assert.equal(typeof described.nbt, 'string')
  assert.equal(described.nbt.length, 8000)
})

test('items come back by window and slot, empty slots skipped', () => {
  const client = {
    inventory: { slots: [null, { name: 'minecraft:paper', count: 2 }, null] },
    currentWindow: { id: 3, slots: [{ name: 'minecraft:stone', count: 64 }] }
  }
  const result = collectItems(client)
  assert.equal(result.truncated, false)
  assert.deepEqual(result.items.map(entry => [entry.window, entry.slot, entry.name]), [
    [0, 1, 'minecraft:paper'],
    [3, 0, 'minecraft:stone']
  ])
})

test('a window that is not open contributes nothing, and the list is capped', () => {
  const slots = Array.from({ length: MAX_ITEMS + 5 }, () => ({ name: 'minecraft:paper', count: 1 }))
  const result = collectItems({ inventory: { slots }, currentWindow: { id: 0, slots } })
  assert.equal(result.items.length, MAX_ITEMS)
  assert.equal(result.truncated, true)
})
