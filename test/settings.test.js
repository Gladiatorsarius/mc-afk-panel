'use strict'

const assert = require('node:assert')
const http = require('node:http')
const { EventEmitter } = require('node:events')
const mineflayer = require('mineflayer')
const versions = require('../agent/versions')
const webhooks = require('../agent/webhooks')
const { BotManager } = require('../agent/bots')

class FakeClient extends EventEmitter {
  constructor(options) {
    super()
    this.options = options
    this.username = 'FakeBot'
    this.physicsEnabled = options.physicsEnabled
    this.chats = []
    this.looks = 0
    this.ended = false
  }
  chat(command) { this.chats.push({ command, at: Date.now() }) }
  look() { this.looks += 1 }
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
  const originalSend = webhooks.send
  versions.ensureServerVersion = async (server) => ({ version: server.version, cached: true })
  const state = {
    settings: { joinDelayMs: null, extraCommands: [], antiIdle: false, detailedLogs: false, webhookUrl: '', staggerMs: 2000 },
    accounts: [{ id: 'account', label: 'Account', needsLogin: false }],
    servers: [{ id: 'server', host: '127.0.0.1', port: 25565, version: '1.20.4', lastPing: Date.now() }],
    bots: [{ id: 'bot', name: 'Bot', accountId: 'account', serverId: 'server', desiredState: 'stopped', joinCommand: '/join' }]
  }
  const logs = []
  const manager = new BotManager({ state, saveNow() {}, save() {}, changed() {}, log(line) { logs.push(line) }, emit() {} })
  const clients = []
  const webhookCalls = []
  mineflayer.createBot = (options) => {
    const client = new FakeClient(options)
    clients.push(client)
    setImmediate(() => client.emit('spawn'))
    return client
  }
  webhooks.send = async (url, payload) => { webhookCalls.push({ url, payload }) }

  try {
    const bot = state.bots[0]
    manager.start(bot)
    manager.tick()
    await waitFor(() => manager.runtime(bot).status === 'online', 'default-settings bot did not spawn')
    await waitFor(() => clients[0].chats.length === 1, 'default on-join command missing')
    const defaultDelay = clients[0].chats[0].at - manager.runtime(bot).onlineAt
    assert.ok(defaultDelay >= 1400)
    assert.equal(clients[0].physicsEnabled, false)
    assert.equal(webhookCalls.length, 0)
    clients[0].emit('chat', 'Steve', 'hello')
    assert.equal(logs.some((line) => line.includes('<Steve> hello')), false)

    state.settings.antiIdle = true
    manager.applySettings()
    assert.equal(clients[0].physicsEnabled, true)
    manager.runtime(bot).lastLook = 0
    manager.tick()
    assert.equal(clients[0].looks, 1)
    state.settings.antiIdle = false
    manager.applySettings()
    assert.equal(clients[0].physicsEnabled, false)
    manager.runtime(bot).lastLook = 0
    manager.tick()
    assert.equal(clients[0].looks, 1)

    manager.stop(bot)
    Object.assign(state.settings, {
      joinDelayMs: 50,
      extraCommands: ['/extra-one', '/extra-two'],
      detailedLogs: true,
      webhookUrl: 'http://example.invalid/hook'
    })
    manager.start(bot)
    manager.tick()
    await waitFor(() => clients.length === 2 && manager.runtime(bot).status === 'online', 'enabled-settings bot did not respawn')
    await waitFor(() => clients[1].chats.length === 3, 'extra on-join commands missing')
    const changedDelay = clients[1].chats[0].at - manager.runtime(bot).onlineAt
    assert.ok(changedDelay >= 40 && changedDelay < 1000, `override delay was ${changedDelay}ms`)
    assert.deepEqual(clients[1].chats.map((entry) => entry.command), ['/join', '/extra-one', '/extra-two'])
    assert.equal(webhookCalls.filter((call) => call.payload.event === 'online').length, 1)
    clients[1].emit('chat', 'Steve', 'details')
    assert.ok(logs.some((line) => line.includes('<Steve> details')))

    webhooks.send = async () => { throw new Error('expected webhook failure') }
    manager.notify(bot, 'test')
    await waitFor(() => logs.some((line) => line.includes('webhook test failed: expected webhook failure')), 'webhook failure was not logged')

    let deliveries = 0
    let received = null
    const receiver = http.createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        deliveries += 1
        received = JSON.parse(body)
        res.writeHead(204)
        res.end()
      })
    })
    await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve))
    try {
      const url = `http://127.0.0.1:${receiver.address().port}/hook`
      await originalSend(url, { event: 'test' })
      assert.equal(deliveries, 1)
      assert.deepEqual(received, { event: 'test' })
    } finally {
      await new Promise((resolve) => receiver.close(resolve))
    }
    await assert.rejects(originalSend('http://127.0.0.1:1', { event: 'test' }))
    assert.throws(() => webhooks.validateUrl('file:///tmp/nope'), /http or https/)

    console.log(`settings tests passed; delays default=${defaultDelay}ms override=${changedDelay}ms; anti-idle looks=${clients[0].looks}; webhook deliveries=${deliveries}`)
  } finally {
    manager.shutdown()
    mineflayer.createBot = originalCreateBot
    versions.ensureServerVersion = originalEnsure
    webhooks.send = originalSend
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
