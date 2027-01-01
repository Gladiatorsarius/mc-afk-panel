'use strict'

// The server can push a resource pack to every client that joins. The panel
// does not apply the pack to the game; it keeps the pack's block textures so
// the optional Live View can paint blocks with the server's own art instead of
// the placeholder palette.

const fsp = require('node:fs/promises')
const path = require('node:path')
const crypto = require('node:crypto')
const zlib = require('node:zlib')
const dns = require('node:dns/promises')
const net = require('node:net')

const MAX_PACK_BYTES = 64 * 1024 * 1024
const MAX_TEXTURE_BYTES = 4 * 1024 * 1024
const MAX_TEXTURES = 8192
const MAX_TOTAL_BYTES = 128 * 1024 * 1024
const MAX_REDIRECTS = 3
const MAX_PACKS = 4
const SHA1 = /^[0-9a-f]{40}$/
const TEXTURE_NAME = /^[a-z0-9_.-]{1,120}$/
const TEXTURE_PREFIX = 'assets/minecraft/textures/block/'
const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex')

function privateAddress(address) {
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224
  }
  const lower = address.toLowerCase()
  if (lower.startsWith('::ffff:')) return privateAddress(lower.slice(7))
  return lower === '::' || lower === '::1' || lower.startsWith('fe80:') || /^f[cd]/.test(lower) || lower.startsWith('ff')
}

// The URL arrives from the game server, so it is treated as untrusted: only a
// plain public HTTP(S) fetch, never a request into the panel's own network.
async function publicUrl(raw) {
  let url
  try { url = new URL(raw) } catch { throw new Error('Resource pack URL is not a URL') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Resource pack URL must be HTTP or HTTPS')
  if (url.username || url.password) throw new Error('Resource pack URL must not carry credentials')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (net.isIP(host)) {
    if (privateAddress(host)) throw new Error('Resource pack URL points inside the network')
    return url
  }
  if (!/^[a-z0-9.-]{3,253}$/i.test(host) || !host.includes('.')) throw new Error('Resource pack URL has an unusable host')
  const records = await dns.lookup(host, { all: true, verbatim: true })
  if (!records.length) throw new Error('Resource pack host does not resolve')
  if (records.some(record => privateAddress(record.address))) throw new Error('Resource pack URL points inside the network')
  return url
}

async function downloadPack(raw, fetchImpl = fetch) {
  let url = await publicUrl(raw)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetchImpl(url.toString(), { redirect: 'manual', headers: { 'user-agent': 'mc-panel-live-view' } })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) throw new Error('Resource pack redirect has no location')
      url = await publicUrl(new URL(location, url).toString())
      continue
    }
    if (!response.ok) throw new Error(`Resource pack download failed (${response.status})`)
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > MAX_PACK_BYTES) throw new Error('Resource pack is too large')
    if (!response.body) throw new Error('Resource pack download has no body')
    const chunks = []
    let total = 0
    for await (const chunk of response.body) {
      total += chunk.length
      if (total > MAX_PACK_BYTES) throw new Error('Resource pack is too large')
      chunks.push(Buffer.from(chunk))
    }
    return { bytes: Buffer.concat(chunks), url: url.toString() }
  }
  throw new Error('Resource pack download redirected too many times')
}

function endOfCentralDirectory(buf) {
  const candidates = []
  const floor = Math.max(0, buf.length - 65557)
  for (let at = buf.length - 22; at >= floor; at--) {
    if (buf.readUInt32LE(at) === 0x06054b50) candidates.push(at)
  }
  return candidates
}

