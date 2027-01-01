'use strict'

// Print what a downloaded resource pack actually contains. The Live View can
// only repaint textures it has a model for, so this shows which namespaces and
// asset kinds a game server's pack ships.

const fs = require('node:fs')
const { centralDirectory } = require('../agent/resource-pack')

const file = process.argv[2]
if (!file) {
  console.error('Usage: node scripts/inspect-pack.js <pack.zip>')
  process.exitCode = 1
} else {
  const entries = centralDirectory(fs.readFileSync(file))
  const groups = new Map()
  const kinds = new Map()
  for (const { name } of entries) {
    const parts = name.split('/')
    const group = parts.slice(0, 4).join('/')
    groups.set(group, (groups.get(group) || 0) + 1)
    const kind = parts[0] === 'assets' && parts.length > 3 ? `${parts[1]}/${parts[2]}` : parts[0]
    kinds.set(kind, (kinds.get(kind) || 0) + 1)
  }
  console.log(`${entries.length} entries in ${file}`)
  console.log('by kind:')
  for (const [kind, count] of [...kinds].sort((a, b) => b[1] - a[1]).slice(0, 12)) console.log(`  ${count}\t${kind}`)
  const blocks = entries.filter(({ name }) => /^assets\/[^/]+\/textures\/blocks?\//.test(name))
  console.log(`block textures: ${blocks.length}`)
  for (const { name } of blocks.slice(0, 20)) console.log(`  ${name}`)
  const lang = entries.filter(({ name }) => /^assets\/[^/]+\/lang\//.test(name))
  console.log(`lang files: ${lang.length}`)
  for (const { name } of lang.slice(0, 10)) console.log(`  ${name}`)
  console.log('largest groups:')
  for (const [group, count] of [...groups].sort((a, b) => b[1] - a[1]).slice(0, 12)) console.log(`  ${count}\t${group}`)
}
