'use strict'

const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const mineflayer = require('mineflayer')
const auth = require('../agent/auth')
const versions = require('../agent/versions')
const { VersionProbeManager } = require('../agent/version-probe')
const { defaultVersionCheck } = require('../agent/bot-settings')

class FakeClient extends EventEmitter {
  constructor(options, onEnd) {
    super()
    this.options = options
    this.username = 'ProbeBot'
    this.ended = false
    this.onEnd = onEnd
  }
  end(reason) {
    if (this.ended) return
    this.ended = true
    if (this.onEnd) this.onEnd()
    this.emit('end', reason || 'probe ended')
  }
}

function fixture() {
  return {
    accounts: [{ id: 'account', label: 'Account', needsLogin: false }],
    servers: [{ id: 'server', host: '127.0.0.1', port: 25565, versionCheck: defaultVersionCheck() }],
    bots: []
  }
}

function managerFor(state, options = {}) {
  return new VersionProbeManager({
    state,
    saveNow: options.saveNow || (() => ({ committed: true })),
    save() {},
    changed() {},
    log() {},
    timeoutMs: options.timeoutMs || 50,
    cleanupTimeoutMs: options.cleanupTimeoutMs || 20
  })
}

async function waitFor(check, message, timeout = 3000) {
  const deadline = Date.now() + timeout
  while (!check()) {
    if (Date.now() > deadline) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function main() {
  const originalCreateBot = mineflayer.createBot
  const managers = []
  try {
    {
      const state = fixture()
      const manager = managerFor(state)
      managers.push(manager)
      const clients = []
      let active = 0
      let maxActive = 0
      mineflayer.createBot = (options) => {
        active += 1
        maxActive = Math.max(maxActive, active)
        const client = new FakeClient(options, () => { active -= 1 })
        clients.push(client)
        setImmediate(() => {
          if (options.version === '1.20.2') client.emit('kicked', 'Outdated client! Please use 1.20.1')
          else if (options.version === '1.20.3') client.emit('kicked', { translate: 'multiplayer.disconnect.outdated_client', with: ['1.20.4'] })
          else if (options.version === '1.20.4') client.emit('kicked', {
            type: 'compound',
            name: '',
            value: { translate: { type: 'string', value: 'multiplayer.disconnect.outdated_client' } }
          })
          else if (options.version === '1.20.5') client.end('differentVersionError')
          else if (options.version === '1.20.6') client.emit('kicked', JSON.stringify({
            bold: false,
            italic: false,
            color: 'red',
            extra: [{
              bold: true,
              color: 'dark_red',
              extra: [{ text: 'Outdated client! Please use 1.20.6' }]
            }]
          }))
          else client.emit('spawn')
        })
        return client
      }
      manager.start(state.servers[0], state.accounts[0])
      await waitFor(() => state.servers[0].versionCheck.lastRun.status === 'complete', 'complete probe did not finish')
      const check = state.servers[0].versionCheck
      assert.deepEqual(clients.map((client) => client.options.version), versions.probeTargets().map((target) => target.joinVersion))
      assert.deepEqual(check.lastRun.results.map((result) => result.version), versions.probeCandidates())
      assert.equal(clients[0].options.version, '1.20')
      assert.equal(clients.find((client, index) => check.lastRun.results[index].version === '1.21.2').options.version, '1.21.3')
      assert.equal(maxActive, 1, 'probe joins overlapped')
      assert.ok(clients.every((client) => client.ended), 'probe client was left connected')
      assert.ok(check.acceptedVersions.includes('1.20'))
      for (const version of ['1.20.2', '1.20.3', '1.20.4', '1.20.5', '1.20.6']) {
        assert.ok(!check.acceptedVersions.includes(version))
        assert.equal(check.lastRun.results.find((result) => result.version === version).outcome, 'rejected', `explicit protocol mismatch was not rejected: ${version}`)
      }
      assert.equal(check.lastRun.results.find((result) => result.version === '1.20.6').error, 'Outdated client! Please use 1.20.6')
      assert.equal(check.acceptedVersions.length, versions.probeCandidates().length - 5)
      assert.deepEqual(check.candidates, versions.probeCandidates())
      assert.ok(check.checkedAt > 0)
      assert.equal(state.accounts[0].needsLogin, false)
      assert.equal(await auth.runExclusive('account', async () => 'queue released'), 'queue released')
    }

    {
      const state = fixture()
      state.servers[0].versionCheck = { acceptedVersions: ['1.20'], checkedAt: 123, candidates: ['1.20'], lastRun: null }
      const manager = managerFor(state)
      managers.push(manager)
      let attempts = 0
      mineflayer.createBot = (options) => {
        attempts += 1
        const client = new FakeClient(options)
        setImmediate(() => {
          if (options.version === '1.20') client.emit('spawn')
          else client.emit('error', new Error('connect ECONNREFUSED'))
        })
        return client
      }
      manager.start(state.servers[0], state.accounts[0])
      await waitFor(() => state.servers[0].versionCheck.lastRun.status === 'partial', 'partial probe did not finish')
      const check = state.servers[0].versionCheck
      assert.equal(attempts, 2, 'inconclusive network failure did not stop the sweep')
      assert.equal(check.acceptedVersions[0], '1.20')
      assert.equal(check.checkedAt, 123, 'partial run replaced the completed timestamp')
      assert.deepEqual(check.candidates, ['1.20'], 'partial run replaced the completed candidate snapshot')
      assert.equal(check.lastRun.results[0].outcome, 'accepted')
      assert.equal(check.lastRun.results[1].outcome, 'inconclusive')
      assert.equal(check.lastRun.results.filter((result) => result.outcome === 'skipped').length, versions.probeCandidates().length - 2)
    }

    for (const { label, reason, expectedError } of [
      { label: 'account policy', reason: 'This account is not supported on this server' },
      { label: 'whitelist policy', reason: 'This client version is not supported for accounts that are not whitelisted' },
      { label: 'maintenance', reason: 'Client version not supported, maintenance mode.' },
      { label: 'plain-text NBT', reason: { type: 'compound', name: '', value: { text: { type: 'string', value: 'Client version not supported, maintenance mode.' } } }, expectedError: 'Client version not supported, maintenance mode.' },
      { label: 'styled policy', reason: JSON.stringify({
        bold: false,
        color: 'red',
        extra: [{ bold: true, color: 'dark_red', extra: [{ text: 'Client version not supported, maintenance mode.' }] }]
      }), expectedError: 'Client version not supported, maintenance mode.' },
      { label: 'unknown NBT translation', reason: { type: 'compound', name: '', value: { translate: { type: 'string', value: 'example.unknown' } } } }
    ]) {
      const state = fixture()
      state.servers[0].versionCheck = { acceptedVersions: ['1.20', '1.20.4'], checkedAt: 456, candidates: ['1.20', '1.20.4'], lastRun: null }
      const manager = managerFor(state)
      managers.push(manager)
      let attempts = 0
      mineflayer.createBot = (options) => {
        attempts += 1
        const client = new FakeClient(options)
        setImmediate(() => client.emit('kicked', reason))
        return client
      }
      manager.start(state.servers[0], state.accounts[0])
      await waitFor(() => state.servers[0].versionCheck.lastRun.status !== 'running', 'mixed-failure probe did not finish')
      const check = state.servers[0].versionCheck
      assert.equal(check.lastRun.status, 'failed', `mixed or unknown failure was treated as a complete protocol sweep: ${label}`)
      assert.equal(attempts, 1, 'mixed or unknown failure continued probing every version')
      assert.deepEqual(check.acceptedVersions, ['1.20', '1.20.4'], 'mixed or unknown failure erased accepted versions')
      assert.equal(check.checkedAt, 456, 'mixed or unknown failure replaced the completed timestamp')
      assert.deepEqual(check.candidates, ['1.20', '1.20.4'])
      assert.equal(check.lastRun.results[0].outcome, 'inconclusive')
      if (expectedError) assert.equal(check.lastRun.results[0].error, expectedError)
      assert.equal(check.lastRun.results.filter((result) => result.outcome === 'skipped').length, versions.probeCandidates().length - 1)
    }

    {
      const state = fixture()
      const manager = managerFor(state)
      managers.push(manager)
      mineflayer.createBot = (options) => {
        const client = new FakeClient(options)
        setImmediate(() => client.emit('error', new Error('getaddrinfo ENOTFOUND')))
        return client
      }
      manager.start(state.servers[0], state.accounts[0])
      await waitFor(() => state.servers[0].versionCheck.lastRun.status === 'failed', 'offline probe did not fail')
      assert.equal(state.servers[0].versionCheck.checkedAt, null)
      assert.deepEqual(state.servers[0].versionCheck.acceptedVersions, [])
    }

    {
      const state = fixture()
      const manager = managerFor(state)
      managers.push(manager)
      mineflayer.createBot = (options) => {
        const client = new FakeClient(options)
        setImmediate(() => options.onMsaCode({ user_code: 'must-not-be-shown' }))
        return client
      }
      manager.start(state.servers[0], state.accounts[0])
      await waitFor(() => state.servers[0].versionCheck.lastRun.status === 'failed', 'device-code probe did not stop')
      assert.equal(state.accounts[0].needsLogin, true)
      assert.equal(state.servers[0].versionCheck.lastRun.error, 'Microsoft sign-in required')
      assert.equal(await auth.runExclusive('account', async () => 'queue released'), 'queue released')
    }

    {
      const state = fixture()
      const manager = managerFor(state, { timeoutMs: 20 })
      managers.push(manager)
      let client
      mineflayer.createBot = (options) => {
        client = new FakeClient(options)
        return client
      }
      manager.start(state.servers[0], state.accounts[0])
      await waitFor(() => state.servers[0].versionCheck.lastRun.status === 'failed', 'probe timeout did not finish')
      assert.match(state.servers[0].versionCheck.lastRun.error, /timed out/)
      assert.equal(client.ended, true)
    }

    {
      const state = fixture()
      const manager = managerFor(state, { timeoutMs: 1000 })
      managers.push(manager)
      let client
      mineflayer.createBot = (options) => {
        client = new FakeClient(options)
        return client
      }
      manager.start(state.servers[0], state.accounts[0])
      await waitFor(() => manager.isServerActive('server') && client, 'probe did not become active')
      assert.equal(manager.hasConflict('account', state.servers[0]), true)
      assert.throws(() => manager.start(state.servers[0], state.accounts[0]), (err) => err.status === 409)
      manager.shutdown()
      assert.equal(client.ended, true)
      assert.equal(state.servers[0].versionCheck.lastRun.status, 'interrupted')
      assert.equal(manager.active.size, 0)
    }

    {
      const state = fixture()
      state.bots.push({ id: 'bot', name: 'Live bot', accountId: 'account', serverId: 'server', desiredState: 'running' })
      const manager = managerFor(state)
      managers.push(manager)
      assert.throws(() => manager.start(state.servers[0], state.accounts[0]), /stop Live bot/)
    }

    {
      const state = fixture()
      state.servers[0].versionCheck.lastRun = {
        status: 'running', candidates: ['1.20', '1.20.1'], results: [], currentVersion: '1.20'
      }
      const manager = managerFor(state)
      managers.push(manager)
      const run = state.servers[0].versionCheck.lastRun
      assert.equal(run.status, 'interrupted')
      assert.deepEqual(run.results.map((result) => result.outcome), ['skipped', 'skipped'])
      manager.shutdown()
    }

    console.log('version probe tests passed; all stable candidates are sequential, cleaned up and partial-safe')
  } finally {
    for (const manager of managers) manager.shutdown()
    mineflayer.createBot = originalCreateBot
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
