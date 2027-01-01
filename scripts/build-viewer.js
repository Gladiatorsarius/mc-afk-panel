'use strict'

const path = require('node:path')
const fs = require('node:fs/promises')
const esbuild = require('esbuild')
const { createGzip } = require('node:zlib')
const { pipeline } = require('node:stream/promises')
const { createReadStream, createWriteStream } = require('node:fs')
const { VERSION } = require('../agent/live-view')
const { originalArt } = require('./live-view-original-art')
const { available: hasMinecraftAssets, bakedMinecraftAssetsArt } = require('./minecraft-assets-art')
const root = path.join(__dirname, '..')
const target = path.join(root, 'web', 'viewer-assets')

// minecraft-data's main loader includes every desktop/mobile registry. Keep
// the upstream loader and version comparisons, but ship only registry tables
// the single-version mesher uses. The other entry supplies its default tints.
function trimRegistry() {
  return {
    name: 'live-view-registry',
    setup(build) {
      build.onResolve({ filter: /^prismarine-chunk$/ }, () => ({ path: path.join(__dirname, '../web/viewer/pc-chunk.js') }))
      // The renderer consumes JSON columns, not packet NBT. The static registry
      // has no dimension codec to decode, and no NBT is sent by the panel.
      build.onResolve({ filter: /^prismarine-nbt$/ }, () => ({ path: 'prismarine-nbt', namespace: 'unused-nbt' }))
      build.onLoad({ filter: /.*/, namespace: 'unused-nbt' }, () => ({ contents: 'module.exports = {}' }))
      // The pinned release predates fixes for underground faces and stairs.
      // Backport those two mesher fixes without bringing in unreleased assets.
      build.onLoad({ filter: /prismarine-viewer[/\\]viewer[/\\]lib[/\\]models\.js$/ }, async ({ path: file }) => {
        let contents = await fs.readFile(file, 'utf8')
        for (const [from, to] of [
          [/neighbor\.position\.y < 0/g, 'neighbor.position.y < (world.minY ?? 0)'],
          [/block\.name\.includes\('air'\)/g, "(block.name === 'air' || block.name === 'cave_air' || block.name === 'void_air')"]
        ]) {
          if (!from.test(contents)) throw new Error('Check the Prismarine Viewer mesher backport before building')
          contents = contents.replace(from, to)
        }
        return { contents, resolveDir: path.dirname(file) }
      })
      build.onLoad({ filter: /[/\\]minecraft-data[/\\]data\.js$/ }, ({ path: dataFile }) => {
        const dir = path.dirname(dataFile)
        const { pc } = require(path.join(dir, 'minecraft-data', 'data', 'dataPaths.json'))
        const entries = Object.fromEntries([
          [VERSION, ['version', 'blocks', 'blockCollisionShapes', 'biomes', 'tints']],
          ['1.16.2', ['version', 'tints']]
        ].map(([version, names]) => [version, names.map(name => {
          const file = `./minecraft-data/data/${pc[version][name]}/${name}.json`
          return `get ${name}() { return require(${JSON.stringify(file)}) }`
        })]))
        return {
          contents: `module.exports = { bedrock: {}, pc: { ${Object.entries(entries).map(([version, fields]) => `${JSON.stringify(version)}: { ${fields.join(',')} }`).join(',')} } }`,
          resolveDir: dir
        }
      })
    }
  }
}

async function writeNotices(metafile, outdir) {
  const source = path.join(__dirname, '../web/viewer/THIRD-PARTY-NOTICES.txt')
  const notices = await fs.readFile(source, 'utf8')
  const packages = new Set()
  const declared = new Set(notices.split('\n'))
  for (const { inputs } of Object.values(metafile.outputs)) {
    for (const [file, info] of Object.entries(inputs)) {
      const parts = file.split(/[/\\]/)
      const index = parts.lastIndexOf('node_modules') + 1
      if (!index || !info.bytesInOutput) continue
      packages.add(parts.slice(0, index + (parts[index].startsWith('@') ? 2 : 1)).join('/'))
    }
  }
  for (const directory of packages) {
    const { name, version } = JSON.parse(await fs.readFile(path.resolve(root, directory, 'package.json'), 'utf8'))
    if (!declared.has(`${name}@${version}`)) throw new Error(`Add the browser license notice for ${name}@${version}`)
  }
  await fs.writeFile(path.join(outdir, 'third-party-notices.txt'), notices)
}

