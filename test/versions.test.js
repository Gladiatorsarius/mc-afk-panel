'use strict'

const assert = require('node:assert')
const mc = require('minecraft-protocol')
const minecraftData = require('minecraft-data')
const versions = require('../agent/versions')
const { startFakeStatusServer } = require('./fake-status-server')

// A real handshake against a local Minecraft server: the protocol the server
// sees must be the one the chosen version advertises.
async function assertRealHandshake(pin) {
  const joinVersion = versions.joinVersionFor(pin)
  assert.ok(joinVersion, `${pin} must be joinable`)
  const target = versions.joinTargets().find((item) => item.version === pin)
  const server = mc.createServer({ 'online-mode': false, version: joinVersion, port: 0, host: '127.0.0.1' })
  await new Promise((resolve) => server.socketServer.once('listening', resolve))
  const port = server.socketServer.address().port
  const seen = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no handshake for ${pin}`)), 8000)
    server.once('login', (client) => { clearTimeout(timer); resolve(client.protocolVersion) })
  })
  const client = mc.createClient({ host: '127.0.0.1', port, username: 'VersionProbe', auth: 'offline', version: joinVersion })
  client.on('error', () => {})
  try {
    assert.equal(await seen, target.protocol, `${pin} did not join with its own protocol`)
  } finally {
    try { client.end() } catch {}
    // close()'s callback can be skipped once nothing is listening; never hang on it.
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1000)
      server.close(() => { clearTimeout(timer); resolve() })
    })
  }
}

async function main() {
  const candidates = versions.supportedVersions()
  assert.ok(candidates.includes('1.20'), 'stable 1.20 must be probed')
  assert.deepEqual(candidates, [
    '1.20', '1.20.1', '1.20.2', '1.20.3', '1.20.4', '1.20.5', '1.20.6',
    '1.21', '1.21.1', '1.21.2', '1.21.3', '1.21.4', '1.21.5', '1.21.6',
    '1.21.7', '1.21.8', '1.21.9', '1.21.10', '1.21.11',
    '26.1', '26.1.1', '26.1.2'
  ])
  assert.ok(!candidates.includes('1.19.4'))
  assert.ok(!candidates.some((version) => /snapshot|pre|rc/i.test(version)))
  assert.equal(versions.joinVersionFor('1.20'), '1.20')
  assert.equal(versions.joinVersionFor('1.21.2'), '1.21.3')
  assert.equal(versions.joinVersionFor('1.21.7'), '1.21.8')
  assert.equal(versions.joinVersionFor('1.21.10'), '1.21.10')
  for (const target of versions.joinTargets()) {
    assert.equal(minecraftData(target.joinVersion).version.version, target.protocol, `${target.version} uses the wrong protocol`)
  }
  assert.equal(versions.isSupportedVersion('1.20'), true)
  assert.equal(versions.isSupportedVersion('1.19.4'), false, 'a version below the supported range must not be offered')
  assert.equal(versions.isSupportedVersion('26.2'), false, 'a version newer than Mineflayer must not be offered')
  assert.equal(versions.isSupportedVersion(null), false)
  assert.equal(versions.joinVersionFor('not-a-version'), null)

  const latest = versions.resolveProtocol(versions.latestProtocol)
  assert.equal(latest.protocol, versions.latestProtocol)
  assert.equal(latest.clamped, false)
  assert.ok(latest.version.startsWith(versions.latestSupportedVersion), `latest resolved to ${latest.version}`)

  const clamped = versions.resolveProtocol(versions.latestProtocol + 1)
  assert.equal(clamped.version, versions.latestSupportedVersion)
  assert.equal(clamped.clamped, true)

  const known = versions.resolveProtocol(765)
  assert.equal(known.version, '1.20.4')
  assert.equal(known.clamped, false)

  const oldest = versions.resolveProtocol(versions.oldestProtocol)
  assert.ok(/^1\.8\./.test(oldest.version), `oldest resolved to ${oldest.version}`)

  assert.throws(() => versions.resolveProtocol(versions.oldestProtocol - 1), /older than the oldest supported/)
  assert.throws(() => versions.resolveProtocol(0), /invalid protocol/)
  assert.throws(() => versions.resolveProtocol('nope'), /invalid protocol/)

  const fake = await startFakeStatusServer({ protocol: versions.latestProtocol + 7, version: '26.2' })
  try {
    const status = await versions.ping('127.0.0.1', fake.port)
    assert.equal(status.protocol, versions.latestProtocol + 7)
    assert.equal(status.name, '26.2')

    const server = { host: '127.0.0.1', port: fake.port }
    const result = await versions.refreshServer(server)
    assert.equal(server.version, versions.latestSupportedVersion)
    assert.equal(server.protocol, versions.latestProtocol + 7)
    assert.equal(server.clamped, true)
    assert.equal(result.version, versions.latestSupportedVersion)
    assert.equal(result.protocol, versions.latestProtocol + 7)
    assert.ok(server.lastPing > 0)
  } finally {
    await fake.close()
  }

  await assert.rejects(versions.ping('127.0.0.1', 1, 1500))

  for (const pin of ['1.20', '1.21.2', '26.1.2']) await assertRealHandshake(pin)

  console.log('versions tests passed; every offered version joins with its own protocol')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
