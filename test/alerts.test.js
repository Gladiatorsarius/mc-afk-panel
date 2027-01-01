'use strict'

const assert = require('node:assert/strict')
const { durabilityPercent, evaluate, transitions } = require('../agent/alerts')

function slots(filled = 0, extra = {}) {
  const list = new Array(46).fill(null)
  for (let index = 0; index < filled; index++) {
    const slot = 9 + index
    list[slot] = { name: `Stone ${index}`, count: 1, id: 'stone' }
  }
  for (const [slot, entry] of Object.entries(extra)) list[Number(slot)] = entry
  return list
}

// A snapshot that has not loaded yet must never raise an alert.
assert.deepEqual(evaluate({ status: 'loading' }), { status: 'loading', inventoryFull: false, freeSlots: null, lowDurability: [] })
assert.deepEqual(evaluate({ status: 'unsupported' }).lowDurability, [])
assert.equal(evaluate(undefined).status, 'unknown')

// 36 main slots are 9..44; 36 filled means no free slot left.
const full = evaluate({ status: 'ready', slots: slots(36) })
assert.equal(full.freeSlots, 0)
assert.equal(full.inventoryFull, true)

const oneFree = evaluate({ status: 'ready', slots: slots(35) })
assert.equal(oneFree.freeSlots, 1)
assert.equal(oneFree.inventoryFull, false)

// The hotbar (0..8) and the armour/offhand slots are not part of the count.
const hotbarOnly = slots(0)
hotbarOnly[0] = { name: 'Sword', count: 1, id: 'iron_sword' }
assert.equal(evaluate({ status: 'ready', slots: hotbarOnly }).freeSlots, 36)

// Mineflayer reports damage taken, so remaining durability is max - used.
assert.equal(durabilityPercent({ durability: { used: 0, max: 100 } }), 100)
assert.equal(durabilityPercent({ durability: { used: 92, max: 100 } }), 8)
assert.equal(durabilityPercent({ durability: { used: 200, max: 100 } }), 0)
assert.equal(durabilityPercent({ name: 'Stone' }), null)
assert.equal(durabilityPercent({ durability: { used: 1, max: 0 } }), null)

const low = evaluate({ status: 'ready', slots: slots(1, {
  20: { name: 'Diamond Pickaxe', count: 1, id: 'diamond_pickaxe', durability: { used: 800, max: 1561 } },
  21: { name: 'Iron Axe', count: 1, id: 'iron_axe', durability: { used: 150, max: 250 } },
  22: { name: 'Netherite Sword', count: 1, id: 'netherite_sword', durability: { used: 1900, max: 2031 } }
}) })
assert.deepEqual(low.lowDurability.map((entry) => [entry.slot, entry.name, entry.percent]), [[22, 'Netherite Sword', 6]])

// A custom name wins over the registry name in the alert text.
const renamed = evaluate({ status: 'ready', slots: slots(0, {
  12: { name: 'diamond_pickaxe', customName: 'Mine', count: 1, id: 'diamond_pickaxe', durability: { used: 1500, max: 1561 } }
}) })
assert.equal(renamed.lowDurability[0].name, 'Mine')
assert.equal(renamed.lowDurability[0].id, 'diamond_pickaxe')

// Alerts fire on the transition, not on every tick.
const idle = evaluate({ status: 'ready', slots: slots(2) })
assert.deepEqual(transitions(idle, idle), [])
const firstFull = transitions(idle, full)
assert.deepEqual(firstFull.map((entry) => entry.event), ['inventoryFull'])
assert.deepEqual(firstFull[0].detail, { freeSlots: 0 })
assert.deepEqual(transitions(full, full), [])
assert.deepEqual(transitions(full, idle).map((entry) => entry.event), ['inventorySpace'])
const durabilityEvent = transitions(idle, low)
assert.deepEqual(durabilityEvent.map((entry) => entry.event), ['lowDurability'])
assert.deepEqual(durabilityEvent[0].detail, { name: 'Netherite Sword', id: 'netherite_sword', percent: 6 })
// The same worn tool keeps alerting only once.
assert.deepEqual(transitions(low, low), [])
// A different tool becoming low raises a second alert.
const secondLow = evaluate({ status: 'ready', slots: slots(0, {
  30: { name: 'Iron Pickaxe', count: 1, id: 'iron_pickaxe', durability: { used: 240, max: 250 } }
}) })
assert.deepEqual(transitions(low, secondLow).map((entry) => entry.detail.name), ['Iron Pickaxe'])

console.log('alerts.test.js passed')
