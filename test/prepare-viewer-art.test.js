'use strict'

const assert = require('node:assert/strict')
const { mkdtemp, mkdir, readFile, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { PNG } = require('pngjs')
const { prepareArt, emptyModel } = require('../scripts/prepare-viewer-art')
const { buildViewer } = require('../scripts/build-viewer')
const { cubeFromTemplate, shapeTexture } = require('../scripts/minecraft-assets-art')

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
  // Air, light, barrier and friends are drawn as nothing. Baking them as a cube
  // is what painted magenta over a decorated server's spawn.
  for (const name of ['air', 'cave_air', 'void_air', 'light', 'barrier', 'structure_void']) {
    assert.ok(models[name], `${name} should still have a model`)
    for (const variant of Object.values(models[name].variants)) {
      for (const part of Array.isArray(variant) ? variant : [variant]) assert.deepEqual(part.model.elements, [])
    }
  }
  await buildViewer({ output: path.join(root, 'viewer-assets'), artDirectory: output })
  assert.deepEqual(await readFile(path.join(root, 'viewer-assets', 'atlas.png')), await readFile(path.join(output, 'atlas.png')))
  await assert.rejects(prepareArt(assets, output), { code: 'EEXIST' })
})

test('stripping a model keeps the variant keys its block states ask for', () => {
  const model = {
    variants: {
      'level=15,waterlogged=false': { model: { elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces: {} }] } },
      'level=0,waterlogged=false': [{ model: { elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces: {} }] } }]
    }
  }
  const empty = emptyModel(model)
  assert.deepEqual(Object.keys(empty.variants), Object.keys(model.variants))
  assert.deepEqual(empty.variants['level=15,waterlogged=false'].model.elements, [])
  assert.deepEqual(empty.variants['level=0,waterlogged=false'][0].model.elements, [])
  // The source model is left alone for the caller that keeps using it.
  assert.equal(model.variants['level=15,waterlogged=false'].model.elements.length, 1)
})

test('a block the packaged tables skip wears its own texture on the placeholder cube', () => {
  const uv = (u) => ({ u, v: 0.5, su: 0.01, sv: 0.01 })
  const textures = { pale_oak_planks: uv(0.1), pale_oak_log: uv(0.2), pale_oak_log_top: uv(0.3) }
  const template = {
    variants: {
      normal: {
        model: {
          textures: { all: uv(0) },
          elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces: Object.fromEntries(sides.map(side => [side, { texture: { ...uv(0), bu: 1, bv: 1 } }])) }]
        }
      }
    }
  }
  const planks = cubeFromTemplate(template, 'pale_oak_planks', textures)
  // The cube answers to the empty variant, the one a block with properties asks for.
  assert.deepEqual(Object.keys(planks.variants), [''])
  const part = planks.variants[''][0].model
  assert.equal(part.textures.all.u, 0.1)
  for (const side of sides) assert.equal(part.elements[0].faces[side].texture.u, 0.1)
  const log = cubeFromTemplate(template, 'pale_oak_log', textures)
  const faces = log.variants[''][0].model.elements[0].faces
  assert.equal(faces.up.texture.u, 0.3)
  assert.equal(faces.north.texture.u, 0.2)
  assert.equal(template.variants.normal.model.textures.all.u, 0)
  assert.equal(template.variants.normal.model.elements[0].faces.up.texture.u, 0)
})

test('a shape block borrows its family material, a block with nothing keeps the placeholder', () => {
  const textures = { pale_oak_planks: {}, pale_oak_log: {}, pale_oak_log_top: {}, stone: {} }
  assert.equal(shapeTexture('pale_oak_planks', textures), 'pale_oak_planks')
  assert.equal(shapeTexture('pale_oak_stairs', textures), 'pale_oak_planks')
  assert.equal(shapeTexture('pale_oak_slab', textures), 'pale_oak_planks')
  assert.equal(shapeTexture('pale_oak_fence_gate', textures), 'pale_oak_planks')
  assert.equal(shapeTexture('pale_oak_trapdoor', textures), 'pale_oak_planks')
  assert.equal(shapeTexture('pale_oak_wall_sign', textures), 'pale_oak_planks')
  assert.equal(shapeTexture('pale_oak_wood', textures), 'pale_oak_log')
  assert.equal(shapeTexture('crimson_hyphae', { crimson_stem: {} }), null)
  assert.equal(shapeTexture('white_bed', textures), null)
  assert.equal(shapeTexture('stone', textures), 'stone')
})
