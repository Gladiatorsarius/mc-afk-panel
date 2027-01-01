'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { mkdtemp, readFile, readdir, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const zlib = require('node:zlib')
const { test } = require('node:test')
const { createResourcePacks, packTextures, publicUrl, privateAddress } = require('../agent/resource-pack')

const PNG = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'),
  Buffer.alloc(24, 7)
])

// Minimal ZIP writer: only what the reader under test needs, with a stored or
// deflated payload. CRC values stay zero; the panel does not use them.
function zip(entries) {
  const locals = []
  const directory = []
  let offset = 0
  for (const [name, data, deflate] of entries) {
    const nameBuf = Buffer.from(name)
    const body = deflate ? zlib.deflateRawSync(data) : data
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(deflate ? 8 : 0, 8)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    locals.push(local, nameBuf, body)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(20, 4)
    entry.writeUInt16LE(20, 6)
    entry.writeUInt16LE(deflate ? 8 : 0, 10)
    entry.writeUInt32LE(body.length, 20)
    entry.writeUInt32LE(data.length, 24)
    entry.writeUInt16LE(nameBuf.length, 28)
    entry.writeUInt32LE(offset, 42)
    directory.push(entry, nameBuf)
    offset += 30 + nameBuf.length + body.length
  }
  const central = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(central.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, central, end])
}

// The same entries behind a ZIP64 end record: the classic record carries
// placeholders, as archives written by modern packers do.
function zip64(entries) {
  const plain = zip(entries)
  const end = plain.length - 22
  const central = plain.subarray(end, end + 22)
  const size = central.readUInt32LE(12)
  const offset = central.readUInt32LE(16)
  const record = Buffer.alloc(56)
  record.writeUInt32LE(0x06064b50, 0)
  record.writeBigUInt64LE(44n, 4)
  record.writeUInt16LE(45, 12)
  record.writeUInt16LE(45, 14)
  record.writeBigUInt64LE(BigInt(entries.length), 24)
  record.writeBigUInt64LE(BigInt(entries.length), 32)
  record.writeBigUInt64LE(BigInt(size), 40)
  record.writeBigUInt64LE(BigInt(offset), 48)
  const locator = Buffer.alloc(20)
  locator.writeUInt32LE(0x07064b50, 0)
  locator.writeBigUInt64LE(BigInt(plain.length - 22), 8)
  locator.writeUInt32LE(1, 16)
  const classic = Buffer.from(central)
  classic.writeUInt16LE(0xffff, 4)
  classic.writeUInt16LE(0xffff, 6)
  classic.writeUInt16LE(0, 8)
  classic.writeUInt16LE(0, 10)
  return Buffer.concat([plain.subarray(0, end), record, locator, classic])
}

const PACK = zip([
  ['pack.mcmeta', Buffer.from('{"pack":{"pack_format":46}}')],
  ['assets/minecraft/textures/block/stone.png', PNG, false],
  ['assets/minecraft/textures/block/custom_brick.png', PNG, true],
  ['assets/minecraft/textures/item/diamond.png', PNG, false],
  ['assets/minecraft/textures/block/notes.txt', Buffer.from('not a texture')],
  ['../escape.png', PNG]
])

test('a pack yields only its block textures', () => {
  const textures = packTextures(PACK)
  assert.deepEqual([...textures.keys()].sort(), ['custom_brick', 'stone'])
  assert.ok(textures.get('custom_brick').equals(PNG))
})

test('a ZIP64 pack directory is read like any other', () => {
  const textures = packTextures(zip64([
    ['assets/minecraft/textures/block/stone.png', PNG, true],
    ['pack.mcmeta', Buffer.from('{}')]
  ]))
  assert.deepEqual([...textures.keys()], ['stone'])
  assert.ok(textures.get('stone').equals(PNG))
})

// A real server pack ended with bytes that look like an empty end record after
// the true one; the directory must still be read.
test('a trailing decoy end record does not hide the real directory', () => {
  const plain = zip([['assets/minecraft/textures/block/stone.png', PNG, true]])
  const decoy = Buffer.alloc(22)
  decoy.writeUInt32LE(0x06054b50, 0)
  decoy.writeUInt16LE(0xffff, 4)
  const textures = packTextures(Buffer.concat([plain, decoy]))
  assert.deepEqual([...textures.keys()], ['stone'])
})

test('a pack that is not a ZIP is refused', () => {
  assert.throws(() => packTextures(Buffer.from('not a zip at all')), /ZIP/)
})

test('pack URLs may not reach the panel network', async () => {
  assert.equal(privateAddress('127.0.0.1'), true)
  assert.equal(privateAddress('10.1.2.3'), true)
  assert.equal(privateAddress('192.168.0.9'), true)
  assert.equal(privateAddress('::1'), true)
  assert.equal(privateAddress('fd00::1'), true)
  assert.equal(privateAddress('93.184.216.34'), false)
  for (const bad of ['http://127.0.0.1/pack.zip', 'http://10.0.0.1/pack.zip', 'file:///etc/passwd',
    'http://[::1]/pack.zip', 'http://localhost/pack.zip', 'http://user:secret@93.184.216.34/pack.zip']) {
    await assert.rejects(publicUrl(bad))
  }
  assert.equal((await publicUrl('https://93.184.216.34/pack.zip')).host, '93.184.216.34')
})

test('the pushed pack is stored once and reported to the Live View', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'resource-pack-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const hash = crypto.createHash('sha1').update(PACK).digest('hex')
  let fetches = 0
  const fetchImpl = async () => {
    fetches++
    return new Response(PACK, { status: 200, headers: { 'content-length': String(PACK.length) } })
  }
  const packs = createResourcePacks({ dir, fetchImpl })
  const connection = new EventEmitter()
  connection.write = (name, data) => { connection.received = { name, data } }
  const client = { _client: connection }
  packs.watch(client, 'bot-1')
  assert.deepEqual(packs.stateFor('bot-1'), { status: 'none', hash: null, host: null, textures: 0, error: null })

  connection.emit('add_resource_pack', { uuid: 'u-1', url: 'https://93.184.216.34/pack.zip', hash })
  await until(() => packs.stateFor('bot-1').status !== 'pending')
  assert.deepEqual(connection.received, { name: 'resource_pack_receive', data: { uuid: 'u-1', result: 3 } })
  const ready = packs.stateFor('bot-1')
  assert.equal(ready.status, 'ready')
  assert.equal(ready.hash, hash)
  assert.equal(ready.textures, 2)
  assert.equal(fetches, 1)
  const manifest = JSON.parse(await readFile(path.join(dir, hash, 'manifest.json'), 'utf8'))
  assert.deepEqual(manifest.textures, ['custom_brick', 'stone'])
  assert.ok((await readdir(path.join(dir, hash, 'textures', 'block'))).includes('stone.png'))

  // A reconnect that pushes the same pack reuses the stored copy.
  connection.emit('add_resource_pack', { uuid: 'u-1', url: 'https://93.184.216.34/pack.zip', hash })
  await until(() => packs.stateFor('bot-1').status === 'ready')
  assert.equal(fetches, 1)

  // A hash that does not match the download is reported, never stored.
  const other = 'a'.repeat(40)
  connection.emit('add_resource_pack', { uuid: 'u-2', url: 'https://93.184.216.34/pack.zip', hash: other })
  await until(() => packs.stateFor('bot-1').status === 'error')
  assert.match(packs.stateFor('bot-1').error, /does not match/)
  assert.equal((await readdir(dir)).includes(other), false)
})

async function until(predicate) {
  const deadline = Date.now() + 3000
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}
