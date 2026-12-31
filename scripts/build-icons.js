'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { VERSION } = require('../agent/inventory')

const root = path.join(__dirname, '..')
const target = path.join(root, 'web', 'item-assets')
const MAX_FILE = 512 * 1024
const MAX_FILES = 4096
const ID = /^[a-z0-9_]{1,64}$/

// The panel shows real Minecraft item icons. They come from the packaged
// minecraft-assets tables at build time and land in the generated
// web/item-assets directory, so no game art is committed and the panel does not
// carry the whole asset package at runtime. Without this build the slots fall
// back to the item's initials.
function assetsDirectory() {
  const entry = require.resolve('minecraft-assets/package.json')
  return path.join(path.dirname(entry), 'minecraft-assets', 'data', VERSION)
}

async function readIcons(directory) {
  const icons = new Map()
  let total = 0
  let entries
  try {
    entries = await fs.readdir(directory)
  } catch (error) {
    if (error.code === 'ENOENT') return icons
    throw error
  }
  for (const name of entries.sort()) {
    if (!name.endsWith('.png')) continue
    const id = name.slice(0, -4)
    if (!ID.test(id)) continue
    const file = path.join(directory, name)
    const { size } = await fs.stat(file)
    if (size > MAX_FILE) continue
    total += size
    if (icons.size >= MAX_FILES || total > 32 * 1024 * 1024) throw new Error('Item art exceeds the icon size limit')
    icons.set(id, await fs.readFile(file))
  }
  return icons
}

async function buildIcons({ output = target } = {}) {
  const directory = assetsDirectory()
  const [blocks, items] = await Promise.all([
    readIcons(path.join(directory, 'blocks')),
    readIcons(path.join(directory, 'items'))
  ])
  // Items win over block textures of the same name, and a block drawn with a
  // different texture per face borrows its top face so it still has an icon.
  const icons = new Map(blocks)
  for (const [id, png] of items) icons.set(id, png)
  for (const [id, png] of blocks) {
    if (icons.has(id)) continue
    icons.set(id, png)
  }
  for (const id of [...icons.keys()]) {
    if (!id.endsWith('_top')) continue
    const base = id.slice(0, -4)
    if (!icons.has(base)) icons.set(base, icons.get(id))
  }
  // Animated items ship as numbered frames; the first frame is the icon.
  for (const id of [...icons.keys()]) {
    if (!/_00$/.test(id)) continue
    const base = id.slice(0, -3)
    if (!icons.has(base)) icons.set(base, icons.get(id))
  }
  if (icons.size === 0) throw new Error('No item textures found; is minecraft-assets installed?')
  const staging = await fs.mkdtemp(path.join(path.dirname(output), '.item-assets-'))
  try {
    await Promise.all([...icons].map(([id, png]) => fs.writeFile(path.join(staging, `${id}.png`), png)))
    await fs.rm(output, { recursive: true, force: true })
    await fs.rename(staging, output)
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true })
    throw error
  }
  return icons.size
}

if (require.main === module) {
  buildIcons().then((count) => {
    console.log(`Baked ${count} item icons into web/item-assets`)
  }).catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}

module.exports = { buildIcons }