// Archives a modern packer writes use ZIP64 even below 4 GiB: the classic
// record then carries placeholders and the real numbers live in the ZIP64 end
// record the locator points at. A pack can also end with data that merely
// looks like an end record, so every candidate is validated by the caller.
function directoryBounds(buf, end) {
  const count = buf.readUInt16LE(end + 10)
  const offset = buf.readUInt32LE(end + 16)
  const placeholder = count === 0xffff || offset === 0xffffffff || buf.readUInt16LE(end + 4) === 0xffff
  if (!placeholder) return { count, offset }
  const locator = end - 20
  if (locator < 0 || buf.readUInt32LE(locator) !== 0x07064b50) return { count, offset }
  const record = Number(buf.readBigUInt64LE(locator + 8))
  if (record + 56 > buf.length || buf.readUInt32LE(record) !== 0x06064b50) throw new Error('Resource pack ZIP directory is corrupt')
  const wideCount = Number(buf.readBigUInt64LE(record + 32))
  const wideOffset = Number(buf.readBigUInt64LE(record + 48))
  if (!Number.isSafeInteger(wideCount) || !Number.isSafeInteger(wideOffset)) throw new Error('Resource pack ZIP directory is corrupt')
  return { count: wideCount, offset: wideOffset }
}

// ZIP64 sizes sit in the entry's extra field, in this order, for each field
// that holds the 0xffffffff placeholder.
function zip64Extra(buf, at, length, entry) {
  for (let cursor = at; cursor + 4 <= at + length;) {
    const id = buf.readUInt16LE(cursor)
    const size = buf.readUInt16LE(cursor + 2)
    let field = cursor + 4
    if (id === 0x0001) {
      for (const key of ['size', 'compressed', 'local']) {
        if (entry[key] !== 0xffffffff) continue
        if (field + 8 > cursor + 4 + size) break
        entry[key] = Number(buf.readBigUInt64LE(field))
        field += 8
      }
      return
    }
    cursor += 4 + size
  }
}

function readEntries(buf, offset, count) {
  if (count > 200000) throw new Error('Resource pack has too many entries')
  const entries = []
  let at = offset
  for (let index = 0; index < count; index++) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) throw new Error('Resource pack ZIP directory is corrupt')
    const nameLength = buf.readUInt16LE(at + 28)
    const extraLength = buf.readUInt16LE(at + 30)
    const commentLength = buf.readUInt16LE(at + 32)
    if (at + 46 + nameLength > buf.length) throw new Error('Resource pack ZIP directory is corrupt')
    const entry = {
      name: buf.toString('utf8', at + 46, at + 46 + nameLength),
      flags: buf.readUInt16LE(at + 8),
      method: buf.readUInt16LE(at + 10),
      compressed: buf.readUInt32LE(at + 20),
      size: buf.readUInt32LE(at + 24),
      local: buf.readUInt32LE(at + 42)
    }
    if (entry.compressed === 0xffffffff || entry.size === 0xffffffff || entry.local === 0xffffffff) {
      zip64Extra(buf, at + 46 + nameLength, extraLength, entry)
    }
    entries.push(entry)
    at += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

function centralDirectory(buf) {
  const candidates = endOfCentralDirectory(buf)
  if (!candidates.length) throw new Error('Resource pack is not a ZIP archive')
  for (const end of candidates) {
    let bounds
    try { bounds = directoryBounds(buf, end) } catch { continue }
    let { count, offset } = bounds
    if (!Number.isSafeInteger(count) || count < 0 || count > 200000) continue
    if (!Number.isSafeInteger(offset) || offset < 0 || offset + 4 > buf.length) continue
    // Only a candidate whose central directory really starts with a directory
    // entry describes this archive.
    if (buf.readUInt32LE(offset) !== 0x02014b50) continue
    // Some packers leave the entry count empty while writing a real directory;
    // walk it instead of trusting the field.
    if (count === 0) {
      let at = offset
      while (at + 46 <= buf.length && buf.readUInt32LE(at) === 0x02014b50 && count <= 200000) {
        at += 46 + buf.readUInt16LE(at + 28) + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32)
        count++
      }
    }
    if (count === 0) continue
    try { return readEntries(buf, offset, count) } catch { continue }
  }
  throw new Error('Resource pack ZIP directory is corrupt')
}

