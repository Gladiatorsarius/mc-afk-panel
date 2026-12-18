'use strict'

const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const mineflayer = require('mineflayer')
const auth = require('../agent/auth')
const versions = require('../agent/versions')
const { BotManager } = require('../agent/bots')
const { ScriptManager } = require('../agent/scripts')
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
  const logChanges = []
  const manager = new BotManager({
    state,
    saveNow() {},
    save() {},
    changed() {},
    log(line) { logs.push(line) },
    logChanged(id, view) { logChanges.push([id, view]) },
    emit(type, data) { events.push({ type, data }) }
  })
  return { manager, events, logs, logChanges }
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
  const scriptDir = mkdtempSync(join(tmpdir(), 'mc-bot-reconnect-'))

  try {
    const state = fixture()
    const { manager, logs, logChanges } = managerFor(state)
    managers.push(manager)
    const clients = []
    mineflayer.createBot = (options) => {
      const client = new FakeClient(options)
      clients.push(client)
      setImmediate(() => client.emit('spawn'))
      return client
    }

    const bot = state.bots[0]
    const scripts = new ScriptManager({ dir: scriptDir, botManager: manager })
    function attach(name, trigger, restartOnConnect) {
      const { id } = scripts.create(name)
      const draft = scripts.saveDraft(id, { baseVersion: 1, source: 'log("fixture")' })
      scripts.publish(id, { draftVersion: draft.version, basePublished: 0 })
      // Long intervals let us check repeat state without launching a runner.
      scripts.saveAttachment(bot.id, id, { trigger, intervalMs: 60000, restartOnConnect })
      return id
    }
    const enabled = attach('Enabled', 'interval', true)
    const disabled = attach('Disabled', 'interval', false)
    const manual = attach('Manual', 'manual', true)
    const prearmed = attach('Prearmed', 'interval', true)
    const manuallyStopped = attach('Manually stopped', 'interval', true)
    const stoppedBeforeStart = attach('Stopped before start', 'interval', true)
    const active = (id) => scripts.listAttachments(bot.id).find((row) => row.scriptId === id).active
    manager.start(bot)
    manager.tick()
    await waitFor(() => manager.runtime(bot).status === 'online', 'bot did not spawn')
    assert.equal(clients[0].options.auth, 'microsoft')
    assert.equal(clients[0].options.flow, 'live')
    assert.equal(clients[0].options.version, '1.20.4')
    assert.equal(clients[0].options.viewDistance, 2)
    assert.equal(clients[0].options.physicsEnabled, false)
    assert.ok(logs.some((line) => line.includes('with version 1.20.4')), 'connect log has no explicit version')
    scripts.startRepeat(bot.id, prearmed)
    scripts.startRepeat(bot.id, manuallyStopped)
    assert.equal(scripts.stopRepeat(bot.id, manuallyStopped), true)
    assert.equal(active(manuallyStopped), false, 'Stop did not disarm the repeat')
    assert.equal(scripts.stopRepeat(bot.id, stoppedBeforeStart), false, 'there was no active repeat to stop')
    const prearmedRepeat = scripts.repeats.get(scripts.attachmentKey(bot.id, prearmed))
    const performanceAtSpawn = performance.now()
    assert.equal(active(enabled), false, 'repeat armed immediately on first spawn')
    await waitFor(() => clients[0].chats.length === 1, 'on-join command was not sent')
    assert.equal(active(enabled), false, 'repeat armed before the two-second delay')
    await waitFor(() => active(enabled), 'enabled repeat did not arm')
    assert.ok(performance.now() - performanceAtSpawn >= 1950, 'repeat armed too soon')
    assert.equal(active(disabled), false, 'disabled repeat armed')
    assert.equal(active(manuallyStopped), false, 'auto-start undid Stop on the same connection')
    assert.equal(active(stoppedBeforeStart), false, 'auto-start ignored Stop before any Start')
    assert.equal(active(manual), false, 'manual trigger armed')
    assert.equal(scripts.repeats.get(scripts.attachmentKey(bot.id, prearmed)), prearmedRepeat, 'spawn replaced an already active repeat')
    assert.equal(clients[0].chats[0].command, '/login secret')
    const joinDelay = clients[0].chats[0].at - manager.runtime(bot).onlineAt
    assert.ok(joinDelay >= 1400, 'join command fired before the fixed delay')
    console.log(`default on-join delay: ${joinDelay}ms`)

    clients[0].emit('message', 'first replacement message', 'system')
    const lastBeforeReconnect = manager.botLogs(bot, 'chat').at(-1)
    lastBeforeReconnect.time = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    clients[0].emit('kicked', 'server restarting')
    clients[0].end()
    await waitFor(() => manager.runtime(bot).status === 'scheduled', 'post-spawn disconnect did not schedule a retry')
    assert.equal(manager.runtime(bot).attempt, 1)
    manager.runtime(bot).retryAt = 0
    manager.tick()
    await waitFor(() => clients.length === 2 && manager.runtime(bot).status === 'online', 'bot did not reconnect')
    assert.equal(active(enabled), false, 'the old repeat was not disarmed on disconnect')
    // Drop this connection during its delay, then check that only the next
    // connection's delay can arm a repeat.
    clients[1].end()
    assert.equal(scripts.pendingRepeatStarts.has(bot.id), false, 'disconnect left a pending auto-start')
    manager.runtime(bot).retryAt = 0
    manager.tick()
    await waitFor(() => clients.length === 3 && manager.runtime(bot).status === 'online', 'bot did not reconnect after second drop')
    await waitFor(() => clients[2].chats.length === 1, 'on-join command did not repeat after reconnect')
    assert.equal(active(enabled), false, 'reconnect armed before the delay')
    await waitFor(() => active(enabled), 'enabled repeat did not re-arm after kick and reconnect')
    assert.ok(Date.now() - manager.runtime(bot).onlineAt >= 2000, 'reconnect armed too soon')
    assert.equal(active(disabled), false, 'disabled repeat armed after reconnect')
    assert.equal(active(manuallyStopped), true, 'Stop on the old connection suppressed auto-start after reconnect')
    assert.equal(active(stoppedBeforeStart), true, 'Stop before an arm suppressed auto-start after reconnect')
    assert.equal(active(manual), false, 'manual trigger armed after reconnect')
    assert.equal(manager.runtime(bot).bot, clients[2])
    clients[2].emit('message', 'first replacement message', 'system')
    clients[0].emit('end', 'stale close from replaced socket')
    clients[0].emit('message', 'stale chat from replaced socket', 'system')
    clients[0].emit('kicked', 'stale kick from replaced socket')
    clients[0].emit('error', new Error('stale error from replaced socket'))
    clients[0].options.onMsaCode({ user_code: 'SYNTHETIC-CODE-MUST-NOT-LOG' })
    clients[2].emit('message', 'second replacement message', 'system')
    assert.equal(manager.runtime(bot).bot, clients[2])
    assert.equal(manager.runtime(bot).status, 'online')
    assert.equal(state.accounts[0].needsLogin, false)
    const chat = manager.botLogs(bot, 'chat')
    assert.deepEqual(chat.map(({ text, count }) => [text, count]), [['first replacement message', 2], ['second replacement message', undefined]], 'silence, Debug activity and a reconnect to the same server must not split consecutive Chat')
    assert.strictEqual(chat[0], lastBeforeReconnect, 'the existing row must be updated in place')
    const emitChat = (text, position = 'system', sender) => clients[2].emit('message', text, position, sender)
    for (let i = 0; i < 100; i++) emitChat('same system text')
    assert.equal(chat.length, 3)
    assert.equal(chat.at(-1).count, 100)
    assert.deepEqual(logChanges.at(-1), [bot.id, 'chat'], 'count-only change must invalidate Chat')
    for (let i = 0; i < 99; i++) emitChat(`other message ${i}`)
    assert.equal(chat.length, 100)
    assert.equal(chat[0].text, 'same system text')
    assert.equal(chat[0].count, 100, '100 duplicates must leave room for 99 more rows')
    emitChat('same system text')
    assert.equal(chat[0].text, 'other message 0', 'the 101st stored row must evict the oldest stack')
    assert.equal(chat.at(-1).count, undefined, 'an intervening row must prevent a merge')
    const p1 = '11111111-1111-4111-8111-111111111111'
    const p2 = '22222222-2222-4222-8222-222222222222'
    emitChat('sender test', 'chat', p1)
    emitChat('sender test', 'chat', p1.replaceAll('-', ''))
    emitChat('sender test', 'chat', p2)
    emitChat('sender test', 'system')
    emitChat('sender test', 'chat')
    emitChat('sender test', 'chat')
    assert.deepEqual(chat.slice(-5).map(({ type, count }) => [type, count]), [
      ['player', 2], ['player', undefined], ['system', undefined], ['unknown', undefined], ['unknown', undefined]
    ])
    assert.doesNotMatch(JSON.stringify(chat), /11111111|22222222/, 'aggregation metadata must not expose sender IDs')
    emitChat('')
    emitChat('')
    emitChat('  ')
    assert.deepEqual(chat.slice(-2).map(({ text, count }) => [text, count]), [['', 2], ['  ', undefined]])
    const prefix = 'x'.repeat(4096)
    emitChat(prefix + 'a')
    emitChat(prefix + 'b')
    assert.equal(chat.at(-1).text, chat.at(-2).text, 'fixture must cross the capture limit')
    assert.equal(chat.at(-1).count, undefined)
    assert.equal(chat.at(-2).count, undefined)
    const registry = require('prismarine-registry')('1.20.4')
    const ChatMessage = require('prismarine-chat')(registry)
    clients[2].registry = registry
    const nestedText = (depth, tail) => new ChatMessage(Array.from({ length: depth }).reduce((child) => ({ extra: [child] }), { text: tail }))
    const overBudget = (tail) => new ChatMessage({ text: 'visible prefix', extra: [nestedText(65, tail).json] })
    const depthA = overBudget('hidden tail A')
    const depthB = overBudget('hidden tail B')
    assert.notDeepEqual(depthA.json, depthB.json)
    assert.equal(depthA.toString(), 'visible prefix', 'fixture must exercise the upstream short depth fallback')
    assert.equal(depthB.toString(), 'visible prefix')
    const exact = new ChatMessage({ text: 'visible prefix' })
    emitChat(exact)
    emitChat(depthA)
    emitChat(depthB)
    emitChat(exact)
    emitChat(exact)
    assert.deepEqual(chat.slice(-4).map(({ text, count }) => [text, count]), [
      ['visible prefix', undefined], ['visible prefix', undefined], ['visible prefix', undefined], ['visible prefix', 2]
    ], 'preserve fallback display but never merge incomplete text with either other fallbacks or complete text')
    emitChat(nestedText(12, 'fully rendered tail'))
    emitChat(nestedText(12, 'fully rendered tail'))
    assert.equal(chat.at(-1).text, 'fully rendered tail')
    assert.equal(chat.at(-1).count, 2, 'eligible deep text still stacks after complete rendering')
    const longArg = (tail) => new ChatMessage({ translate: 'fixture.key', fallback: '%2$s', with: [prefix + tail, 'short translation'] })
    emitChat(longArg('a'))
    emitChat(longArg('b'))
    assert.deepEqual(chat.slice(-2).map(({ text, count }) => [text, count]), [
      ['short translation', undefined], ['short translation', undefined]
    ], 'a short final rendering must not mask a length-limited argument')
    const unknownRenderer = { toString: () => 'unknown renderer output' }
    emitChat(unknownRenderer)
    emitChat(unknownRenderer)
    assert.deepEqual(chat.slice(-2).map(({ text, count }) => [text, count]), [
      ['unknown renderer output', undefined], ['unknown renderer output', undefined]
    ])
    clients[2].registry = null
    const withoutLanguage = nestedText(1, 'missing language')
    emitChat(withoutLanguage)
    emitChat(withoutLanguage)
    assert.deepEqual(chat.slice(-2).map(({ text, count }) => [text, count]), [
      ['missing language', undefined], ['missing language', undefined]
    ])
    const debugBefore = manager.botLogs(bot, 'debug').length
    manager.logBot(bot, 'same debug text')
    manager.logBot(bot, 'same debug text')
    assert.equal(manager.botLogs(bot, 'debug').length, debugBefore + 2)
    assert.equal(manager.botLogs(bot, 'debug').at(-1).count, undefined)

    assert.doesNotMatch(JSON.stringify(manager.botLogs(bot, 'debug')), /stale|SYNTHETIC-CODE-MUST-NOT-LOG/)
    manager.stop(bot)
    manager.tick()
    assert.equal(bot.desiredState, 'stopped')
    assert.equal(manager.runtime(bot).status, 'offline')
    assert.equal(clients.length, 3)
    assert.equal(active(enabled), false, 'explicit bot stop left an active repeat')

    const packetState = fixture('')
    const packetVersion = '26.1.2'
    packetState.servers[0].version = packetVersion
    const { manager: packetManager } = managerFor(packetState)
    managers.push(packetManager)
    const packetBot = packetState.bots[0]
    const { Client, createSerializer, states } = require('minecraft-protocol')
    const wire = new Client(false, packetVersion)
    wire.state = states.PLAY
    wire.on('error', (err) => { throw err })
    require('minecraft-protocol/src/client/chat')(wire, {})
    const encoder = createSerializer({ isServer: true, version: packetVersion, state: states.PLAY })
    let packetClient
    mineflayer.createBot = (options) => {
      packetClient = new FakeClient(options)
      packetClient._client = wire
      packetClient.registry = require('prismarine-registry')(packetVersion)
      const codec = require('minecraft-data')(packetVersion).loginPacket.dimensionCodec['minecraft:chat_type']
      packetClient.registry.loadDimensionCodec(codec)
      packetClient.uuidToUsername = { [p1]: 'Tester' }
      wire.uuid = '33333333-3333-4333-8333-333333333333'
      packetClient.supportFeature = packetClient.registry.supportFeature
      require('mineflayer/lib/plugins/chat')(packetClient, {})
      setImmediate(() => packetClient.emit('spawn'))
      return packetClient
    }
    packetManager.start(packetBot)
    packetManager.tick()
    await waitFor(() => packetManager.runtime(packetBot).status === 'online', 'packet fixture bot did not spawn')
    const nbtString = (value) => ({ type: 'string', value })
    const nbtList = (value) => ({ type: 'list', value: { type: 'compound', value } })
    const nbtBoxedTail = (tail) => ({ extra: nbtList([{ '': nbtList([{ text: nbtString(tail) }]) }]) })
    const hiddenBox = (tail) => ({ text: nbtString('packet prefix'), extra: nbtList([
      Array.from({ length: 10 }).reduce((child) => ({ extra: nbtList([child]) }), nbtBoxedTail(tail))
    ]) })
    const completeBox = { text: nbtString('ordinary prefix'), ...nbtBoxedTail(' and restored suffix') }
    const firstPacket = hiddenBox('packet tail A')
    const secondPacket = hiddenBox('packet tail B')
    const sendPacket = (value, isActionBar = false) => wire.deserializer.write(encoder.createPacketBuffer({
      name: 'system_chat', params: { content: { type: 'compound', value }, isActionBar }
    }))
    assert.notDeepEqual(firstPacket, secondPacket)
    const parsed = []
    packetClient.on('message', (message) => parsed.push((message.unsigned ?? message).json))
    sendPacket(firstPacket)
    sendPacket(secondPacket)
    assert.deepEqual(parsed[0], parsed[1], 'the distinct wire tails must be indistinguishable after sanitization')
    sendPacket(completeBox)
    sendPacket({ text: nbtString('ignored HUD') }, true)
    sendPacket(completeBox)
    const triggerEvents = []
    packetManager.setScripts({ wantsTriggerChat: () => true, receiveTrigger: (bot, generation, event) => triggerEvents.push([bot.id, generation, event]) })
    let playerIndex = 0
    const bindingId = (name) => Number(Object.keys(packetClient.registry.chatFormattingById).find((id) => packetClient.registry.chatFormattingById[id].name === `minecraft:${name}`))
    const globalKind = bindingId('chat')
    const whisperKind = bindingId('msg_command_incoming')
    const outgoingKind = bindingId('msg_command_outgoing')
    const sendPlayer = (value, kind = globalKind, networkName = 'Tester', senderUuid = p1) => wire.deserializer.write(encoder.createPacketBuffer({
      name: 'player_chat', params: {
        globalIndex: playerIndex, senderUuid, index: playerIndex++, plainMessage: 'signed body',
        timestamp: 0n, salt: 0n, previousMessages: [], unsignedChatContent: { type: 'compound', value },
        filterType: 0, type: { chatType: kind }, networkName: nbtString(networkName), networkTargetName: nbtString('Target')
      }
    }))
    sendPlayer(firstPacket)
    sendPlayer(secondPacket)
    sendPlayer(completeBox)
    sendPlayer(completeBox)
    const packetRows = packetManager.botLogs(packetBot, 'chat')
    assert.deepEqual(packetRows.map(({ text, count }) => [text, count]), [
      ['packet prefix', undefined], ['packet prefix', undefined], ['ordinary prefix and restored suffix', 2],
      ['<Tester> packet prefix', undefined], ['<Tester> packet prefix', undefined], ['<Tester> ordinary prefix and restored suffix', 2]
    ], 'deep boxes lost before Prismarine rendering must stay separate without disabling complete normalized packets')
    assert.deepEqual(triggerEvents.map(([, , e]) => e), [
      { type: 'chat', sender: 'Tester', text: '<Tester> ordinary prefix and restored suffix' },
      { type: 'chat', sender: 'Tester', text: '<Tester> ordinary prefix and restored suffix' }
    ], 'complete public packets trigger individually even when Console stacks; incomplete packets do not')
    sendPacket({ text: nbtString('ignored HUD') }, true)
    const whisperFormat = packetClient.registry.chatFormattingById[whisperKind]
    whisperFormat.parameters = ['content', 'sender']
    whisperFormat.formatString = '%2$s whispers to you: %1$s'
    sendPlayer({ text: nbtString('hello privately') }, whisperKind, 'NotTheRosterName')
    sendPlayer({ text: nbtString('not incoming') }, outgoingKind)
    sendPlayer({ text: nbtString('own echo') }, globalKind, 'NotTheBotName', wire.uuid)
    const globalFormat = packetClient.registry.chatFormattingById[globalKind]
    const sayKind = bindingId('say_command')
    packetClient.registry.chatFormattingById[sayKind] = { ...globalFormat, name: 'plugin:public_chat_lookalike' }
    sendPlayer({ text: nbtString('binding lookalike') }, sayKind)
    sendPacket({ text: nbtString('Tester whispers: formatted imitation') })
    sendPlayer({ text: nbtString('unknown public') }, globalKind, 'Tester', p2)
    sendPlayer({ text: nbtString('unknown private') }, whisperKind, 'Tester', p2)
    assert.deepEqual(triggerEvents.map(([, , event]) => event), [
      { type: 'chat', sender: 'Tester', text: '<Tester> ordinary prefix and restored suffix' },
      { type: 'chat', sender: 'Tester', text: '<Tester> ordinary prefix and restored suffix' },
      { type: 'chat', sender: 'Tester', text: 'NotTheRosterName whispers to you: hello privately' },
      { type: 'chat', sender: 'Tester', text: 'You whisper to Target: not incoming' },
      { type: 'chat', sender: 'Tester', text: '<Tester> binding lookalike' },
      { type: 'chat', sender: null, text: 'Tester whispers: formatted imitation' },
      { type: 'chat', sender: null, text: '<Tester> unknown public' },
      { type: 'chat', sender: null, text: 'Tester whispers to you: unknown private' }
    ], 'any complete chat message triggers, including whispers, plugin and system text; own echo and HUD do not')
    assert.ok(triggerEvents.every(([id, generation]) => id === packetBot.id &&
      generation === packetManager.runtime(packetBot).connectionGeneration))
    assert.equal(triggerEvents.some(([, , event]) => event.text.includes('own echo')), false, 'bot own echo must not trigger')
    packetManager.setScripts(null)
    packetManager.stop(packetBot)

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

    // Changing the saved version rejoins the running bot with the new one.
    assert.equal(pinManager.applySettings(pinState.bots[0], { version: '1.21.2' }).rejoining, false,
      'saving the same version must not rejoin')
    pinState.bots[0].settings.version = '1.20.4'
    assert.equal(pinManager.applySettings(pinState.bots[0], { version: '1.21.2' }).rejoining, true,
      'a version change must rejoin the running bot')
    assert.equal(pinClients[1].ended, true, 'the old connection was kept after a version change')
    pinManager.tick()
    await waitFor(() => pinClients.length === 3 && pinManager.runtime(pinState.bots[0]).status === 'online',
      'bot did not rejoin after a version change')
    assert.equal(pinClients[2].options.version, '1.20.4', 'the rejoined bot did not use the newly chosen version')
    assert.ok(pinManager.botLogs(pinState.bots[0], 'debug').some((line) => /version changed to 1\.20\.4; rejoining/.test(line.text)),
      'the rejoin was not logged')
    pinManager.stop(pinState.bots[0])

    const staleState = fixture('')
    staleState.bots[0].settings.version = '1.19.4'
    const { manager: staleManager } = managerFor(staleState)
    managers.push(staleManager)
    mineflayer.createBot = () => { throw new Error('an unsupported pin reached Mineflayer') }
    staleManager.start(staleState.bots[0])
    staleManager.tick()
    await waitFor(() => staleManager.runtime(staleState.bots[0]).status === 'fatal', 'an unsupported pin did not fail visibly')
    assert.match(staleManager.runtime(staleState.bots[0]).lastError, /not supported by this panel/)
    versions.ensureServerVersion = autoEnsure

    const joinState = fixture()
    const { manager: joinManager } = managerFor(joinState)
    managers.push(joinManager)
    mineflayer.createBot = () => {
      const client = new FakeClient({ physicsEnabled: false })
      setImmediate(() => {
        const reason = { type: 'compound', value: { text: { type: 'string', value: 'Please wait before reconnecting' }, color: { type: 'string', value: 'red' } } }
        client.emit('kicked', reason)
        client.end()
      })
      return client
    }
    joinState.servers[0].version = '1.21.8'
    joinManager.start(joinState.bots[0])
    joinManager.tick()
    await waitFor(() => joinManager.runtime(joinState.bots[0]).status === 'scheduled', 'join kick did not schedule a retry')
    assert.ok(joinManager.botLogs(joinState.bots[0], 'debug').some((line) => line.text === 'join rejected: Please wait before reconnecting'))
    const joinRetry = joinManager.runtime(joinState.bots[0]).retryAt - Date.now()
    assert.ok(joinRetry >= 59000 && joinRetry <= 73000, `join retry below its floor or above 72s: ${joinRetry}`)
    console.log(`join-kick retry: ${joinRetry}ms (60s floor, up to +20% jitter)`)
    joinManager.stop(joinState.bots[0])

    for (const spawned of [false, true]) {
      const duplicateState = fixture('')
      duplicateState.servers[0].version = '1.21.8'
      const { manager: duplicateManager } = managerFor(duplicateState)
      managers.push(duplicateManager)
      const duplicateBot = duplicateState.bots[0]
      mineflayer.createBot = (options) => {
        const client = new FakeClient(options)
        setImmediate(() => {
          if (spawned) client.emit('spawn')
          const reason = { type: 'compound', value: {
            translate: { type: 'string', value: 'multiplayer.disconnect.duplicate_login' }
          } }
          client.emit('kicked', reason)
          client.end()
        })
        return client
      }
      duplicateManager.start(duplicateBot)
      duplicateManager.tick()
      await waitFor(() => duplicateManager.runtime(duplicateBot).status === 'fatal', 'duplicate login must not retry')
      assert.equal(duplicateBot.desiredState, 'stopped')
      assert.equal(duplicateManager.runtime(duplicateBot).retryAt, 0)
      assert.equal(duplicateManager.runtime(duplicateBot).lastError, 'You logged in from another location')
      assert.doesNotMatch(JSON.stringify(duplicateManager.botLogs(duplicateBot, 'debug')), /duplicate_login/)
    }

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
    rmSync(scriptDir, { recursive: true, force: true })
    mineflayer.createBot = originalCreateBot
    versions.ensureServerVersion = originalEnsure
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
