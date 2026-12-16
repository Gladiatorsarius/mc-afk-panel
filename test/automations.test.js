'use strict'

const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const { AutomationManager } = require('../agent/automations')
const webhooks = require('../agent/webhooks')

class FakeClient extends EventEmitter {
  constructor() {
    super()
    this.username = 'FakeBot'
    this.entity = { id: 0, position: new Vec3(0, 64, 0) }
    this.spawnPoint = new Vec3(0, 64, 0)
    this.health = 10
    this.food = 20
    this.foodSaturation = 5
    this.oxygenLevel = 300
    this.quickBarSlot = 0
    this.heldItem = null
    this.inventory = {
      inventoryStart: 0,
      inventoryEnd: 3,
      slots: [null, { name: 'stone', type: 1, count: 10, stackSize: 64 }, null],
      items() { return this.slots.filter(Boolean) },
      emptySlotCount() { return this.slots.filter((slot) => !slot).length }
    }
    this.registry = { itemsByName: { stone: { name: 'stone', type: 1, stackSize: 64 } } }
    this.time = { time: 0 }
    this.physicsEnabled = false
    this.chats = []
    this.whispers = []
    this.controlClears = 0
    this.calls = []
    this.ended = false
  }
  chat(text) { this.chats.push(text) }
  whisper(target, text) { this.whispers.push([target, text]) }
  setControlState() {}
  clearControlStates() { this.controlClears += 1 }
  setQuickBarSlot(slot) { this.quickBarSlot = slot }
  look() { this.calls.push('look') }
  lookAt() { this.calls.push('lookAt') }
  blockAt() { return { name: 'stone', position: new Vec3(0, 64, 0) } }
  nearestEntity() { return { id: 2, name: 'zombie', position: new Vec3(1, 64, 1) } }
  dig() { this.calls.push('dig'); return Promise.resolve() }
  stopDigging() { this.calls.push('stopDigging') }
  placeBlock() { this.calls.push('place'); return Promise.resolve() }
  attack() { this.calls.push('attack') }
  consume() { this.calls.push('consume'); return Promise.resolve() }
  fish() { this.calls.push('fish'); return Promise.resolve() }
  deactivateItem() { this.calls.push('deactivateItem') }
  end() {
    if (this.ended) return
    this.ended = true
    this.emit('end', 'fake end')
  }
  quit() { this.end() }
}

function fixture() {
  const state = {
    settings: {},
    automations: [],
    bots: [{ id: 'bot', name: 'Bot', variables: {}, automationAttachments: [] }]
  }
  const client = new FakeClient()
  const events = []
  let saves = 0
  let id = 0
  const manager = new AutomationManager({
    state,
    save() {},
    saveNow() { saves += 1 },
    changed() {},
    log() {},
    emit(type, data) { events.push({ type, data }) },
    logBot() {},
    newId: () => `id${++id}`,
    joinDelay: () => 0,
    command(bot, text) {
      client.chats.push(text)
      if (manager.onCommand) manager.onCommand(text)
      return [bot.id]
    },
    reconnect() { manager.reconnects = (manager.reconnects || 0) + 1 },
    stop() { manager.stops = (manager.stops || 0) + 1 }
  })
  manager.attach(state.bots[0], client)
  const session = manager.sessions.get('bot')
  return { state, client, manager, session, events, getSaves: () => saves }
}

function definition(trigger, nodes, name = 'Automation') {
  return { name, trigger, nodes }
}

function action(id, name, config = {}) {
  return { id, kind: 'action', action: name, config }
}

