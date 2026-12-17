'use strict'

const assert = require('node:assert')
const minecraftData = require('minecraft-data')
const versions = require('../agent/versions')
const { startFakeStatusServer } = require('./fake-status-server')

async function main() {
  const candidates = versions.probeCandidates()
  assert.ok(candidates.includes('1.20'), 'stable 1.20 must be probed')
  assert.deepEqual(candidates, [
    '1.20', '1.20.1', '1.20.2', '1.20.3', '1.20.4', '1.20.5', '1.20.6',
    '1.21', '1.21.1', '1.21.2', '1.21.3', '1.21.4', '1.21.5', '1.21.6',
    '1.21.7', '1.21.8', '1.21.9', '1.21.10', '1.21.11',
    '26.1', '26.1.1', '26.1.2'
  ])
  assert.ok(!candidates.includes('1.19.4'))
  assert.ok(!candidates.some((version) => /snapshot|pre|rc/i.test(version)))
  assert.equal(versions.probeJoinVersion('1.20'), '1.20')
  assert.equal(versions.probeJoinVersion('1.21.2'), '1.21.3')
  assert.equal(versions.probeJoinVersion('1.21.7'), '1.21.8')
  assert.equal(versions.probeJoinVersion('1.21.10'), '1.21.10')
  for (const target of versions.probeTargets()) {
    assert.equal(minecraftData(target.joinVersion).version.version, target.protocol, `${target.version} uses the wrong protocol`)
  }
  const server = { versionCheck: { acceptedVersions: ['1.20', '1.20.1', '26.2', 'not-a-version'] } }
  assert.deepEqual(versions.acceptedVersions(server), ['1.20', '1.20.1'])
  assert.equal(versions.isAcceptedVersion(server, '1.20'), true)
  assert.equal(versions.isAcceptedVersion(server, '1.20.2'), false)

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

  console.log('versions tests passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
