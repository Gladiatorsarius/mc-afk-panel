'use strict'

const assert = require('node:assert/strict')
const { mkdtemp, mkdir, readFile, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { PNG } = require('pngjs')
const { prepareArt } = require('../scripts/prepare-viewer-art')
const { buildViewer } = require('../scripts/build-viewer')

const sides = ['up', 'down', 'north', 'south', 'west', 'east']

test('local Java block art converts to the supported baked pair without a vanilla asset download', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'viewer-art-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const assets = path.join(root, 'minecraft')
  const output = path.join(root, 'art')
  async function add(file, content) {
    const destination = path.join(assets, file)
    await mkdir(path.dirname(destination), { recursive: true })
    await writeFile(destination, Buffer.isBuffer(content) ? content : JSON.stringify(content))
  }
  async function texture(name, color) {
    const png = new PNG({ width: 16, height: 16 })
    for (let i = 0; i < png.data.length; i += 4) png.data.set(color, i)
    await add(`textures/block/${name}.png`, PNG.sync.write(png))
  }
  await texture('red_test', [201, 56, 82, 255])
  await texture('blue_test', [71, 98, 201, 255])
  await add('models/block/cube_all.json', {
    textures: { particle: '#all' },
    elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces: Object.fromEntries(sides.map(side => [side, { texture: '#all', cullface: side }])) }]
  })
  await add('models/block/red_test.json', { parent: 'minecraft:block/cube_all', textures: { all: 'minecraft:block/red_test' } })
  await add('models/block/blue_test.json', { parent: 'block/cube_all', textures: { all: 'block/blue_test' } })
  await add('models/block/cycle.json', { parent: 'block/cycle' })
  await add('blockstates/red_wool.json', { variants: { '': { model: 'minecraft:block/red_test' } } })
  await add('blockstates/blue_wool.json', { multipart: [{ apply: { model: 'block/blue_test' } }] })
  await add('blockstates/stone.json', { variants: { '': { model: 'block/cycle' } } })
  assert.deepEqual(await prepareArt(assets, output), { converted: 2, skipped: ['stone'] })
  const atlas = PNG.sync.read(await readFile(path.join(output, 'atlas.png')))
  const models = JSON.parse(await readFile(path.join(output, 'models.json')))
  function color(texture) {
    const offset = ((Math.round(texture.v * atlas.width) + 1) * atlas.width + Math.round(texture.u * atlas.width) + 1) * 4
    return [...atlas.data.subarray(offset, offset + 4)]
  }
  assert.deepEqual(color(models.red_wool.variants[''].model.textures.particle), [201, 56, 82, 255])
  assert.deepEqual(color(models.blue_wool.multipart[0].apply.model.textures.particle), [71, 98, 201, 255])
  assert.ok(models.missing_texture)
  assert.equal(models.stone, undefined)
  await buildViewer({ output: path.join(root, 'viewer-assets'), artDirectory: output })
  assert.deepEqual(await readFile(path.join(root, 'viewer-assets', 'atlas.png')), await readFile(path.join(output, 'atlas.png')))
  await assert.rejects(prepareArt(assets, output), { code: 'EEXIST' })
})
