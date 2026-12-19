'use strict'

const assert = require('node:assert')
const http = require('node:http')
const { EventEmitter } = require('node:events')
const mineflayer = require('mineflayer')
const versions = require('../agent/versions')
const webhooks = require('../agent/webhooks')
const { BotManager } = require('../agent/bots')
const { STATE_VERSION, defaultBotSettings, isNewerState, migrateBotSettings } = require('../agent/bot-settings')

class FakeClient extends EventEmitter {
  constructor(options) {
    super()
    this.options = options
    this.username = 'FakeBot'
    this.player = { uuid: '01234567-89ab-cdef-0123-456789abcdef' }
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

function testMigration() {
  const state = {
    version: 1,
    settings: {
      joinDelayMs: 2500,
      extraCommands: ['/legacy'],
      antiIdle: true,
      webhookUrl: 'http://example.invalid/legacy',
      detailedLogs: true,
      staggerMs: 3456
    },
    servers: [{ id: 'server', host: '127.0.0.1', port: 25565, versionCheck: { acceptedVersions: ['1.20'] } }],
    bots: [{ id: 'one' }, { id: 'two' }]
  }
  migrateBotSettings(state)
  assert.equal(state.version, 4)
  assert.deepEqual(state.settings, { staggerMs: 3456 })
  for (const bot of state.bots) {
    assert.equal(bot.settings.joinDelayMs, 2500)
    assert.deepEqual(bot.settings.extraCommands, ['/legacy'])
    assert.equal(bot.settings.antiIdle, true)
    assert.equal(bot.settings.webhookUrl, 'http://example.invalid/legacy')
    assert.equal(Object.hasOwn(bot.settings, 'detailedLogs'), false)
    assert.equal(bot.settings.saveChatHistory, false, 'live logging does not opt in to recording')
    assert.equal(bot.settings.version, null)
  }
  assert.equal(Object.hasOwn(state.servers[0], 'versionCheck'), false, 'the probe snapshot must be dropped')
  assert.notStrictEqual(state.bots[0].settings.extraCommands, state.bots[1].settings.extraCommands)
  const migrated = JSON.stringify(state)
  migrateBotSettings(state)
  assert.equal(JSON.stringify(state), migrated, 'migration must be idempotent')
  assert.deepEqual(defaultBotSettings(), {
    joinDelayMs: null,
    extraCommands: [],
    antiIdle: false,
    webhookUrl: '',
    saveChatHistory: false,
    version: null
  })

  const future = {
    version: STATE_VERSION + 1,
    settings: { staggerMs: 9999, futureGlobal: { keep: true } },
    accounts: [],
    servers: [],
    bots: [{ id: 'future', settings: { joinDelayMs: 42, futureBot: ['keep'] } }]
  }
  const futureSnapshot = JSON.stringify(future)
  assert.equal(isNewerState(future), true)
  migrateBotSettings(future)
  assert.equal(JSON.stringify(future), futureSnapshot, 'newer settings formats must not be rewritten')
  assert.equal(isNewerState({ version: STATE_VERSION }), false)
}

async function main() {
  testMigration()
  const originalCreateBot = mineflayer.createBot
  const originalEnsure = versions.ensureServerVersion
  const originalSend = webhooks.send
  versions.ensureServerVersion = async (server) => ({ version: server.version, cached: true })
  const state = {
    settings: { staggerMs: 2000 },
    accounts: [
      { id: 'account', label: 'Account', needsLogin: false },
      { id: 'other-account', label: 'Other account', needsLogin: false }
    ],
    servers: [
      { id: 'server', host: '127.0.0.1', port: 25565, version: '1.20.4', lastPing: Date.now() },
      { id: 'other-server', host: '127.0.0.1', port: 25566, version: '1.20.4', lastPing: Date.now() }
    ],
    bots: [
      { id: 'bot', name: 'Bot', accountId: 'account', serverId: 'server', desiredState: 'stopped', joinCommand: '/join', settings: defaultBotSettings() },
      { id: 'other', name: 'Other', accountId: 'other-account', serverId: 'other-server', desiredState: 'stopped', joinCommand: '/other', settings: defaultBotSettings() }
    ]
  }
  const logs = []
  const archived = []
  const manager = new BotManager({
    state, saveNow() {}, save() {}, changed() {}, log(line) { logs.push(line) }, emit() {},
    archiveChat(botId, text) { archived.push({ botId, text }) }
  })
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
    const other = state.bots[1]
    manager.start(bot)
    manager.start(other)
    manager.tick()
    await waitFor(() => manager.runtime(bot).status === 'online' && manager.runtime(other).status === 'online', 'default-settings bots did not spawn')
    await waitFor(() => clients[0].chats.length === 1 && clients[1].chats.length === 1, 'default on-join commands missing')
    const defaultDelay = clients[0].chats[0].at - manager.runtime(bot).onlineAt
    assert.ok(defaultDelay >= 1400)
    assert.equal(clients[0].chats[0].command, '/join')
    assert.equal(clients[1].chats[0].command, '/other')
    assert.equal(clients[0].physicsEnabled, false)
    assert.equal(clients[1].physicsEnabled, false)
    assert.equal(webhookCalls.length, 0)
    clients[0].emit('message', 'collected by default', 'system')
    assert.deepEqual(manager.botLogs(bot, 'chat').map(({ type, text }) => [type, text]), [['system', 'collected by default']])
    assert.ok(manager.botLogs(bot, 'debug').some((line) => line.text === 'sent (on join): command'))
    assert.deepEqual(archived, [])

    bot.settings.antiIdle = true
    manager.applySettings(bot)
    assert.equal(clients[0].physicsEnabled, true)
    assert.equal(clients[1].physicsEnabled, false, 'another bot changed physics')
    manager.runtime(bot).lastLook = 0
    manager.runtime(other).lastLook = 0
    manager.tick()
    assert.equal(clients[0].looks, 1)
    assert.equal(clients[1].looks, 0, 'another bot ran anti-idle')
    bot.settings.antiIdle = false
    manager.applySettings(bot)
    assert.equal(clients[0].physicsEnabled, false)
    manager.runtime(bot).lastLook = 0
    manager.tick()
    assert.equal(clients[0].looks, 1)

    manager.stop(bot)
    manager.stop(other)
    Object.assign(bot.settings, {
      joinDelayMs: 50,
      extraCommands: ['/extra-one', '/extra-two'],
      saveChatHistory: true,
      webhookUrl: 'http://example.invalid/hook'
    })
    manager.start(bot)
    manager.tick()
    await waitFor(() => clients.length === 3 && manager.runtime(bot).status === 'online', 'enabled-settings bot did not respawn')
    await waitFor(() => clients[2].chats.length === 3, 'extra on-join commands missing')
    const changedDelay = clients[2].chats[0].at - manager.runtime(bot).onlineAt
    assert.ok(changedDelay >= 40 && changedDelay < 1000, `override delay was ${changedDelay}ms`)
    assert.deepEqual(clients[2].chats.map((entry) => entry.command), ['/join', '/extra-one', '/extra-two'])
    assert.equal(webhookCalls.filter((call) => call.payload.event === 'online' && call.payload.botId === bot.id).length, 1)
    assert.equal(webhookCalls.some((call) => call.payload.botId === other.id), false)
    const active = clients[2]
    active.emit('chat', 'Steve', 'old regex event')
    active.emit('message', 'Action bar', 'game_info')
    active.emit('message', 'Local echo simulation', 'local')
    active.emit('message', 'Self echo by sender ID', 'chat', '0123456789ABCDEF0123456789ABCDEF')
    active.emit('message', '<HugoSMP> Text alone is not an identity', 'chat')
    active.emit('message', '<Unknown channel> fallback', undefined)
    active.emit('message', '', 'system')
    active.emit('message', { translate: 'chat.type.announcement', toString: () => 'Structured announcement' }, 'chat')
    active.emit('message', '  [Plots]  Spacing & <tags>\nkept', 'system')
    active.emit('message', { toString: () => 'signed', unsigned: 'visible' }, 'chat', 'another-sender')
    assert.deepEqual(manager.command([bot.id], '/warp  My_Market token=FAKE_COMMAND_VALUE'), [bot.id])
    active.chat = () => { throw new Error('fake auth header that must not be recorded') }
    assert.deepEqual(manager.command([bot.id], '/warp failed'), [])
    active.emit('message', '[Unlabeled server echo] /warp  My_Market', 'system')
    assert.deepEqual(manager.botLogs(bot, 'chat').map(({ type, text }) => [type, text]), [
      ['system', 'collected by default'], ['player', 'Self echo by sender ID'],
      ['unknown', '<HugoSMP> Text alone is not an identity'], ['unknown', '<Unknown channel> fallback'],
      ['system', ''], ['system', 'Structured announcement'], ['system', '  [Plots]  Spacing & <tags>\nkept'],
      ['unknown', 'visible'], ['system', '[Unlabeled server echo] /warp  My_Market']
    ])
    assert.deepEqual(manager.botLogs(bot, 'debug').filter((line) => line.type === 'command').map((line) => line.text), [
      'sent (on join): command', 'sent (on join): command', 'sent (on join): command', 'sent (on join): command',
      'sent (manual): command', 'not sent (manual): command'
    ])
    assert.deepEqual(manager.botLogs(other, 'chat'), [])
    assert.ok(manager.botLogs(other, 'debug').some((line) => line.text === 'sent (on join): command'))
    assert.doesNotMatch(logs.join('\n'), /FAKE_COMMAND_VALUE|Spacing &|fake auth header|\/extra-one/)
    assert.doesNotMatch(JSON.stringify(manager.botLogs(bot, 'debug')), /fake auth header|FAKE_COMMAND_VALUE|Spacing &|\/extra-one/)

    const debugBeforeBurst = manager.botLogs(bot, 'debug').slice()
    for (let i = 0; i < 101; i++) active.emit('message', `line ${i}`, 'system')
    assert.deepEqual(manager.botLogs(bot, 'debug'), debugBeforeBurst, 'chat burst evicted debug activity')
    assert.equal(manager.botLogs(bot, 'chat').length, 100)
    assert.equal(manager.botLogs(bot, 'chat')[0].text, 'line 1')
    for (let i = 0; i < 101; i++) manager.logBot(bot, `activity ${i}`)
    assert.equal(manager.botLogs(bot, 'debug').length, 100)
    assert.equal(manager.botLogs(bot, 'debug')[0].text, 'activity 1')
    assert.equal(manager.botLogs(bot, 'chat')[0].text, 'line 1')
    active.emit('message', 'x'.repeat(5000), 'system')
    assert.equal(manager.botLogs(bot, 'chat').at(-1).text.length, 4096)
    assert.ok(manager.botLogs(bot, 'chat').at(-1).text.endsWith('…'))
    // Old clients may send this field; it no longer disables the feed.
    bot.settings.detailedLogs = false
    active.emit('message', 'always collected', 'system')
    assert.equal(manager.botLogs(bot, 'chat').at(-1).text, 'always collected')
    const archivedTexts = archived.map((entry) => entry.text)
    assert.ok(archivedTexts.includes('visible'), 'a signed chat component was not archived')
    assert.equal(archivedTexts.includes('Action bar'), false, 'an action-bar line was archived')
    assert.equal(archivedTexts.includes('Local echo simulation'), false, 'a local echo was archived')
    assert.equal(archivedTexts.includes('Self echo by sender ID'), false, "the bot's own message was archived")
    assert.ok(archived.every((entry) => entry.botId === bot.id))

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

    console.log(`settings tests passed; delays default=${defaultDelay}ms override=${changedDelay}ms; anti-idle isolated; migration idempotent; webhook deliveries=${deliveries}`)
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