async function localArt(directory) {
  const atlas = await fs.readFile(path.join(directory, 'atlas.png'))
  const models = await fs.readFile(path.join(directory, 'models.json'))
  // Optional: where each texture sits in the atlas, so the Live View can
  // repaint tiles with a server pack's own art.
  const textures = await fs.readFile(path.join(directory, 'textures.json')).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  const png = Buffer.from('89504e470d0a1a0a', 'hex')
  if (atlas.length < 24 || atlas.length > 4 * 1024 * 1024 || !atlas.subarray(0, 8).equals(png) ||
      ![atlas.readUInt32BE(16), atlas.readUInt32BE(20)].every(size => size > 0 && size <= 4096)) throw new Error('Expected a PNG atlas up to 4096x4096 and 4 MiB')
  if (models.length > 16 * 1024 * 1024 || !JSON.parse(models).missing_texture) throw new Error('Expected a model table with a missing_texture entry (up to 16 MiB)')
  if (textures && !JSON.parse(textures).textures) throw new Error('Expected a texture table next to the atlas')
  return { atlas, models, textures }
}

async function buildViewer({ output = target, artDirectory } = {}) {
  const staging = await fs.mkdtemp(path.join(path.dirname(output), '.viewer-assets-'))
  const outdir = path.join(staging, 'next')
  const backup = path.join(staging, 'prior')
  let keepBackup = false
  try {
    await fs.mkdir(outdir)
    const result = await esbuild.build({
      absWorkingDir: root,
      entryPoints: ['web/viewer/renderer.js', 'web/viewer/worker.js'],
      bundle: true,
      minify: true,
      metafile: true,
      legalComments: 'inline',
      platform: 'browser',
      target: 'es2020',
      outdir,
      plugins: [trimRegistry()],
      define: { global: 'globalThis' },
      inject: ['web/viewer/buffer-shim.mjs']
    })
    await writeNotices(result.metafile, outdir)
    // Real Minecraft textures are the default look: they come from the packaged
    // minecraft-assets tables at build time and stay out of Git, the same way a
    // user-supplied pack does. Without that package the build falls back to the
    // flat placeholder palette.
    const { atlas, models, textures } = artDirectory ? await localArt(artDirectory)
      : hasMinecraftAssets() ? await bakedMinecraftAssetsArt() : originalArt()
    const written = [['atlas.png', atlas], ['models.json', models]]
    if (textures) written.push(['textures.json', textures])
    await Promise.all(written.map(([name, content]) => fs.writeFile(path.join(outdir, name), content)))
    const files = ['renderer.js', 'worker.js', 'models.json', ...(textures ? ['textures.json'] : [])]
    await Promise.all(files.map(name => {
      const file = path.join(outdir, name)
      return pipeline(createReadStream(file), createGzip(), createWriteStream(`${file}.gz`))
    }))

    // Publish one complete output tree. A default build must replace files
    // from a custom pack used on an earlier build. Don't remove a working build until
    // the next one has fully succeeded.
    const backedUp = await fs.rename(output, backup).then(() => true, error => {
      if (error.code === 'ENOENT') return false
      throw error
    })
    try {
      await fs.rename(outdir, output)
    } catch (error) {
      if (backedUp) {
        try { await fs.rename(backup, output) } catch (restoreError) {
          keepBackup = true
          throw new AggregateError([error, restoreError], `Previous viewer output preserved at ${backup}`)
        }
      }
      throw error
    }
  } finally {
    if (!keepBackup) await fs.rm(staging, { recursive: true, force: true })
  }
}

if (require.main === module) {
  if (process.argv.length > 3) throw new Error('Usage: npm run build:viewer -- [local-art-directory]')
  buildViewer({ artDirectory: process.argv[2] }).catch(error => { console.error(error); process.exitCode = 1 })
}

module.exports = { buildViewer }
