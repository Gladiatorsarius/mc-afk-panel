'use strict'

// Original one-color cube models for geometry tests. No game art is needed.
const sides = ['up', 'down', 'north', 'south', 'west', 'east']

function coloredCube(index) {
  const texture = { u: index / 4, v: 0, su: 0.25, sv: 1 }
  const faces = Object.fromEntries(sides.map(side => [side, { texture, cullface: side }]))
  const elements = [{ from: [0, 0, 0], to: [16, 16, 16], faces }]
  return { variants: { '': { model: { elements, ao: false, textures: { particle: texture } } } } }
}

module.exports = Object.fromEntries(['missing_texture', 'stone', 'red_wool', 'blue_wool'].map((name, index) => [name, coloredCube(index)]))
