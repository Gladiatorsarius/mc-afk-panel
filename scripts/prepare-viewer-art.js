'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { PNG } = require('pngjs')
const { prepareBlocksStates } = require('prismarine-viewer/viewer/lib/modelsBuilder')
const { VERSION } = require('../agent/live-view')

const TILE = 16
const ID = /^[a-z0-9_-]+$/
const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex')
// Blocks the game draws as nothing. Baking them as a cube paints solid magenta
// where the map shows empty space, which is what a decorated server's spawn is
// full of (light blocks especially).
const INVISIBLE_BLOCKS = ['air', 'cave_air', 'void_air', 'light', 'barrier', 'structure_void']
const EMPTY_MODEL = { variants: { '': { model: { elements: [] } } } }

// Strip the geometry from a block's model while keeping the variant keys the
// block's states ask for, so a block with properties (light has level and
// waterlogged) still resolves to something.
function emptyModel(model) {
  const copy = JSON.parse(JSON.stringify(model))
  for (const variant of Object.values(copy.variants || {})) {
    for (const part of Array.isArray(variant) ? variant : [variant]) {
      if (part && part.model) part.model.elements = []
    }
  }
  return copy
}

async function readFlat(directory, extension, maxFile, maxTotal, decode = bytes => bytes) {
  const entries = (await fs.readdir(directory, { withFileTypes: true })).filter(entry => entry.isFile() && entry.name.endsWith(extension))
  if (entries.length > 4095) throw new Error(`Too many files in ${directory}`)
  const files = Object.create(null)
  let total = 0
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const key = entry.name.slice(0, -extension.length)
    if (!ID.test(key)) continue
    const file = path.join(directory, entry.name)
    const { size } = await fs.stat(file)
    total += size
    if (size > maxFile || total > maxTotal) throw new Error(`Art input exceeds size limit: ${file}`)
    files[key] = decode(await fs.readFile(file))
  }
  return files
}

function blockRef(value) {
  if (typeof value !== 'string') return null
  const name = value.replace(/^(?:minecraft:)?blocks?\//, '')
  return ID.test(name) ? name : null
}

function atlasFor(files) {
  // Use one original magenta placeholder for models that cannot be converted.
  const names = ['missing_texture', ...Object.keys(files).filter(name => name !== 'missing_texture')]
  const side = 2 ** Math.ceil(Math.log2(Math.ceil(Math.sqrt(names.length)))) * TILE
  const png = new PNG({ width: side, height: side })
  const textures = Object.create(null)
  for (const [index, name] of names.entries()) {
    const x = (index % (side / TILE)) * TILE
    const y = Math.floor(index / (side / TILE)) * TILE
    let source
    if (name !== 'missing_texture') {
      const bytes = files[name]
      if (bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_MAGIC)) {
        const w = bytes.readUInt32BE(16)
        const h = bytes.readUInt32BE(20)
        if (w >= 1 && w <= 256 && h >= w && h <= 4096) {
          try { source = PNG.sync.read(bytes) } catch {}
        }
      }
      if (!source) continue
    }
    for (let ty = 0; ty < TILE; ty++) {
      for (let tx = 0; tx < TILE; tx++) {
        const dst = ((y + ty) * side + x + tx) * 4
        if (source) {
          const start = (Math.floor(ty * source.width / TILE) * source.width + Math.floor(tx * source.width / TILE)) * 4
          source.data.copy(png.data, dst, start, start + 4)
        } else {
          png.data.set([174, 81, 155, 255], dst)
        }
      }
    }
    // Sample at pixel centers so a face edge does not read from the next tile.
    // x/y are the tile's top-left pixel: the Live View uses them to repaint a
    // tile with the game server's own texture for that name.
    textures[name] = { u: (x + .5) / side, v: (y + .5) / side, su: (TILE - 1) / side, sv: (TILE - 1) / side, x, y }
  }
  return { image: PNG.sync.write(png), json: { side, tile: TILE, textures } }
}

// Flatten parents and check indirections before handing models to the pinned
// Prismarine baker, whose parent and texture traversal assumes valid assets.
function resolveModels(source) {
  const cache = new Map()
  function inherited(id, ancestors = new Set()) {
    if (cache.has(id)) return cache.get(id)
    const data = source[id]
    if (!data || typeof data !== 'object' || ancestors.has(id) || ancestors.size >= 32) return null
    ancestors.add(id)
    const parent = data.parent ? inherited(blockRef(data.parent), ancestors) : {}
    if (!parent) return null
    const model = { ...parent, ...data, parent: undefined, textures: { ...parent.textures, ...data.textures } }
    cache.set(id, model)
    return model
  }
  const models = Object.create(null)
  for (const id of Object.keys(source)) {
    const model = inherited(id)
    if (!model || !Array.isArray(model.elements)) continue
    const textures = Object.create(null)
    let valid = true
    for (const [key, reference] of Object.entries(model.textures)) {
      let target = reference
      const visited = new Set()
      while (typeof target === 'string' && target.startsWith('#') && !visited.has(target)) {
        visited.add(target)
        target = model.textures[target.slice(1)]
      }
      const name = blockRef(target)
      if (!name) { valid = false; break }
      textures[key] = `block/${name}`
    }
    if (valid) models[id] = { ...model, textures }
  }
  return models
}

