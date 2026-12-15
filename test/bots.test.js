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

function managerFor(state) {
  const events = []
  const logs = []
  const manager = new BotManager({
    state,
    saveNow() {},
    save() {},
    changed() {},
    log(line) { logs.push(line) },
    emit(type, data) { events.push({ type, data }) }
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
