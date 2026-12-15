'use strict'

const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const mineflayer = require('mineflayer')
const versions = require('../agent/versions')
const { BotManager } = require('../agent/bots')
const { defaultBotSettings } = require('../agent/bot-settings')

class FakeClient extends EventEmitter {
  constructor(options) {
    super()
    this.options = options
    this.username = 'FakeBot'
    this.physicsEnabled = false
    this.chats = []
    this.ended = false
  }
  chat(command) { this.chats.push(command) }
  look() {}
  quit() { this.end() }
  end() {
    if (this.ended) return
    this.ended = true
    this.emit('end', 'stopped')
  }
}

async function waitFor(check, message) {
  const deadline = Date.now() + 5000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function main() {
  const originalCreateBot = mineflayer.createBot
  const originalEnsure = versions.ensureServerVersion
  versions.ensureServerVersion = async (server) => ({ version: server.version, cached: true })
  const state = {
    settings: { staggerMs: 2000 },
    accounts: [{ id: 'account', label: 'Shared account', needsLogin: false }],
    servers: [
      { id: 'one', host: '127.0.0.1', port: 25565, version: '1.20.4', lastPing: Date.now() },
      { id: 'two', host: '127.0.0.1', port: 25566, version: '1.20.4', lastPing: Date.now() }
    ],
    bots: [
      { id: 'a', name: 'A', accountId: 'account', serverId: 'one', desiredState: 'stopped', joinCommand: '', settings: { ...defaultBotSettings(), joinDelayMs: 0 } },
      { id: 'b', name: 'B', accountId: 'account', serverId: 'two', desiredState: 'stopped', joinCommand: '', settings: { ...defaultBotSettings(), joinDelayMs: 0 } },
      { id: 'c', name: 'C', accountId: 'account', serverId: 'two', desiredState: 'stopped', joinCommand: '', settings: { ...defaultBotSettings(), joinDelayMs: 0 } }
    ]
  }
  const manager = new BotManager({ state, saveNow() {}, save() {}, changed() {}, log() {}, emit() {} })
  const clients = []
  let active = 0
  let maxActive = 0
  mineflayer.createBot = (options) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    const client = new FakeClient(options)
    clients.push(client)
    setImmediate(() => {
      active -= 1
      client.emit('spawn')
    })
    return client
  }

  try {
    state.bots.forEach((bot, index) => manager.start(bot, index))
    const stagger = state.bots.map((bot) => manager.runtime(bot).retryAt - Date.now())
    assert.ok(stagger[0] <= 50)
    assert.ok(stagger[1] >= 1500 && stagger[1] <= 2500, `second stagger: ${stagger[1]}`)
    assert.ok(stagger[2] >= 3000 && stagger[2] <= 5000, `third stagger: ${stagger[2]}`)
    console.log(`bulk stagger: ${stagger.join(', ')}ms`)

    for (const bot of state.bots) manager.runtime(bot).retryAt = 0
    manager.tick()
    await waitFor(() => state.bots.every((bot) => manager.runtime(bot).status === 'online'), 'bots did not spawn')
    assert.equal(clients.length, 3)
    assert.equal(maxActive, 1, 'same-account connects overlapped')
    assert.equal(clients[0].options.port, 25565)
    assert.equal(clients[1].options.port, 25566)
    assert.equal(clients[2].options.port, 25566)

    assert.deepEqual(manager.command(['b'], '/home'), ['b'])
    assert.deepEqual(manager.command(null, '/afk').sort(), ['a', 'b', 'c'])
    assert.deepEqual(clients[0].chats, ['/afk'])
    assert.deepEqual(clients[1].chats, ['/home', '/afk'])
    assert.deepEqual(clients[2].chats, ['/afk'])

    state.bots.forEach((bot) => manager.stop(bot))
    manager.tick()
    assert.equal(clients.length, 3, 'bulk stop reconnected a bot')
    assert.ok(state.bots.every((bot) => bot.desiredState === 'stopped' && manager.runtime(bot).status === 'offline'))
    console.log('bulk control tests passed; same-account max concurrent connects: ' + maxActive)
  } finally {
    manager.shutdown()
    mineflayer.createBot = originalCreateBot
    versions.ensureServerVersion = originalEnsure
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