function extractEntry(buf, entry) {
  if (entry.flags & 1) throw new Error('Encrypted resource pack entries are not supported')
  if (entry.compressed === 0xffffffff || entry.size === 0xffffffff) throw new Error('ZIP64 resource packs are not supported')
  if (entry.size > MAX_TEXTURE_BYTES) throw new Error('Resource pack texture is too large')
  const at = entry.local
  if (at + 30 > buf.length || buf.readUInt32LE(at) !== 0x04034b50) throw new Error('Resource pack ZIP entry is corrupt')
  const start = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28)
  const end = start + entry.compressed
  if (end > buf.length) throw new Error('Resource pack ZIP entry is corrupt')
  if (entry.method === 0) return Buffer.from(buf.subarray(start, end))
  if (entry.method !== 8) throw new Error('Resource pack uses an unsupported compression method')
  return zlib.inflateRawSync(buf.subarray(start, end), { maxOutputLength: MAX_TEXTURE_BYTES })
}

// Only the block textures the Live View can paint are kept. Item textures,
// fonts, sounds and models stay in the archive and are never unpacked.
function packTextures(buf) {
  const textures = new Map()
  let total = 0
  for (const entry of centralDirectory(buf)) {
    if (!entry.name.startsWith(TEXTURE_PREFIX) || !entry.name.endsWith('.png')) continue
    const name = entry.name.slice(TEXTURE_PREFIX.length, -4)
    if (!TEXTURE_NAME.test(name) || textures.has(name)) continue
    if (textures.size >= MAX_TEXTURES) throw new Error('Resource pack has too many block textures')
    const data = extractEntry(buf, entry)
    total += data.length
    if (total > MAX_TOTAL_BYTES) throw new Error('Resource pack textures exceed the size limit')
    if (data.length < 24 || !data.subarray(0, 8).equals(PNG_MAGIC)) continue
    textures.set(name, data)
  }
  return textures
}

