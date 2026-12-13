'use strict'

// Minimal Minecraft Java status server used only by the tests. It answers the
// handshake + status request with the configured version, and the ping with a
// pong, so agent/versions.js can be exercised without a real server.
const net = require('net')

function encodeVarint(value) {
  const bytes = []
  let v = value >>> 0
  do {
    let byte = v & 0x7f
    v >>>= 7
    if (v) byte |= 0x80
    bytes.push(byte)
  } while (v)
  return Buffer.from(bytes)
}

function decodeVarint(buffer, offset) {
  let value = 0
  let shift = 0
  let index = offset
  for (;;) {
    if (index >= buffer.length) return null
    const byte = buffer[index++]
    value |= (byte & 0x7f) << shift
    if (!(byte & 0x80)) return { value, offset: index }
    shift += 7
    if (shift > 35) return null
  }
}

function packet(id, payload) {
  const body = Buffer.concat([encodeVarint(id), payload])
  return Buffer.concat([encodeVarint(body.length), body])
}

function string(value) {
  const data = Buffer.from(value, 'utf8')
  return Buffer.concat([encodeVarint(data.length), data])
}

function startFakeStatusServer({ protocol, version = 'test', motd = 'fake', port = 0 }) {
  const sockets = new Set()
  const status = JSON.stringify({
    version: { name: version, protocol },
    players: { online: 0, max: 20 },
    description: { text: motd }
  })
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    let buffer = Buffer.alloc(0)
    let packets = 0
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        const length = decodeVarint(buffer, 0)
        if (!length || buffer.length < length.offset + length.value) break
        const body = buffer.subarray(length.offset, length.offset + length.value)
        buffer = buffer.subarray(length.offset + length.value)
        if (packets === 0) {
          packets = 1
          continue
        }
        const id = decodeVarint(body, 0)
        if (!id) continue
        if (id.value === 0) socket.write(packet(0, string(status)))
        else if (id.value === 1) socket.write(packet(1, body.subarray(id.offset, id.offset + 8)))
      }
    })
  })
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((done) => {
          for (const socket of sockets) socket.destroy()
          server.close(done)
        })
      })
    })
  })
}

module.exports = { startFakeStatusServer }
