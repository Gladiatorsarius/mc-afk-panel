'use strict'

const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const { AutomationManager } = require('../agent/automations')
const { botOperand } = require('../agent/mineflayer-automation')

class Client extends EventEmitter {
  constructor() {
    super()
    this.username = 'FakeBot'
    this.entity = { id: 1, position: new Vec3(0, 64, 0) }
    this.health = 20
    this.food = 20
    this.oxygenLevel = 300
    this.time = { time: 0 }
  }
}

function fixture() {
  const state = { automations: [], bots: [{ id: 'bot', name: 'Bot', variables: {}, automationAttachments: [] }] }
  const client = new Client()
  let id = 0
  const manager = new AutomationManager({
    state,
    save() {}, saveNow() {}, changed() {}, log() {}, emit() {}, logBot() {},
    newId: () => `id${++id}`,
    joinDelay: () => 0,
    command: () => ['bot'], reconnect() {}, stop() {}
  })
  manager.attach(state.bots[0], client)
  return { state, client, manager, session: manager.sessions.get('bot') }
}

async function waitFor(check, message, timeout = 2000) {
  const end = Date.now() + timeout
  while (!check()) {
    if (Date.now() > end) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function main() {
  const { state, client, manager, session } = fixture()
  const bot = state.bots[0]
  const managers = [manager]
  try {
    const add = (type, config = {}) => {
      const automation = manager.createAutomation({
        name: type,
        trigger: { type, config },
        nodes: [{ id: 'log', kind: 'action', action: 'log', config: { text: type } }]
      })
      manager.attachAutomation(bot, automation, true)
      return automation
    }
    const count = (type) => manager.listRuns(bot).filter((run) => run.trigger.type === type).length

    add('threshold', { metric: 'health', comparison: 'below', value: 5 })
    client.health = 4
    client.emit('health')
    client.emit('health')
    await waitFor(() => count('threshold') === 1, 'threshold crossing did not trigger once')
    client.health = 10
    client.emit('health')
    client.health = 4
    client.emit('health')
    await waitFor(() => count('threshold') === 2, 'threshold did not re-arm')

    add('area', { event: 'enter', x: 0, y: 64, z: 0, radius: 5 })
    add('area', { event: 'leave', x: 0, y: 64, z: 0, radius: 5 })
    client.emit('move')
    client.entity.position = new Vec3(10, 64, 0)
    client.emit('move')
    await waitFor(() => count('area') === 1, 'leaving area did not trigger')
    assert.equal(manager.listRuns(bot).find((run) => run.trigger.type === 'area').trigger.event, 'leave')
    client.entity.position = new Vec3(0, 64, 0)
    client.emit('move')
    await waitFor(() => count('area') === 2, 'entering area did not trigger')

    add('minecraft_time', { timeOfDay: 100 })
    manager.tick(bot, client)
    client.time.time = 100
    manager.tick(bot, client)
    await waitFor(() => count('minecraft_time') === 1, 'Minecraft time crossing did not trigger')
    client.time.time = 101
    manager.tick(bot, client)
    assert.equal(count('minecraft_time'), 1)

    const interval = add('interval', { intervalMs: 1000 })
    manager.tick(bot, client)
    assert.equal(count('interval'), 0)
    session.intervals.set(interval.id, 0)
    manager.tick(bot, client)
    await waitFor(() => count('interval') === 1, 'interval did not trigger')
    manager.attachAutomation(bot, interval, false)
    assert.equal(session.intervals.has(interval.id), false)

    const sound = add('sound', { sound: 'minecraft:click', maxDistance: 5, cooldownMs: 1000, volumeMin: 0.5, pitchMax: 2 })
    client.entity.position = new Vec3(0, 64, 0)
    client.emit('soundEffectHeard', 'minecraft:click', new Vec3(1, 64, 0), 1, 1)
    client.emit('hardcodedSoundEffectHeard', 0, 'master', new Vec3(1, 64, 0), 1, 1)
    await waitFor(() => count('sound') === 1, 'named sound did not trigger exactly once')
    client.emit('soundEffectHeard', 'minecraft:click', new Vec3(1, 64, 0), 1, 1)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(count('sound'), 1, 'sound cooldown was not applied')
    session.cooldowns.set(sound.id, 0)
    client.emit('soundEffectHeard', 'minecraft:click', new Vec3(20, 64, 0), 1, 1)
    assert.equal(count('sound'), 1, 'sound distance filter failed')

    add('sound', { sound: '42', category: 'master', maxDistance: 5, cooldownMs: 0 })
    await new Promise((resolve) => setImmediate(resolve))
    client.emit('hardcodedSoundEffectHeard', 42, 'master', new Vec3(1, 64, 0), 1, 1)
    await waitFor(() => count('sound') === 2, 'hardcoded sound did not trigger')

    add('chat_message', { channel: 'whisper' })
    client.emit('whisper', 'FakeBot', 'own message')
    client.emit('whisper', 'Steve', 'hello')
    await waitFor(() => count('chat_message') === 1, 'own whisper filtering failed')

    const capture = manager.createAutomation({
      name: 'capture',
      trigger: { type: 'chat_message', config: { channel: 'whisper', senders: ['Steve'], capturePrefix: '!say ', captureVariable: 'message' } },
      nodes: [{ id: 'log', kind: 'action', action: 'log', config: { text: '{run.message} {trigger.sender}' } }]
    })
    manager.attachAutomation(bot, capture, true)
    client.emit('whisper', 'Mallory', '!say no')
    client.emit('whisper', 'Steve', '!say home')
    await waitFor(() => manager.listRuns(bot).some((run) => run.automationId === capture.id && run.status === 'succeeded'), 'chat capture did not run')
    const captured = manager.listRuns(bot).find((run) => run.automationId === capture.id)
    assert.ok(captured.steps.some((step) => step.message === 'Log: home Steve'))
    assert.equal(manager.listRuns(bot).filter((run) => run.automationId === capture.id).length, 1, 'sender filter allowed another user')
    client.emit('whisper', 'Steve', 'no capture prefix')
    await waitFor(() => manager.listRuns(bot).some((run) => run.automationId === capture.id && run.status === 'failed'), 'missing capture did not produce a visible run error')

    add('item_collected', { item: 'stone' })
    client.emit('playerCollect', { id: 99 }, { id: 2, item: { name: 'stone', count: 1 } })
    assert.equal(count('item_collected'), 0)
    client.emit('playerCollect', client.entity, { id: 2, item: { name: 'stone', count: 1 } })
    await waitFor(() => count('item_collected') === 1, 'self item collection did not trigger')

    const inventoryClient = {
      quickBarSlot: 4,
      heldItem: { name: 'stone' },
      registry: { itemsByName: { stone: { name: 'stone', type: 1, stackSize: 64 } } },
      inventory: {
        inventoryStart: 0,
        inventoryEnd: 3,
        slots: [null, { name: 'stone', count: 10, stackSize: 64 }, { name: 'stone', count: 64, stackSize: 64 }],
        emptySlotCount: () => 1,
        items() { return this.slots.filter(Boolean) }
      }
    }
    assert.equal(botOperand(inventoryClient, 'inventory.count', 'stone'), 74)
    assert.equal(botOperand(inventoryClient, 'inventory.freeSlots'), 1)
    assert.equal(botOperand(inventoryClient, 'inventory.freeCapacity', 'stone'), 118)
    assert.equal(botOperand(inventoryClient, 'quickBarSlot'), 4)
    assert.equal(botOperand(inventoryClient, 'heldItem'), 'stone')

    console.log('automation sound, threshold, area, time, interval, chat, collection, and inventory tests passed')
  } finally {
    for (const item of managers) item.shutdown()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
