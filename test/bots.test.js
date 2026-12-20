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
  const scriptDir = mkdtempSync(join(tmpdir(), 'mc-bot-reconnect-'))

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
    assert.deepEqual(manager.botLogs(bot, 'chat').map((line) => line.text), ['first replacement message', 'second replacement message'])
    assert.doesNotMatch(JSON.stringify(manager.botLogs(bot, 'debug')), /stale|SYNTHETIC-CODE-MUST-NOT-LOG/)
    manager.stop(bot)
    manager.tick()
    assert.equal(bot.desiredState, 'stopped')
    assert.equal(manager.runtime(bot).status, 'offline')
    assert.equal(clients.length, 3)
    assert.equal(active(enabled), false, 'explicit bot stop left an active repeat')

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
