'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { VERSION } = require('../agent/live-view')
const { bakeArt, writeArt, TILE } = require('./prepare-viewer-art')

const MAX_FILE = 4 * 1024 * 1024
const MAX_TOTAL = 128 * 1024 * 1024
const ID = /^[a-z0-9_.-]+$/

// minecraft-assets ships the real client block textures with the block state and
// model tables for each release, so the default Live View art can be the real
// Minecraft look instead of the flat placeholder palette. It is a dev dependency:
// only this build step reads it.
function assetsDirectory() {
  const entry = require.resolve('minecraft-assets/package.json')
  return path.join(path.dirname(entry), 'minecraft-assets', 'data', VERSION)
}

function available() {
  try {
    assetsDirectory()
    return true
  } catch {
    return false
  }
}

async function readTextures(directory) {
  const files = Object.create(null)
  let total = 0
  for (const name of (await fs.readdir(directory)).sort()) {
    if (!name.endsWith('.png')) continue
    const key = name.slice(0, -4)
    if (!ID.test(key)) continue
    const file = path.join(directory, name)
    const { size } = await fs.stat(file)
    total += size
    if (size > MAX_FILE || total > MAX_TOTAL) throw new Error('minecraft-assets textures exceed the Live View size limit')
    files[key] = await fs.readFile(file)
  }
  return files
}

async function minecraftAssetsArt() {
  const directory = assetsDirectory()
  const [states, models, textures] = await Promise.all([
    fs.readFile(path.join(directory, 'blocks_states.json'), 'utf8').then(JSON.parse),
    fs.readFile(path.join(directory, 'blocks_models.json'), 'utf8').then(JSON.parse),
    readTextures(path.join(directory, 'blocks'))
  ])
  return { states, models, textures }
}

// A block the packaged tables do not describe still has its own texture in the
// atlas for most newer families (pale oak and friends arrived after the art
// snapshot). Draw it on the placeholder cube instead of the magenta
// missing-texture tile: the shape is plain, the texture is the real one.
function cubeFromTemplate(template, texture, textures) {
  const cube = JSON.parse(JSON.stringify(template))
  const side = textures[texture]
  const top = textures[`${texture}_top`] || side
  const paint = (face) => {
    const uv = face === 'up' || face === 'down' ? top : side
    return { u: uv.u, v: uv.v, su: uv.su, sv: uv.sv }
  }
  // The placeholder model answers to the variant name "normal", which a block
  // with properties (a stair, a slab) never asks for. Re-key it to the empty
  // variant so the cube answers for every state of the block.
  const variants = Object.values(cube.variants || {})
  const parts = variants.flatMap((variant) => (Array.isArray(variant) ? variant : [variant]))
  cube.variants = { '': parts }
  for (const variant of Object.values(cube.variants)) {
    for (const part of Array.isArray(variant) ? variant : [variant]) {
      const model = part && part.model
      if (!model) continue
      for (const key of Object.keys(model.textures || {})) model.textures[key] = { ...side }
      for (const element of model.elements || []) {
        for (const [name, face] of Object.entries(element.faces || {})) {
          if (face && face.texture && typeof face.texture === 'object') {
            face.texture = { ...face.texture, ...paint(name) }
          }
        }
      }
    }
  }
  return cube
}

// A shape block (stairs, slab, fence, door) is named after its family, not
// after a texture, and a bark block ("wood", nether "hyphae") has no texture of
// its own. Walk from the block's own name to a texture the atlas really holds:
// the block itself, the family it belongs to, then the usual material of that
// family. The cube is the plain shape; the texture is a real one.
const SHAPE_SUFFIX = /_(?:stairs|slab|fence_gate|fence|wall|door|trapdoor|button|pressure_plate|wall_sign|sign|carpet)$/

function shapeTexture(name, textures) {
  const family = name.replace(SHAPE_SUFFIX, '')
  const bark = name.replace(/_(?:wood|hyphae)$/, '_log')
  for (const candidate of [name, family, `${family}_planks`, `${family}_log`, `${family}_block`, bark]) {
    if (candidate !== name && candidate === family && family === name) continue
    if (textures[candidate]) return candidate
  }
  return null
}

// Same shape the directory-based art preparation produces, baked straight from
// the packaged textures: an atlas plus the model table the viewer bundles.
async function bakedMinecraftAssetsArt() {
  const art = bakeArt(await minecraftAssetsArt())
  // The packaged tables can lag a release by a few blocks. A block with no model
  // would leave a hole where it stands, so it borrows the placeholder cube - and
  // when its own texture is in the atlas, the placeholder wears that texture.
  const models = JSON.parse(art.models)
  const textures = art.textures || {}
  for (const { name } of require('minecraft-data')(VERSION).blocksArray) {
    if (models[name] || !models.missing_texture) continue
    const texture = shapeTexture(name, textures)
    models[name] = texture
      ? cubeFromTemplate(models.missing_texture, texture, textures)
      : models.missing_texture
  }
  return {
    atlas: art.image,
    models: JSON.stringify(models),
    textures: art.textures && art.side ? JSON.stringify({ side: art.side, tile: TILE, textures: art.textures }) : null,
    converted: art.converted,
    skipped: art.skipped
  }
}

module.exports = { available, minecraftAssetsArt, bakedMinecraftAssetsArt, cubeFromTemplate, shapeTexture, assetsDirectory }
