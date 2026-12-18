'use strict'

const VERSION = '1.21.8'
const RADIUS = 1
const INTERVAL = 125
const MAX_FRAME = 1024 * 1024
const MAX_UPDATES = 256
const SNAPSHOT_PAUSE = 500 // Send at most two new columns per second, per panel.
const OFFSETS = [[0, 0], [0, -1], [0, 1], [-1, 0], [1, 0], [-1, -1], [1, -1], [-1, 1], [1, 1]]

function cameraFor(bot) {
  const { x, y, z } = bot.entity?.position || {}
  const { yaw, pitch, eyeHeight } = bot.entity || {}
  if (![x, y, z, yaw, pitch].every(Number.isFinite)) return null
  return { x, y: y + (Number.isFinite(eyeHeight) ? eyeHeight : 1.62), z, yaw, pitch }
}

const EMPTY_LIGHT_MASK = { toLongArray: () => [] }
const EMPTY_GEOMETRY_FIELDS = Object.fromEntries([
  ['blockEntities', {}], ['skyLightMask', EMPTY_LIGHT_MASK], ['emptySkyLightMask', EMPTY_LIGHT_MASK],
  ['blockLightMask', EMPTY_LIGHT_MASK], ['emptyBlockLightMask', EMPTY_LIGHT_MASK],
  ['skyLightSections', []], ['blockLightSections', []]
].map(([key, value]) => [key, { value }]))

function serializableColumn(column) {
  // The preview uses its own lighting and has no block-entity details. Keep
  // prismarine-chunk's shape but omit light arrays and block-entity contents.
  return Object.create(column, EMPTY_GEOMETRY_FIELDS).toJson()
}

// One viewer per agent, across all bots and sessions. Never joins a server or
// asks the world to load data: getColumn is a synchronous, in-memory lookup.
function createLiveView({ now = Date.now, interval = INTERVAL } = {}) {
  let active = false

  function open(res, getBot) {
    if (active) return false
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no'
    })
    res.flushHeaders()
    active = true
    let attached = null
    let world = null
    let dimension = null
    let previousStatus
    let previousCamera
    let reset = false
    let overflow = false
    let lastWrite = now()
    let nextSnapshot = lastWrite
    const sent = new Map()
    const updates = new Map()
    let closed = false
    let blockedSince = null

    function onBlock(oldBlock, block) {
      if (reset || overflow || !block || block.stateId === oldBlock?.stateId) return
      const { x, y, z } = block.position
      if (!sent.has(`${Math.floor(x / 16)},${Math.floor(z / 16)}`)) return
      const key = `${x},${y},${z}`
      if (updates.size >= MAX_UPDATES && !updates.has(key)) {
        overflow = true
        return
      }
      updates.set(key, [x, y, z, block.stateId])
    }

    function onRespawn() { reset = true }

    function onColumnChanged(position) {
      const key = `${Math.floor(position.x / 16)},${Math.floor(position.z / 16)}`
      const previous = sent.get(key)
      // Mineflayer can apply a new chunk packet to the same column object.
      if (previous) previous.dirty = true
    }

    function detach() {
      if (!attached) return
      attached.off('blockUpdate', onBlock)
      attached.off('respawn', onRespawn)
      attached.off('chunkColumnLoad', onColumnChanged)
      attached.off('chunkColumnUnload', onColumnChanged)
      attached = null
    }

    function stop() {
      if (closed) return
      closed = true
      detach()
      clearInterval(timer)
      active = false
    }

    function write(frame) {
      const line = JSON.stringify(frame) + '\n'
      if (Buffer.byteLength(line) > MAX_FRAME) {
        // A freshly connected viewer always receives a fresh snapshot. Never
        // queue a world backlog behind a stalled browser or the panel proxy.
        res.destroy()
        stop()
        return false
      }
      lastWrite = now()
      if (!res.write(line)) blockedSince = lastWrite
      return true
    }

    function tick() {
      if (closed) return
      if (blockedSince !== null) {
        if (now() - blockedSince >= 2000 || overflow) {
          res.destroy()
          stop()
        }
        return
      }
      const bot = getBot()
      const camera = bot?.version === VERSION && bot.world && cameraFor(bot)
      const status = !bot ? 'offline' : bot.version !== VERSION ? 'unsupported' : !camera ? 'waiting' : 'ready'
      const nextBot = status === 'ready' ? bot : null
      const nextWorld = nextBot?.world || null
      const nextDimension = nextBot?.game?.dimension ?? null
      if (nextBot !== attached || nextWorld !== world || nextDimension !== dimension || status !== previousStatus || reset) {
        detach()
        attached = nextBot
        world = nextWorld
        dimension = nextDimension
        previousStatus = status
        previousCamera = null
        sent.clear()
        updates.clear()
        reset = false
        overflow = false
        if (attached) {
          attached.on('blockUpdate', onBlock)
          attached.on('respawn', onRespawn)
          attached.on('chunkColumnLoad', onColumnChanged)
          attached.on('chunkColumnUnload', onColumnChanged)
        }
        if (!write({ type: 'reset', status, version: bot?.version || null })) return
      }
      if (overflow) {
        res.destroy()
        stop()
        return
      }
      if (!attached) {
        if (now() - lastWrite >= 10000) write({ type: 'ping' })
        return
      }

      const cx = Math.floor(camera.x / 16)
      const cz = Math.floor(camera.z / 16)
      for (const [key, saved] of sent) {
        if (saved.dirty || Math.abs(saved.x - cx) > RADIUS || Math.abs(saved.z - cz) > RADIUS || world.getColumn(saved.x, saved.z) !== saved.column) {
          sent.delete(key)
          if (!write({ type: 'unload', x: saved.x * 16, z: saved.z * 16 })) return
        }
      }
      const changes = [...updates.values()].filter(([x, , z]) => sent.has(`${Math.floor(x / 16)},${Math.floor(z / 16)}`))
      updates.clear()
      if (changes.length && !write({ type: 'blocks', changes })) return
      if (!previousCamera || Object.keys(camera).some(key => camera[key] !== previousCamera[key])) {
        previousCamera = camera
        if (!write({ type: 'camera', ...camera })) return
      }
      if (now() >= nextSnapshot) {
        for (const [dx, dz] of OFFSETS) {
          const x = cx + dx
          const z = cz + dz
          const key = `${x},${z}`
          if (sent.has(key)) continue
          const column = world.getColumn(x, z)
          if (!column || !Number.isInteger(column.minY) || column.minY % 16 !== 0 ||
              !Number.isInteger(column.worldHeight) || column.worldHeight % 16 !== 0 ||
              column.worldHeight <= 0 || column.worldHeight > 384) continue
          nextSnapshot = now() + SNAPSHOT_PAUSE
          if (!write({ type: 'chunk', x: x * 16, z: z * 16, minY: column.minY, height: column.worldHeight, chunk: serializableColumn(column) })) return
          sent.set(key, { x, z, column })
          break
        }
      }
      if (now() - lastWrite >= 10000) write({ type: 'ping' })
    }

    function safeTick() {
      try { tick() } catch {
        res.destroy()
        stop()
      }
    }

    const timer = setInterval(safeTick, interval)
    res.on('drain', () => { blockedSince = null })
    res.once('close', stop)
    safeTick()
    return true
  }

  return { open }
}

module.exports = { createLiveView, VERSION }