// Bake one atlas plus a model table from in-memory tables. Any source that can
// produce block states, block models and block textures can use it: the user's
// own assets/minecraft directory, or the textures that ship with minecraft-assets.
function bakeArt({ states, models: sourceModels, textures: textureFiles }) {
  if (!sourceModels.cube_all) throw new Error('Expected a complete block model set with the base cube_all model')
  const models = resolveModels(sourceModels)
  const atlas = atlasFor(textureFiles)
  // Some template textures are only bound on leaf models. Use our own cube
  // here so the upstream baker can use it to construct its fallback model.
  models.cube_all = { elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces: Object.fromEntries(
    ['up', 'down', 'north', 'south', 'west', 'east'].map(side => [side, { texture: '#all', cullface: side }])
  ) }] }
  const baked = prepareBlocksStates({ blocksStates: Object.create(null), blocksModels: models }, atlas)
  const skipped = []
  for (const { name } of require('minecraft-data')(VERSION).blocksArray) {
    if (!states[name]) continue
    if (name === 'missing_texture') continue
    try {
      const block = prepareBlocksStates({ blocksStates: { [name]: states[name] }, blocksModels: models }, atlas)[name]
      if (!block?.variants && !block?.multipart) throw new Error('No block model')
      baked[name] = block
    } catch { skipped.push(name) }
  }
  if (Object.keys(baked).length < 2) throw new Error('No compatible block models found')
  // A block the game draws as nothing (air, light, barrier) must not become a
  // magenta cube: keep its variant keys and strip the geometry.
  for (const name of INVISIBLE_BLOCKS) baked[name] = baked[name] ? emptyModel(baked[name]) : EMPTY_MODEL
  const modelJson = JSON.stringify(baked)
  if (Buffer.byteLength(modelJson) > 16 * 1024 * 1024 || atlas.image.length > 4 * 1024 * 1024) throw new Error('Prepared art exceeds the Live View size limit')
  const converted = Object.keys(baked).filter(name => name !== 'missing_texture' && !INVISIBLE_BLOCKS.includes(name)).length
  return { image: atlas.image, models: modelJson, converted, skipped, textures: atlas.json.textures, side: atlas.json.side }
}

async function writeArt(art, output) {
  await fs.mkdir(output)
  const files = [['atlas.png', art.image], ['models.json', art.models]]
  if (art.textures && art.side) files.push(['textures.json', JSON.stringify({ side: art.side, tile: TILE, textures: art.textures })])
  try {
    await Promise.all(files.map(([name, content]) => fs.writeFile(path.join(output, name), content)))
  } catch (error) {
    await fs.rm(output, { recursive: true, force: true })
    throw error
  }
  return { converted: art.converted, skipped: art.skipped }
}

async function prepareArt(assets, output) {
  const readJson = directory => readFlat(directory, '.json', 128 * 1024, 32 * 1024 * 1024, bytes => JSON.parse(bytes))
  const [states, sourceModels, textures] = await Promise.all([
    readJson(path.join(assets, 'blockstates')),
    readJson(path.join(assets, 'models', 'block')),
    readFlat(path.join(assets, 'textures', 'block'), '.png', 4 * 1024 * 1024, 128 * 1024 * 1024)
  ])
  return writeArt(bakeArt({ states, models: sourceModels, textures }), output)
}

if (require.main === module) {
  if (process.argv.length !== 4) {
    console.error('Usage: npm run prepare:viewer-art -- /path/to/assets/minecraft /path/to/new-art-output')
    process.exitCode = 1
  } else {
    prepareArt(process.argv[2], process.argv[3]).then(({ converted, skipped }) => {
      console.log(`Prepared ${converted} block models; ${skipped.length} present source models could not be converted.`)
      if (skipped.length) console.log(`Fallback examples: ${skipped.slice(0, 8).join(', ')}`)
    }).catch(error => { console.error(error.message); process.exitCode = 1 })
  }
}

module.exports = { prepareArt, bakeArt, writeArt, TILE, INVISIBLE_BLOCKS, emptyModel }