async function waitFor(check, message, timeout = 3000) {
  const deadline = Date.now() + timeout
  while (!check()) {
    if (Date.now() > deadline) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function finished(manager, id) {
  await waitFor(() => manager.listRuns({ id: 'bot' }).some((run) => run.id === id && run.status !== 'running'), `run ${id} did not finish`)
  return manager.listRuns({ id: 'bot' }).find((run) => run.id === id)
}

async function main() {
  const originalWebhook = webhooks.send
  const managers = []
  try {
    {
      const { state, manager } = fixture()
      managers.push(manager)
      const bot = state.bots[0]
      const automation = manager.createAutomation(definition({ type: 'run', config: {} }, [
        { id: 'repeat', kind: 'repeat', config: { count: 2, delayMs: 30 }, body: [action('log', 'log', { text: 'old' })] }
      ]))
      manager.attachAutomation(bot, automation, true)
      const first = manager.manualRun(bot, automation)
      await waitFor(() => manager.active.get(first.id).steps.some((step) => step.message === 'Log: old'), 'first snapshot did not start')
      manager.updateAutomation(automation, definition({ type: 'run', config: {} }, [
        { id: 'repeat', kind: 'repeat', config: { count: 2, delayMs: 1 }, body: [action('log', 'log', { text: 'new' })] }
      ]))
      const second = manager.manualRun(bot, automation)
      const firstResult = await finished(manager, first.id)
      const secondResult = await finished(manager, second.id)
      assert.deepEqual(firstResult.steps.filter((step) => step.message.startsWith('Log:')).map((step) => step.message), ['Log: old', 'Log: old'])
      assert.deepEqual(secondResult.steps.filter((step) => step.message.startsWith('Log:')).map((step) => step.message), ['Log: new', 'Log: new'])
    }

    {
      const { state, client, manager, session } = fixture()
      managers.push(manager)
      const bot = state.bots[0]
      const automation = manager.createAutomation(definition({ type: 'chat_message', config: { channel: 'public' } }, [
        { id: 'toggle', kind: 'toggle', config: { maxIterations: 20, maxDurationMs: 60000, delayMs: 1000 }, body: [action('tick', 'log', { text: 'tick' })] },
        action('after', 'log', { text: 'after' })
      ]))
      manager.attachAutomation(bot, automation, true)
      client.emit('chat', 'Steve', 'start')
      await waitFor(() => manager.toggles.size === 1, 'toggle did not start')
      client.emit('chat', 'FakeBot', 'start')
      assert.equal(manager.toggles.size, 1, 'own chat triggered another run')
      client.emit('chat', 'Steve', 'stop')
      await waitFor(() => manager.toggles.size === 0, 'second activation did not stop toggle')
      await waitFor(() => manager.listRuns(bot).filter((run) => run.status !== 'running').length >= 2, 'toggle runs did not finish')
      const runs = manager.listRuns(bot)
      assert.ok(runs.some((run) => run.status === 'cancelled'))
      assert.ok(runs.some((run) => run.status === 'succeeded'))
      assert.equal(runs.every((run) => run.steps.every((step) => step.message !== 'Log: after')), true, 'second run continued after toggle')

      manager.attachAutomation(bot, automation, true)
      client.emit('chat', 'Steve', 'start')
      await waitFor(() => manager.toggles.size === 1, 'toggle did not restart')
      manager.attachAutomation(bot, automation, false)
      await waitFor(() => manager.toggles.size === 0, 'disable did not clear toggle')
      await waitFor(() => manager.listRuns(bot)[0].status === 'cancelled', 'disable did not cancel the active run')
      assert.ok(manager.listRuns(bot)[0].status === 'cancelled')
      assert.equal(session.waiters.size, 0)
    }

    {
      const { state, client, manager, session, getSaves } = fixture()
      managers.push(manager)
      const bot = state.bots[0]
      bot.variables = { count: 9 }
      let webhookCalls = 0
      webhooks.send = async () => { webhookCalls += 1 }
      const candidate = definition({ type: 'run', config: {} }, [
        action('who', 'set_variable', { scope: 'run', name: 'who', valueType: 'string', value: 'Steve' }),
        action('set', 'set_variable', { scope: 'saved', name: 'count', valueType: 'number', value: '1' }),
        action('increment', 'increment_variable', { scope: 'saved', name: 'count', amount: 2 }),
        action('chat', 'chat', { text: 'hello {run.who}' }),
        action('command', 'command', { command: '/home {run.who}', allowedPrefixes: ['/home '], waitForReply: true, replyTimeoutMs: 50 }),
        action('move', 'move', { control: 'forward', durationMs: 50 }),
        action('webhook', 'webhook', { url: 'http://127.0.0.1:9000/hook', text: 'count {count}' }),
        action('result', 'log', { text: 'reply {run.replyResult}; count {count}' })
      ])
      const saves = getSaves()
      const dry = await manager.dryRun(bot, candidate, { channel: 'panel' })
      assert.equal(dry.status, 'succeeded', dry.error)
      assert.deepEqual(bot.variables, { count: 9 })
      assert.equal(getSaves(), saves)
      assert.deepEqual(client.chats, [])
      assert.equal(client.controlClears, 0)
      assert.equal(webhookCalls, 0)
      assert.equal(session.waiters.size, 0)
      assert.equal(manager.active.size, 0)
      assert.equal(manager.toggles.size, 0)
      assert.ok(dry.steps.some((step) => step.message.includes('Would send command: /home Steve')))
      assert.ok(dry.steps.some((step) => step.message.includes('simulated timeout')))
      assert.ok(dry.steps.some((step) => step.message === 'Would log: reply timeout; count 3'))

      bot.variables.who = 'Steve'
      const deniedDynamic = await manager.dryRun(bot, definition({ type: 'run', config: {} }, [action('command', 'command', { command: '/home {who}' })]), {})
      assert.equal(deniedDynamic.status, 'failed')
      assert.match(deniedDynamic.error, /dynamic command denied/)
      bot.variables.who = 'evil'
      const deniedPrefix = await manager.dryRun(bot, definition({ type: 'run', config: {} }, [action('command', 'command', { command: '/home{who}', allowedPrefixes: ['/home '] })]), {})
      assert.equal(deniedPrefix.status, 'failed')
      assert.match(deniedPrefix.error, /dynamic command denied/)
      const deniedDm = await manager.dryRun(bot, definition({ type: 'chat_message', config: {} }, [action('command', 'command', { command: '/home' })]), { channel: 'whisper', sender: 'Mallory' })
      assert.equal(deniedDm.status, 'failed')
      assert.match(deniedDm.error, /DM-driven command denied/)
      assert.deepEqual(client.chats, [])
    }

    {
      const { state, client, manager, session } = fixture()
      managers.push(manager)
      const bot = state.bots[0]
      const automation = manager.createAutomation(definition({ type: 'run', config: {} }, [
        action('command', 'command', {
          command: '/where', waitForReply: true, replyChannel: 'whisper', replyMatchOperator: 'contains', replyMatchText: 'Location',
          replyStripPrefix: 'Location: ', replyTimeoutMs: 1000
        }),
        action('log', 'log', { text: '{run.replyResult} {run.replyText} {run.replySender}' })
      ]))
      manager.attachAutomation(bot, automation, true)
      manager.onCommand = () => {
        manager.chatEvent(bot, session, 'whisper', 'FakeBot', 'Location: ignored')
        assert.equal(session.waiters.size, 1, 'own message resolved reply')
        manager.chatEvent(bot, session, 'whisper', 'Steve', 'Location: home')
      }
      const started = manager.manualRun(bot, automation)
      const result = await finished(manager, started.id)
      assert.equal(result.status, 'succeeded', result.error)
      assert.ok(result.steps.some((step) => step.message === 'Log: matched home Steve'))
      assert.equal(session.waiters.size, 0)

      manager.updateAutomation(automation, definition({ type: 'run', config: {} }, [
        action('command', 'command', { command: '/where', waitForReply: true, replyTimeoutMs: 120000 })
      ]))
      manager.onCommand = null
      const waiting = manager.manualRun(bot, automation)
      await waitFor(() => session.waiters.size === 1, 'reply listener was not installed')
      manager.cancelRun(bot, waiting.id)
      const cancelled = await finished(manager, waiting.id)
      assert.equal(cancelled.status, 'cancelled')
      assert.equal(session.waiters.size, 0)

      manager.updateAutomation(automation, definition({ type: 'run', config: {} }, [
        action('command', 'command', { command: '/where', waitForReply: true, replyTimeoutMs: 50 }),
        action('log', 'log', { text: '{run.replyResult}' })
      ]))
      const timedOut = manager.manualRun(bot, automation)
      const timeoutResult = await finished(manager, timedOut.id)
      assert.equal(timeoutResult.status, 'succeeded', timeoutResult.error)
      assert.ok(timeoutResult.steps.some((step) => step.message === 'Log: timeout'))
      assert.equal(session.waiters.size, 0)
    }

    {
      const { state, client, manager } = fixture()
      managers.push(manager)
      const bot = state.bots[0]
      const automation = manager.createAutomation(definition({ type: 'run', config: {} }, [
        action('move', 'move', { control: 'forward', durationMs: 50 }),
        action('dig', 'dig', { x: 0, y: 64, z: 0, timeoutMs: 1000 }),
        action('place', 'place', { x: 0, y: 64, z: 0, faceX: 0, faceY: 1, faceZ: 0, timeoutMs: 1000 }),
        action('attack', 'attack', { entity: '', maxDistance: 16 }),
        action('consume', 'consume', { timeoutMs: 1000 }),
        action('fish', 'fish', { timeoutMs: 1000 })
      ]))
      manager.attachAutomation(bot, automation, true)
      const started = manager.manualRun(bot, automation)
      await waitFor(() => client.physicsEnabled === true, 'movement did not enable physics')
      const result = await finished(manager, started.id)
      assert.equal(result.status, 'succeeded', result.error)
      assert.equal(client.physicsEnabled, false)
      assert.equal(client.controlClears, 1)
      assert.deepEqual(client.calls, ['dig', 'place', 'attack', 'consume', 'fish'])
    }

    {
      const { state, client, manager } = fixture()
      managers.push(manager)
      const bot = state.bots[0]
      for (const type of ['bot_joined', 'bot_died', 'post_death_spawn', 'dimension_changed']) {
        const automation = manager.createAutomation(definition({ type, config: {} }, [action('log', 'log', { text: type })]), type)
        manager.attachAutomation(bot, automation, true)
      }
      client.emit('spawn')
      await waitFor(() => manager.listRuns(bot).some((run) => run.trigger.type === 'bot_joined'), 'initial join trigger missing')
      client.emit('death')
      client.emit('respawn')
      client.emit('spawn')
      client.emit('respawn')
      await waitFor(() => ['bot_died', 'post_death_spawn', 'dimension_changed'].every((type) => manager.listRuns(bot).some((run) => run.trigger.type === type)), 'spawn/death classification missing')
      assert.equal(manager.listRuns(bot).filter((run) => run.trigger.type === 'dimension_changed').length, 1)
    }

    webhooks.send = originalWebhook
    console.log('automation snapshots, toggles, dry runs, command security, replies, movement, and lifecycle tests passed')
  } finally {
    webhooks.send = originalWebhook
    for (const manager of managers) manager.shutdown()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
