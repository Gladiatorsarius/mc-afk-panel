'use strict'

// Use the real Mineflayer client, but only against the local offline-mode test
// server. Keep Microsoft auth and network credentials out of the fixture.
const mineflayer = require('mineflayer')
const createBot = mineflayer.createBot
mineflayer.createBot = (options) => {
  if (options.host !== '127.0.0.1') throw new Error('Test bot must stay on loopback')
  return createBot({ ...options, auth: 'offline' })
}
