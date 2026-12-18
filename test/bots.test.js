'use strict'

const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const mineflayer = require('mineflayer')
const auth = require('../agent/auth')
const versions = require('../agent/versions')
const { BotManager } = require('../agent/bots')
const { defaultBotSettings } = require('../agent/bot-settings')

class FakeClient extends EventEmitter {
  constructor(options) {
    super()
    this.options = options
    this.username = 'FakeBot'
    this.physicsEnabled = options.physicsEnabled
    this.chats = []
    this.ended = false
  }

  chat(command) {
    this.chats.push({ command, at: Date.now() })
  }

  look() {}

  quit() { this.end() }

  end() {
    if (this.ended) return
    this.ended = true
    this.emit('end', 'fake connection ended')
  }
}

function fixture(joinCommand = '/login secret') {
  return {
    settings: { staggerMs: 2000 },
    accounts: [{ id: 'account', label: 'Account', needsLogin: false }],
    servers: [{ id: 'server', host: '127.0.0.1', port: 25565, version: '1.20.4', protocol: 765, lastPing: Date.now() }],
    bots: [{ id: 'bot', name: 'Bot', accountId: 'account', serverId: 'server', desiredState: 'stopped', joinCommand, settings: defaultBotSettings() }]
  }
}

function managerFor(state, probes = null) {
  const events = []
  const logs = []
  const manager = new BotManager({
    state,
    saveNow() {},
    save() {},
    changed() {},
    log(line) { logs.push(line) },
    emit(type, data) { events.push({ type, data }) },
    probes
  })
  return { manager, events, logs }
}

