'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { VERSION } = require('../agent/live-view')
const { bakeArt, writeArt } = require('./prepare-viewer-art')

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

// Same shape the directory-based art preparation produces, baked straight from
// the packaged textures: an atlas plus the model table the viewer bundles.
async function bakedMinecraftAssetsArt() {
  const art = bakeArt(await minecraftAssetsArt())
  // The packaged tables can lag a release by a few blocks. A block with no model
  // would leave a hole where it stands, so it borrows the placeholder cube.
  const models = JSON.parse(art.models)
  for (const { name } of require('minecraft-data')(VERSION).blocksArray) {
    if (!models[name] && models.missing_texture) models[name] = models.missing_texture
  }
  return { atlas: art.image, models: JSON.stringify(models), converted: art.converted, skipped: art.skipped }
}

module.exports = { available, minecraftAssetsArt, bakedMinecraftAssetsArt, assetsDirectory }
