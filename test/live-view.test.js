'use strict'

const assert = require('node:assert/strict')
const { EventEmitter, once } = require('node:events')
const { setTimeout: wait } = require('node:timers/promises')
const { test } = require('node:test')
const { createLiveView, VERSION } = require('../agent/live-view')
const Chunk = require('prismarine-chunk')(VERSION)
const { Vec3 } = require('vec3')

class Response extends EventEmitter {
  frames = []
  writes = true
  writeHead(status, headers) { this.status = status; this.headers = headers }
  flushHeaders() {}
  write(frame) { this.frames.push(JSON.parse(frame)); return this.writes }
  destroy() { this.emit('close') }
}

function fixture() {
  const columns = new Map()
  const bot = Object.assign(new EventEmitter(), {
    version: VERSION,
    game: { dimension: 'overworld' },
    entity: { position: { x: -0.5, y: -40, z: 0.5 }, yaw: 1, pitch: -0.2 },
    world: { getColumn: (x, z) => columns.get(`${x},${z}`) }
  })
  return { bot, columns }
}

async function until(predicate) {
  const deadline = Date.now() + 3000
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'timed out waiting for viewer frame')
    await wait(5)
  }
}

test('one viewer; radius, legacy-negative world coordinates, and clean snapshots', async () => {
  const { bot, columns } = fixture()
  const center = new Chunk()
  const lit = new Vec3(1, -40, 2)
  center.setSkyLight(lit, 13)
  center.setBlockLight(lit, 10)
  center.blockEntities = { '1,2,3': { inventory: 'not world geometry' } }
  columns.set('-1,0', center)
  columns.set('2,0', new Chunk())
  const res = new Response()
  let now = 0
  let selected = bot
  const view = createLiveView({ now: () => now, interval: 5 })
  assert.ok(view.open(res, () => selected))
  try {
    assert.equal(view.open(new Response(), () => bot), false)
    assert.equal(res.headers['Content-Type'], 'application/x-ndjson')
    assert.deepEqual(res.frames.map(({ type }) => type), ['reset', 'camera', 'chunk'])
    const [reset, camera, chunk] = res.frames
    assert.equal(reset.status, 'ready')
    assert.equal(camera.x, -0.5)
    assert.equal(camera.y, -40 + 1.62)
    assert.equal(camera.yaw, 1)
    assert.equal(camera.pitch, -0.2)
    assert.equal(chunk.x, -16)
    assert.equal(chunk.z, 0)
    assert.equal(chunk.minY, -64)
    assert.equal(chunk.height, 384)
    assert.deepEqual(JSON.parse(chunk.chunk).blockEntities, {})
    assert.deepEqual(JSON.parse(chunk.chunk).skyLightSections, [])
    const reconstructed = Chunk.fromJson(chunk.chunk)
    assert.equal(reconstructed.getBlockLight(lit), 0)
    assert.equal(reconstructed.getSkyLight(lit), 0)
    assert.equal(center.getBlockLight(lit), 10)
    assert.equal(center.getSkyLight(lit), 13)
    assert.ok(center.blockEntities['1,2,3'])

    const position = { x: -1, y: -40, z: 0 }
    bot.emit('blockUpdate', { stateId: 1 }, { position, stateId: 2 })
    bot.emit('blockUpdate', { stateId: 2 }, { position, stateId: 3 })
    bot.emit('blockUpdate', null, { position: { ...position, x: 33 }, stateId: 4 })
    now += 500
    await until(() => res.frames.length === 4)
    assert.deepEqual(res.frames[3], { type: 'blocks', changes: [[-1, -40, 0, 3]] })

    bot.entity.position.x = 34
    await until(() => res.frames.length >= 7)
    assert.deepEqual(res.frames.slice(4).map(({ type }) => type), ['unload', 'camera', 'chunk'])
    assert.equal(res.frames[6].x, 32)

    // A fresh map_chunk packet can replace data in the very same column.
    const reused = columns.get('2,0')
    reused.setBlockStateId(new Vec3(1, -38, 0), 1)
    bot.emit('chunkColumnLoad', new Vec3(32, 0, 0))
    now += 500
    await until(() => res.frames.length >= 9)
    assert.deepEqual(res.frames.slice(7).map(({ type }) => type), ['unload', 'chunk'])
    assert.equal(Chunk.fromJson(res.frames[8].chunk).getBlockStateId(new Vec3(1, -38, 0)), 1)

    // A dimension change can reuse the same bot/world object in Mineflayer.
    bot.game.dimension = 'the_nether'
    bot.emit('respawn')
    columns.clear()
    await until(() => res.frames.length >= 11)
    assert.deepEqual(res.frames.slice(9).map(({ type }) => type), ['reset', 'camera'])
    selected = null
    await until(() => res.frames.at(-1).status === 'offline')
    assert.equal(bot.listenerCount('blockUpdate'), 0)
    assert.equal(bot.listenerCount('respawn'), 0)
    assert.equal(bot.listenerCount('chunkColumnLoad'), 0)
    assert.equal(bot.listenerCount('chunkColumnUnload'), 0)
    selected = Object.assign(fixture().bot, { version: '26.1.2' })
    await until(() => res.frames.at(-1).status === 'unsupported')
    assert.equal(selected.listenerCount('blockUpdate'), 0)
    selected = fixture().bot
    await until(() => res.frames.at(-2)?.status === 'ready')
    assert.equal(selected.listenerCount('blockUpdate'), 1)
  } finally {
    res.destroy()
  }
  assert.equal(selected.listenerCount('blockUpdate'), 0)
  const next = new Response()
  assert.ok(view.open(next, () => null))
  next.destroy()
})

test('one large write may drain normally; a stalled or flooded stream relinquishes its slot', async () => {
  const { bot, columns } = fixture()
  columns.set('-1,0', new Chunk())
  let now = 0
  const view = createLiveView({ now: () => now, interval: 5 })
  const res = new Response()
  res.writes = false
  const closed = once(res, 'close')
  assert.ok(view.open(res, () => bot))
  try {
    await wait(20)
    assert.equal(view.open(new Response(), () => bot), false)
    assert.equal(res.frames.length, 3)
    res.writes = true
    res.emit('drain')
    bot.entity.yaw++
    await until(() => res.frames.length === 4)
    assert.equal(res.frames.at(-1).yaw, 2)
    for (let y = -64; y < 193; y++) {
      bot.emit('blockUpdate', null, { position: { x: -1, y, z: 0 }, stateId: 2 })
    }
    await closed
    assert.equal(bot.listenerCount('blockUpdate'), 0)
    const next = new Response()
    next.writes = false
    const nextClosed = once(next, 'close')
    assert.ok(view.open(next, () => bot))
    now = 2100
    await nextClosed
    assert.equal(bot.listenerCount('blockUpdate'), 0)
  } finally {
    res.destroy()
  }
})
