'use strict'

const minecraftData = require('minecraft-data')
const mineflayer = require('mineflayer')
const mc = require('minecraft-protocol')

const LATEST = mineflayer.latestSupportedVersion
const OLDEST = mineflayer.oldestSupportedVersion
const PC = minecraftData.versionsByMinecraftVersion.pc
const LATEST_PROTOCOL = PC[LATEST].version
const OLDEST_PROTOCOL = PC[OLDEST].version
// Old entries in minecraft-data have no releaseType; snapshots are marked.
const RELEASES = minecraftData.versions.pc.filter((entry) => entry.releaseType !== 'snapshot')

// Every stable release Mineflayer can actually load, including patch aliases
// omitted from Mineflayer's testedVersions and minecraft-protocol's list.
function probeTargets() {
  const cutoff = PC['1.20'].dataVersion
  const releases = RELEASES
    .filter((entry) => entry.releaseType === 'release' && entry.dataVersion >= cutoff)
    .sort((a, b) => a.dataVersion - b.dataVersion)
  const targets = []
  for (const entry of releases) {
    // Some patch aliases fall back to an older major-version dataset. Join with
    // an installed representative that really speaks the advertised protocol.
    const representatives = [entry, ...releases.filter((item) => item.version === entry.version).reverse()]
    for (const representative of representatives) {
      const data = minecraftData(representative.minecraftVersion)
      if (!data || !data.version || !data.protocol || data.version.version !== entry.version) continue
      const version = data.version
      if (version['<'](OLDEST)) continue
      if (version['>'](LATEST) && version.version !== LATEST_PROTOCOL) continue
      targets.push({ version: entry.minecraftVersion, joinVersion: representative.minecraftVersion, protocol: entry.version })
      break
    }
  }
  return targets
}

function probeCandidates() {
  return probeTargets().map((target) => target.version)
}

function probeJoinVersion(version) {
  const target = probeTargets().find((item) => item.version === version)
  return target ? target.joinVersion : null
}

function acceptedVersions(server) {
  const accepted = server && server.versionCheck && server.versionCheck.acceptedVersions
  if (!Array.isArray(accepted)) return []
  const candidates = new Set(probeCandidates())
  return accepted.filter((version) => candidates.has(version))
}

function isAcceptedVersion(server, version) {
  return typeof version === 'string' && acceptedVersions(server).includes(version)
}

// protocol -> concrete Minecraft version. Newer than the newest supported
// clamps to mineflayer's latest; older than the oldest supported fails; a
// protocol with no supported release fails instead of guessing.
function resolveProtocol(protocol) {
  const value = Number(protocol)
  if (!Number.isInteger(value) || value <= 0) throw new Error(`invalid protocol ${protocol}`)
  if (value > LATEST_PROTOCOL) {
    return { version: LATEST, protocol: LATEST_PROTOCOL, clamped: true }
  }
  if (value < OLDEST_PROTOCOL) {
    throw new Error(`protocol ${value} is older than the oldest supported version (${OLDEST})`)
  }
  const match = RELEASES.find((entry) => entry.version === value && entry.version <= LATEST_PROTOCOL)
  if (!match) throw new Error(`protocol ${value} has no supported release version`)
  return { version: match.minecraftVersion, protocol: value, clamped: false }
}

function ping(host, port, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    const timer = setTimeout(() => finish(reject, new Error(`status ping timed out after ${timeoutMs / 1000}s`)), timeoutMs)
    try {
      mc.ping({ host, port, closeTimeout: timeoutMs, noPongTimeout: 3000 }, (err, data) => {
        if (err) return finish(reject, new Error(err.message || String(err)))
        if (!data || !data.version || !data.version.protocol) return finish(reject, new Error('status response has no version'))
        finish(resolve, {
          protocol: data.version.protocol,
          name: data.version.name || '',
          players: data.players ? data.players.online : 0,
          maxPlayers: data.players ? data.players.max : 0,
          motd: typeof data.description === 'string' ? data.description : (data.description && data.description.text) || ''
        })
      })
    } catch (err) {
      finish(reject, err)
    }
  })
}

// Ping, resolve and update the stored server record in place.
async function refreshServer(server) {
  const status = await ping(server.host, server.port)
  const resolved = resolveProtocol(status.protocol)
  server.protocol = status.protocol
  server.version = resolved.version
  server.clamped = resolved.clamped
  server.lastPing = Date.now()
  server.lastError = null
  return { ...status, ...resolved, protocol: status.protocol }
}

// Re-resolve after a version error or when the stored ping is older than
// 10 minutes. Automatic retries otherwise reuse the stored value.
async function ensureServerVersion(server, force) {
  const stale = !server.version || !server.lastPing || Date.now() - server.lastPing > 10 * 60 * 1000
  if (force || stale) return refreshServer(server)
  return { version: server.version, protocol: server.protocol, cached: true }
}

module.exports = {
  latestSupportedVersion: LATEST,
  oldestSupportedVersion: OLDEST,
  latestProtocol: LATEST_PROTOCOL,
  oldestProtocol: OLDEST_PROTOCOL,
  resolveProtocol,
  probeTargets,
  probeCandidates,
  probeJoinVersion,
  acceptedVersions,
  isAcceptedVersion,
  ping,
  refreshServer,
  ensureServerVersion
}