async function waitFor(check, message, timeout = 5000) {
  const deadline = Date.now() + timeout
  while (!check()) {
    if (Date.now() > deadline) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function main() {
  const originalCreateBot = mineflayer.createBot
  const originalEnsure = versions.ensureServerVersion
  versions.ensureServerVersion = async (server) => ({ version: server.version, cached: true })
  const managers = []

  try {
    const state = fixture()
    const { manager, logs } = managerFor(state)
    managers.push(manager)
    const clients = []
    mineflayer.createBot = (options) => {
      const client = new FakeClient(options)
      clients.push(client)
      setImmediate(() => client.emit('spawn'))
      return client
    }

    const bot = state.bots[0]
    manager.start(bot)
    manager.tick()
    await waitFor(() => manager.runtime(bot).status === 'online', 'bot did not spawn')
    assert.equal(clients[0].options.auth, 'microsoft')
    assert.equal(clients[0].options.flow, 'live')
    assert.equal(clients[0].options.version, '1.20.4')
    assert.equal(clients[0].options.viewDistance, 2)
    assert.equal(clients[0].options.physicsEnabled, false)
    assert.ok(logs.some((line) => line.includes('with version 1.20.4')), 'connect log has no explicit version')
    await waitFor(() => clients[0].chats.length === 1, 'on-join command was not sent')
    assert.equal(clients[0].chats[0].command, '/login secret')
    const joinDelay = clients[0].chats[0].at - manager.runtime(bot).onlineAt
    assert.ok(joinDelay >= 1400, 'join command fired before the fixed delay')
    console.log(`default on-join delay: ${joinDelay}ms`)

    clients[0].emit('kicked', 'server restarting')
    clients[0].end()
    await waitFor(() => manager.runtime(bot).status === 'scheduled', 'post-spawn disconnect did not schedule a retry')
    assert.equal(manager.runtime(bot).attempt, 1)
    manager.runtime(bot).retryAt = 0
    manager.tick()
    await waitFor(() => clients.length === 2 && manager.runtime(bot).status === 'online', 'bot did not reconnect')
    await waitFor(() => clients[1].chats.length === 1, 'on-join command did not repeat after reconnect')
    manager.stop(bot)
    manager.tick()
    assert.equal(bot.desiredState, 'stopped')
    assert.equal(manager.runtime(bot).status, 'offline')
    assert.equal(clients.length, 2)

    const swapState = fixture('')
    swapState.servers[0].version = '1.21.8'
    const { manager: swap, events: swapEvents } = managerFor(swapState)
    managers.push(swap)
    const swapClients = []
    mineflayer.createBot = (options) => {
      const client = new FakeClient(options)
      client.version = options.version
      client.inventory = Object.assign(new EventEmitter(), { slots: Array(46).fill(null) })
      client.inventory.slots[9] = { displayName: swapClients.length ? 'Replacement inventory' : 'Old inventory', count: 1 }
      if (!swapClients.length) client.quit = () => {} // Its end arrives after the replacement starts.
      swapClients.push(client)
      setImmediate(() => {
        client.emit('setWindowItems:0')
        client.emit('spawn')
      })
      return client
    }
    const swapBot = swapState.bots[0]
    swap.start(swapBot)
    swap.tick()
    await waitFor(() => swap.describe(swapBot).status === 'online', 'first client did not spawn')
    assert.equal(swap.inventory(swapBot).slots[9].name, 'Old inventory')
    swap.stop(swapBot)
    swap.start(swapBot)
    swap.tick()
    await waitFor(() => swapClients.length === 2 && swap.describe(swapBot).status === 'online', 'replacement client did not spawn')
    const resetsBefore = swapEvents.filter((e) => e.type === 'inventory-reset').length
    swapClients[0].emit('error', new Error('late old error'))
    swapClients[0].emit('kicked', 'late old kick')
    swapClients[0].end()
    assert.equal(swap.describe(swapBot).status, 'online')
    assert.equal(swap.describe(swapBot).lastError, null)
    assert.equal(swap.runtime(swapBot).bot, swapClients[1])
    assert.equal(swap.inventory(swapBot).slots[9].name, 'Replacement inventory')
    assert.equal(swapEvents.filter((e) => e.type === 'inventory-reset').length, resetsBefore)

    const pinState = fixture('')
    pinState.servers[0].versionCheck = { acceptedVersions: ['1.21.2'], checkedAt: Date.now(), candidates: ['1.21.2'], lastRun: null }
    pinState.bots[0].settings.version = '1.21.2'
    const { manager: pinManager } = managerFor(pinState)
    managers.push(pinManager)
    const pinClients = []
    const autoEnsure = versions.ensureServerVersion
    versions.ensureServerVersion = async () => { throw new Error('pinned join must not resolve a version') }
    mineflayer.createBot = (options) => {
      const client = new FakeClient(options)
      pinClients.push(client)
      setImmediate(() => client.emit('spawn'))
      return client
    }
    pinManager.start(pinState.bots[0])
    pinManager.tick()
    await waitFor(() => pinManager.runtime(pinState.bots[0]).status === 'online', 'pinned bot did not spawn')
    assert.equal(pinClients[0].options.version, '1.21.3', 'pin did not use the matching installed protocol representative')
    pinClients[0].end()
    await waitFor(() => pinManager.runtime(pinState.bots[0]).status === 'scheduled', 'pinned disconnect did not schedule a retry')
    pinManager.runtime(pinState.bots[0]).retryAt = 0
    pinManager.tick()
    await waitFor(() => pinClients.length === 2 && pinManager.runtime(pinState.bots[0]).status === 'online', 'pinned bot did not reconnect')
    assert.equal(pinClients[1].options.version, '1.21.3', 'reconnect did not retain the pinned protocol')
    pinManager.stop(pinState.bots[0])

    const staleState = fixture('')
    staleState.servers[0].versionCheck = { acceptedVersions: ['1.20.3'], checkedAt: Date.now(), candidates: ['1.20.3'], lastRun: null }
    staleState.bots[0].settings.version = '1.20.2'
    const { manager: staleManager } = managerFor(staleState)
    managers.push(staleManager)
    mineflayer.createBot = () => { throw new Error('stale pin reached Mineflayer') }
    staleManager.start(staleState.bots[0])
    staleManager.tick()
    await waitFor(() => staleManager.runtime(staleState.bots[0]).status === 'fatal', 'stale pin did not fail visibly')
    assert.match(staleManager.runtime(staleState.bots[0]).lastError, /no longer accepted/)
    versions.ensureServerVersion = autoEnsure

    const conflictState = fixture()
    const { manager: conflictManager } = managerFor(conflictState, { hasConflict: () => true })
    managers.push(conflictManager)
    assert.throws(() => conflictManager.start(conflictState.bots[0]), /version check is running/)
    assert.equal(conflictState.bots[0].desiredState, 'stopped')

    const joinState = fixture()
    const { manager: joinManager } = managerFor(joinState)
    managers.push(joinManager)
    mineflayer.createBot = () => {
      const client = new FakeClient({ physicsEnabled: false })
      setImmediate(() => {
        client.emit('kicked', 'Please wait before reconnecting')
        client.end()
      })
      return client
    }
    joinManager.start(joinState.bots[0])
    joinManager.tick()
    await waitFor(() => joinManager.runtime(joinState.bots[0]).status === 'scheduled', 'join kick did not schedule a retry')
    const joinRetry = joinManager.runtime(joinState.bots[0]).retryAt - Date.now()
    assert.ok(joinRetry >= 59000 && joinRetry <= 73000, `join retry below its floor or above 72s: ${joinRetry}`)
    console.log(`join-kick retry: ${joinRetry}ms (60s floor, up to +20% jitter)`)
    joinManager.stop(joinState.bots[0])

    const deadState = fixture()
    const { manager: deadManager, events } = managerFor(deadState)
    managers.push(deadManager)
    mineflayer.createBot = (options) => {
      const client = new FakeClient(options)
      setImmediate(options.onMsaCode)
      return client
    }
    deadManager.start(deadState.bots[0])
    deadManager.tick()
    await waitFor(() => deadManager.runtime(deadState.bots[0]).status === 'needsLogin', 'dead token did not stop retries')
    assert.equal(deadState.accounts[0].needsLogin, true)
    assert.equal(deadManager.runtime(deadState.bots[0]).retryAt, 0)
    assert.equal(events.some((event) => event.type === 'auth-code'), false)
    assert.equal(await auth.runExclusive('account', async () => 'queue released'), 'queue released')

    const restoreState = fixture()
    restoreState.bots.push({ ...restoreState.bots[0], id: 'stopped', desiredState: 'stopped' })
    restoreState.bots[0].desiredState = 'running'
    const { manager: restored } = managerFor(restoreState)
    managers.push(restored)
    restored.restore()
    assert.equal(restored.runtime(restoreState.bots[0]).status, 'scheduled')
    assert.equal(restored.runtime(restoreState.bots[1]).status, 'offline')

    console.log('bot state-machine tests passed')
  } finally {
    for (const manager of managers) manager.shutdown()
    mineflayer.createBot = originalCreateBot
    versions.ensureServerVersion = originalEnsure
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
