'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { blockCountsNear } = require('../agent/world-blocks')

function fixture(states = {}) {
  // A small cube of world: the given relative positions hold a state id, and
  // everything else is air.
  const byState = { 0: { name: 'air' }, 1: { name: 'stone' }, 2: { name: 'oak_planks' }, 3: { name: 'cave_air' } }
  const position = { x: 10.4, y: 64, z: -3.6 }
  const world = {
    getBlockStateId({ x, y, z }) {
      const key = `${x},${y},${z}`
      return Object.hasOwn(states, key) ? states[key] : 0
    }
  }
  return { bot: { entity: { position }, world, registry: { blocksByStateId: byState } }, position }
}

test('block names around the bot are counted, air left out', () => {
  const { bot } = fixture({ '10,64,-4': 1, '11,64,-4': 1, '12,65,-3': 2, '9,64,-4': 3 })
  const result = blockCountsNear(bot, 2)
  assert.deepEqual(result.center, { x: 10, y: 64, z: -4 })
  assert.equal(result.radius, 2)
  assert.deepEqual(result.blocks, [{ name: 'stone', count: 2 }, { name: 'oak_planks', count: 1 }])
  assert.equal(result.total, 3)
})

test('the radius is clamped and a bot without a world is refused', () => {
  const { bot } = fixture()
  assert.equal(blockCountsNear(bot, 999).radius, 16)
  assert.equal(blockCountsNear(bot, 0).radius, 8)
  assert.equal(blockCountsNear({ entity: { position: { x: 0, y: 0, z: 0 } }, world: null, registry: {} }, 4), null)
  assert.equal(blockCountsNear(null, 4), null)
})