async function writePack(dir, bytes, meta) {
  const target = path.join(dir, meta.hash)
  const staging = path.join(dir, `.${meta.hash}.${process.pid}.${Date.now()}.tmp`)
  await fsp.rm(staging, { recursive: true, force: true })
  try {
    // The archive is kept even when it cannot be read, so a pack that defeats
    // the extractor can be inspected instead of silently vanishing.
    await fsp.mkdir(staging, { recursive: true, mode: 0o700 })
    await fsp.writeFile(path.join(staging, 'pack.zip'), bytes, { mode: 0o600 })
    let textures = new Map()
    let error = null
    try {
      textures = packTextures(bytes)
    } catch (failure) {
      error = String(failure?.message || failure).slice(0, 200)
    }
    const blocks = path.join(staging, 'textures', 'block')
    await fsp.mkdir(blocks, { recursive: true, mode: 0o700 })
    await Promise.all([...textures].map(([name, data]) => fsp.writeFile(path.join(blocks, `${name}.png`), data, { mode: 0o600 })))
    const manifest = { ...meta, size: bytes.length, textures: [...textures.keys()].sort(), ...(error ? { error } : {}) }
    await fsp.writeFile(path.join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 })
    await fsp.rm(target, { recursive: true, force: true })
    await fsp.rename(staging, target)
    return manifest
  } catch (error) {
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

async function prune(dir, keep, limit) {
  let names
  try {
    names = (await fsp.readdir(dir, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && SHA1.test(entry.name))
      .map(entry => entry.name)
  } catch { return }
  const dated = []
  for (const name of names.filter(name => name !== keep)) {
    let downloadedAt = ''
    try { downloadedAt = JSON.parse(await fsp.readFile(path.join(dir, name, 'manifest.json'), 'utf8')).downloadedAt || '' } catch {}
    dated.push([downloadedAt, name])
  }
  dated.sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
  const drop = dated.slice(Math.max(0, limit - 1))
  await Promise.all(drop.map(([, name]) => fsp.rm(path.join(dir, name), { recursive: true, force: true }).catch(() => {})))
}

function createResourcePacks({ dir, log = () => {}, fetchImpl = fetch, now = Date.now, limit = MAX_PACKS } = {}) {
  const states = new Map()
  const inflight = new Map()

  function note(key, patch) {
    const next = { ...(states.get(key) || { status: 'none', hash: null, host: null, textures: 0, error: null }), ...patch, updatedAt: now() }
    states.set(key, next)
    return next
  }

  function stateFor(key) {
    const state = states.get(key)
    return state ? { ...state } : { status: 'none', hash: null, host: null, textures: 0, error: null }
  }

  async function cached(hash) {
    try {
      const manifest = JSON.parse(await fsp.readFile(path.join(dir, hash, 'manifest.json'), 'utf8'))
      // A pack that could not be read is kept for inspection, not reused.
      if (manifest.error) return null
      return Array.isArray(manifest.textures) ? manifest.textures.length : 0
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
  }

  async function download(url, expected) {
    const { bytes, url: finalUrl } = await downloadPack(url, fetchImpl)
    const hash = crypto.createHash('sha1').update(bytes).digest('hex')
    if (expected && hash !== expected) throw new Error('Resource pack download does not match the server hash')
    const host = new URL(finalUrl).host
    const manifest = await writePack(dir, bytes, { hash, host, declared: expected || null, downloadedAt: new Date(now()).toISOString() })
    if (manifest.error) throw new Error(manifest.error)
    log(`resource pack ${hash.slice(0, 12)} from ${host}: ${manifest.textures.length} block textures`)
    await prune(dir, hash, limit)
    return { hash, textures: manifest.textures.length }
  }

  function fetchPack(url, expected) {
    const key = expected || url
    if (!inflight.has(key)) {
      inflight.set(key, download(url, expected).finally(() => inflight.delete(key)))
    }
    return inflight.get(key)
  }

  async function accept(key, packet) {
    const url = typeof packet?.url === 'string' ? packet.url : ''
    const declared = typeof packet?.hash === 'string' ? packet.hash.trim().toLowerCase() : ''
    const hash = SHA1.test(declared) ? declared : null
    let host = null
    try { host = new URL(url).host } catch {}
    if (!url) {
      note(key, { status: 'error', hash, host: null, textures: 0, error: 'The server sent no pack URL' })
      return
    }
    note(key, { status: 'pending', hash, host, textures: 0, error: null })
    try {
      if (hash) {
        const textures = await cached(hash)
        if (textures !== null) {
          note(key, { status: 'ready', hash, textures })
          return
        }
      }
      const saved = await fetchPack(url, hash)
      note(key, { status: 'ready', hash: saved.hash, textures: saved.textures })
    } catch (error) {
      note(key, { status: 'error', hash, host, textures: 0, error: String(error?.message || error).slice(0, 200) })
    }
  }

  // A pack arrives as a clientbound packet on the bot's own connection. The
  // panel accepts it so servers that wait for an answer do not stall the join,
  // but it never applies the pack to the game.
  function watch(client, key) {
    const connection = client?._client
    if (!connection || typeof connection.on !== 'function') return { stop() {} }
    function onPacket(packet) {
      try { connection.write('resource_pack_receive', { uuid: packet?.uuid, result: 3 }) } catch {}
      accept(key, packet).catch(() => {})
    }
    connection.on('add_resource_pack', onPacket)
    return {
      stop() {
        try { connection.removeListener('add_resource_pack', onPacket) } catch {}
      }
    }
  }

  return { watch, stateFor, download: (url, hash) => fetchPack(url, hash || null) }
}

module.exports = {
  createResourcePacks,
  downloadPack,
  packTextures,
  publicUrl,
  privateAddress,
  centralDirectory,
  MAX_PACK_BYTES
}
