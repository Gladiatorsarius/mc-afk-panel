'use strict'

const assert = require('node:assert')
const versions = require('../agent/versions')
const { startFakeStatusServer } = require('./fake-status-server')

async function main() {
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
