'use strict'

const { PNG } = require('pngjs')
const { VERSION } = require('../agent/live-view')

const tileSize = 12
const tilesPerRow = 8
// A deliberately illustrative palette, not colors sampled from Minecraft art.
const palette = {
  white: '#e8e3d4', orange: '#db8250', magenta: '#bf70a9', light_blue: '#7eabc9', yellow: '#ddb45b',
  lime: '#a0b86c', pink: '#dd94ab', gray: '#686d7a', light_gray: '#a8acb2', cyan: '#59a4a3',
  purple: '#886baa', blue: '#4b67bf', brown: '#85624d', green: '#628451', red: '#c6434e', black: '#3d3b44',
  soil: '#9a775d', slate: '#626b78', stone: '#86888c', sand: '#d8c29b', wood: '#ad845d',
  leaf: '#638b55', grass: '#8da660', water: '#527da5a8', lava: '#e07b43', glass: '#afc9da85',
  snow: '#dee7e7', moss: '#748551', copper: '#b87c61', gold: '#c3a258', iron: '#b1b5ba',
  deep: '#495263', nether: '#8b535d', plant: '#8caa75', void: '#92909f', missing: '#aa75a9'
}
const namedColors = Object.keys(palette).slice(0, 16)
const materials = [
  ['water', /(?:^|_)water$/], ['lava', /(?:^|_)lava$/], ['glass', /glass|ice/], ['snow', /snow/],
  ['leaf', /leaves|sapling/], ['grass', /grass|fern|vine/], ['moss', /moss/],
  ['plant', /flower|tulip|orchid|poppy|daisy|azalea|kelp|cactus|bamboo|mushroom|root|crop/],
  ['soil', /dirt|mud|farmland|podzol|rooted|soul_sand/], ['sand', /sand|end_stone/],
  ['wood', /log|wood|planks|bark|stem|door|fence|shelf|sign|trapdoor|ladder/],
  ['copper', /copper/], ['gold', /gold/], ['iron', /iron|chain|metal/],
  ['deep', /deepslate|basalt|obsidian|blackstone/], ['nether', /netherrack|nether_brick|crimson/],
  ['stone', /stone|ore|granite|diorite|andesite|gravel|brick/]
]
const sides = ['up', 'down', 'north', 'south', 'west', 'east']

function chooseTile(name) {
  return namedColors.find(color => name.startsWith(`${color}_`)) ||
    materials.find(([, pattern]) => pattern.test(name))?.[0] || 'slate'
}

function originalArt() {
  const tiles = Object.keys(palette)
  const atlas = new PNG({ width: tileSize * tilesPerRow, height: tileSize * Math.ceil(tiles.length / tilesPerRow) })
  const modelsForTile = Object.fromEntries(tiles.map((tile, index) => {
    const x = index % tilesPerRow * tileSize
    const y = Math.floor(index / tilesPerRow) * tileSize
    const rgba = [...Buffer.from(palette[tile].slice(1), 'hex')]
    for (let ty = 0; ty < tileSize; ty++) {
      for (let tx = 0; tx < tileSize; tx++) {
        const pos = ((y + ty) * atlas.width + x + tx) * 4
        const rim = tx === 0 || tx === tileSize - 1 || ty === 0 || ty === tileSize - 1
        for (let channel = 0; channel < 3; channel++) atlas.data[pos + channel] = Math.round(rgba[channel] * (rim ? .89 : 1))
        atlas.data[pos + 3] = rgba[3] ?? 255
      }
    }
    const texture = { u: (x + .5) / atlas.width, v: (y + .5) / atlas.height, su: (tileSize - 1) / atlas.width, sv: (tileSize - 1) / atlas.height }
    const faces = Object.fromEntries(sides.map(side => [side, { texture, cullface: side }]))
    const elements = [{ from: [0, 0, 0], to: [16, 16, 16], faces }]
    const model = { elements, textures: { particle: texture }, ao: true }
    return [tile, { variants: { '': { model } } }]
  }))
  const models = Object.fromEntries(require('minecraft-data')(VERSION).blocksArray.map(({ name }) => [name, modelsForTile[chooseTile(name)]]))
  models.missing_texture = modelsForTile.missing
  return { atlas: PNG.sync.write(atlas), models: JSON.stringify(models) }
}

module.exports = { originalArt }
