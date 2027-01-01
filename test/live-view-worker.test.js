'use strict'

const assert = require('node:assert/strict')
const { mkdir, mkdtemp, readFile, writeFile, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { buildViewer } = require('../scripts/build-viewer')
const { gunzipSync } = require('node:zlib')
const path = require('node:path')
const { Worker } = require('node:worker_threads')
const { test } = require('node:test')
const { Vec3 } = require('vec3')
const { VERSION } = require('../agent/live-view')
const syntheticModels = require('./fixtures/live-view-models')

test('viewer rebuild replaces old art, and the built worker meshes and updates 1.21.8 blocks', { timeout: 8000 }, async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), 'panel-viewer-test-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const directory = path.join(temp, 'viewer-assets')
  const artDirectory = path.join(temp, 'local-art')
  await mkdir(artDirectory)
  // A tiny, original stripe atlas paired with the original model fixture.
  const encodedAtlas = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAQCAIAAAAphe5+AAAARUlEQVR4nGPcU3WagRRwiu8gSeoddh8iSX2rSiFJ6plIUj0IwagHBhqMemCgwagHBhqMemCgwagHBhqMemCgwagHBhoAAOUOBpHT3qRBAAAAAElFTkSuQmCC'
  const atlas = Buffer.from(encodedAtlas, 'base64')
  await writeFile(path.join(artDirectory, 'atlas.png'), atlas)
  await writeFile(path.join(artDirectory, 'models.json'), JSON.stringify(syntheticModels))
  await buildViewer({ output: directory, artDirectory })
  assert.deepEqual(await readFile(path.join(directory, 'atlas.png')), atlas)
  await assert.rejects(buildViewer({ output: directory, artDirectory: path.join(temp, 'absent') }), { code: 'ENOENT' })
  assert.deepEqual(await readFile(path.join(directory, 'atlas.png')), atlas)
  await buildViewer({ output: directory })
  assert.notDeepEqual(await readFile(path.join(directory, 'atlas.png')), atlas)
  const defaultModels = await readFile(path.join(directory, 'models.json'))
  assert.deepEqual(gunzipSync(await readFile(path.join(directory, 'models.json.gz'))), defaultModels)
  const defaultModelTable = JSON.parse(defaultModels)
  assert.ok(defaultModelTable.missing_texture)
  assert.notDeepEqual(defaultModelTable.red_wool, defaultModelTable.blue_wool)
  // The packaged 1.21.8 tables predate a few late 1.21.8 blocks, so check a
  // representative block that the packaged art does carry.
  assert.ok(defaultModelTable.stone_bricks)
  assert.notDeepEqual(defaultModelTable.stone_bricks, defaultModelTable.red_wool)

  const Chunk = require('prismarine-chunk')(VERSION)
  const { blocksByName } = require('minecraft-data')(VERSION)
  const chunk = new Chunk({ minY: -96, worldHeight: 384 })
  chunk.setBlockStateId(new Vec3(8, -20, 4), blocksByName.red_wool.defaultState)
  const workerCode = await readFile(path.join(directory, 'worker.js'), 'utf8')
  // Exercise the exact browser artifact without requiring Chrome for Node CI.
  const shim = `
    globalThis.self = globalThis
    const { parentPort, workerData } = require('node:worker_threads')
    globalThis.fetch = async () => ({ ok: true, json: async () => workerData })
    globalThis.postMessage = (...args) => parentPort.postMessage(...args)
    parentPort.on('message', data => self.onmessage({ data }))
  `
  const worker = new Worker(`${shim}\n${workerCode}`, { eval: true, workerData: defaultModelTable })
  const send = (frame, generation = 1, revision = 1, delivered = 1) => worker.postMessage({ frame, generation, revision, delivered })
  const stalled = []
  let reading = false
  const accept = report => {
    if (report.geometryId === undefined) return
    if (reading) worker.postMessage({ geometryDone: report.geometryId })
    else stalled.push(report.geometryId)
  }
  worker.on('message', accept)
  function mesh(key = '0,-32,0') {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('Timed out waiting for underground mesh')), 3000)
      const receive = report => {
        if (report.error) finish(new Error('Browser worker reported a rendering error'))
        else if (report.key === key) finish(null, report)
      }
      function finish(error, value) {
        clearTimeout(timer)
        worker.off('error', finish)
        worker.off('message', receive)
        if (error) reject(error)
        else resolve(value)
      }
      worker.once('error', finish)
      worker.on('message', receive)
    })
  }
  try {
    send({ type: 'reset', status: 'ready', version: VERSION })
    send({ type: 'chunk', x: 0, z: 0, minY: -96, height: 384, chunk: chunk.toJson() })
    const deadline = Date.now() + 2500
    while (stalled.length < 4 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(stalled.length, 4)
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(stalled.length, 4, 'the worker must stop sending when the renderer is behind')
    const initial = mesh()
    reading = true
    for (const geometryDone of stalled) worker.postMessage({ geometryDone })
    const before = await initial
    assert.equal(before.generation, 1)
    assert.equal(before.revision, 1)
    assert.ok(before.geometry.indices.length > 0)
    const change = mesh()
    send({ type: 'blocks', changes: [[8, -20, 4, blocksByName.blue_wool.defaultState]] })
    const after = await change
    assert.deepEqual(after.geometry.positions, before.geometry.positions)
    assert.notDeepEqual(after.geometry.uvs, before.geometry.uvs)

    // An edit at the X/Y/Z corner must refresh a diagonal neighboring mesh.
    const diagonal = new Chunk({ minY: -96, worldHeight: 384 })
    diagonal.setBlockStateId(new Vec3(0, -16, 0), blocksByName.stone.defaultState)
    const diagonalKey = '16,-16,16'
    const initialDiagonal = mesh(diagonalKey)
    send({ type: 'chunk', x: 16, z: 16, minY: -96, height: 384, chunk: diagonal.toJson() }, 1, 2)
    assert.equal((await initialDiagonal).revision, 2)
    const dirtyDiagonal = mesh(diagonalKey)
    send({ type: 'blocks', changes: [[15, -17, 15, blocksByName.red_wool.defaultState]] })
    assert.equal((await dirtyDiagonal).revision, 2)
  } finally {
    await worker.terminate()
  }
})
