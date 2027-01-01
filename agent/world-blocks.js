'use strict'

// Which blocks actually stand around the bot. The Live View paints a magenta
// placeholder for a block it has no model or texture for, and a colour in a
// screenshot cannot say which block that is; this answers it by name.

const MAX_RADIUS = 16
const MAX_ENTRIES = 400
const AIR = new Set(['air', 'cave_air', 'void_air'])

function blockCountsNear(bot, radius = 8) {
  const position = bot?.entity?.position
  const world = bot?.world
  const byState = bot?.registry?.blocksByStateId
  if (!position || !world || typeof world.getBlockStateId !== 'function' || !byState) return null
  if (![position.x, position.y, position.z].every(Number.isFinite)) return null
  const limit = Math.max(1, Math.min(MAX_RADIUS, Math.trunc(Number(radius)) || 8))
  const counts = new Map()
  let total = 0
  const origin = { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) }
  for (let dy = -limit; dy <= limit; dy++) {
    for (let dz = -limit; dz <= limit; dz++) {
      for (let dx = -limit; dx <= limit; dx++) {
        let name
        try {
          const state = world.getBlockStateId({ x: origin.x + dx, y: origin.y + dy, z: origin.z + dz })
          name = byState[state]?.name
        } catch {
          continue
        }
        if (typeof name !== 'string' || AIR.has(name)) continue
        total++
        counts.set(name, (counts.get(name) || 0) + 1)
      }
    }
  }
  const blocks = [...counts].sort((a, b) => b[1] - a[1]).slice(0, MAX_ENTRIES).map(([name, count]) => ({ name, count }))
  return { center: origin, radius: limit, total, blocks }
}

module.exports = { blockCountsNear, MAX_RADIUS }
