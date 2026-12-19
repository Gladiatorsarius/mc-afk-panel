'use strict'

const { World } = require('prismarine-viewer/viewer/lib/world')
const { getSectionGeometry } = require('prismarine-viewer/viewer/lib/models')
const { Vec3 } = require('vec3')

let world
let generation
let models
const dirty = new Map()
const revisions = new Map()
const geometryInFlight = new Set()
const MAX_IN_FLIGHT = 4
let geometrySequence = 0

function mark(x, y, z) {
  const position = [Math.floor(x / 16) * 16, Math.floor(y / 16) * 16, Math.floor(z / 16) * 16]
  const chunk = world.getColumn(position[0], position[2])
  if (!chunk?.sections[(position[1] - chunk.minY) / 16]) return
  dirty.set(position.join(','), position)
}

function markColumn(x, z, minY, height) {
  // Neighboring meshes share boundary faces and diagonal ambient occlusion.
  for (let y = minY - 16; y <= minY + height; y += 16) {
    for (let dz = -16; dz <= 16; dz += 16) {
      for (let dx = -16; dx <= 16; dx += 16) mark(x + dx, y, z + dz)
    }
  }
}

function affectedSections(value) {
  const base = Math.floor(value / 16) * 16
  const offset = value & 15
  return offset === 0 ? [base, base - 16] : offset === 15 ? [base, base + 16] : [base]
}

self.onmessage = async ({ data: { geometryDone, delivered, generation: next, frame, revision } }) => {
  if (geometryDone !== undefined) {
    geometryInFlight.delete(geometryDone)
    return
  }
  try {
    if (frame.type === 'reset') {
      dirty.clear()
      revisions.clear()
      generation = next
      world = frame.status === 'ready' ? new World(frame.version) : null
      if (world && !models) {
        // Reuse the parsed model tables across stream resets in this view.
        models = fetch('/viewer-assets/models.json').then(response => {
          if (!response.ok) throw new Error('Missing block models')
          return response.json()
        })
        await models
      }
    } else if (world && generation === next) {
      if (frame.type === 'chunk') {
        world.addColumn(frame.x, frame.z, frame.chunk)
        revisions.set(`${frame.x},${frame.z}`, revision)
        markColumn(frame.x, frame.z, frame.minY, frame.height)
      } else if (frame.type === 'unload') {
        const column = world.getColumn(frame.x, frame.z)
        world.removeColumn(frame.x, frame.z)
        revisions.delete(`${frame.x},${frame.z}`)
        if (column) {
          for (let y = column.minY; y < column.minY + column.worldHeight; y += 16) {
            dirty.delete(`${frame.x},${y},${frame.z}`)
          }
          markColumn(frame.x, frame.z, column.minY, column.worldHeight)
        }
      } else if (frame.type === 'blocks') {
        for (const [x, y, z, state] of frame.changes) {
          if (!world.setBlockStateId(new Vec3(x, y, z), state)) continue
          for (const sx of affectedSections(x)) {
            for (const sy of affectedSections(y)) {
              for (const sz of affectedSections(z)) mark(sx, sy, sz)
            }
          }
        }
      }
    }
    postMessage({ delivered })
  } catch {
    postMessage({ delivered, error: true })
  }
}

// Batch dirty sections, while keeping each worker turn short enough to receive
// newer block updates. The worker, not the panel host, builds the geometry.
let meshing = false
setInterval(async () => {
  if (meshing || !world || !dirty.size || geometryInFlight.size >= MAX_IN_FLIGHT) return
  meshing = true
  try {
    const blockModels = await models
    const start = performance.now()
    for (const [key, [x, y, z]] of dirty) {
      dirty.delete(key)
      if (world?.getColumn(x, z)) {
        world.minY = world.getColumn(x, z).minY
        const geometry = getSectionGeometry(x, y, z, world, blockModels)
        const Indices = geometry.positions.length / 3 > 65536 ? Uint32Array : Uint16Array
        geometry.indices = Indices.from(geometry.indices)
        const geometryId = ++geometrySequence
        geometryInFlight.add(geometryId)
        postMessage({ generation, revision: revisions.get(`${x},${z}`), key, x, z, geometry, geometryId }, [geometry.positions.buffer, geometry.normals.buffer, geometry.colors.buffer, geometry.uvs.buffer, geometry.indices.buffer])
      }
      if (geometryInFlight.size >= MAX_IN_FLIGHT || performance.now() - start >= 12) break
    }
  } catch {
    dirty.clear()
    postMessage({ generation, error: true })
  } finally {
    meshing = false
  }
}, 40)
