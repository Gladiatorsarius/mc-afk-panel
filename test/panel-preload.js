'use strict'

// Test-only process preload: deterministic Microsoft auth, an in-memory bot, and
// controllable filesystem failures. Production code is loaded unchanged after this.
const fs = require('fs')
const path = require('path')
const { EventEmitter } = require('events')
const auth = require('../agent/auth')
const mineflayer = require('mineflayer')

const control = process.env.PANEL_TEST_CONTROL
const stateFile = process.env.PANEL_TEST_STATE

function failing(operation) {
  return !!control && fs.existsSync(path.join(control, operation))
}

const writeFileSync = fs.writeFileSync
const renameSync = fs.renameSync
const chmodSync = fs.chmodSync

fs.writeFileSync = function (file, ...args) {
  if (failing('fail-write') && String(file) === stateFile + '.tmp') throw new Error('injected state write failure')
  return writeFileSync.call(fs, file, ...args)
}
fs.renameSync = function (from, to, ...args) {
  if (failing('fail-rename') && String(from) === stateFile + '.tmp' && String(to) === stateFile) {
    throw new Error('injected state rename failure')
  }
  return renameSync.call(fs, from, to, ...args)
}
fs.chmodSync = function (file, ...args) {
  if (failing('fail-chmod') && String(file) === stateFile) throw new Error('injected post-commit chmod failure')
  return chmodSync.call(fs, file, ...args)
}

const signInCounts = new Map()
auth.signIn = async (accountId, onMsaCode) => {
  const count = (signInCounts.get(accountId) || 0) + 1
  signInCounts.set(accountId, count)
  const code = {
    user_code: `CODE-${accountId.toUpperCase()}-${count}`,
    verification_uri: 'https://www.microsoft.com/link',
    expires_in: accountId === 'account-short' ? Number(process.env.PANEL_TEST_SHORT_TTL || 0.25) : 30
  }
  setImmediate(() => onMsaCode(code))
  if (accountId === 'account-profile') {
    await new Promise((resolve) => setTimeout(resolve, 100))
    return { name: 'ProfileName' }
  }
  return new Promise(() => {})
}

class FakeClient extends EventEmitter {
  constructor(options) {
    super()
    this.options = options
    this.username = 'FakeBot'
    this.physicsEnabled = false
    this.chats = []
    this.ended = false
  }
  chat(command) { this.chats.push(command) }
  look() {}
  quit() { this.end() }
  end() {
    if (this.ended) return
    this.ended = true
    this.emit('end', 'stopped')
  }
}

mineflayer.createBot = (options) => {
  const client = new FakeClient(options)
  if (failing('chat-history')) {
    client.player = { uuid: '9C96BE49-98F5-40AD-8A08-2D709EB0994A' }
    client.once('spawn', () => queueMicrotask(() => {
      const send = (text, position, sender) => client.emit('message', { toString: () => text }, position, sender)
      send('Incoming Zürich <b>text</b>', 'chat', 'other-player')
      send('System notice token=secret-example', 'system')
      send('Action bar should be ignored', 'game_info')
      send('Own message should be ignored', 'chat', '9c96be4998f540ad8a082d709eb0994a')
    }))
  }
  if (failing('probe-hold')) {
    const timer = setInterval(() => {
      if (failing('probe-hold')) return
      clearInterval(timer)
      if (!client.ended) client.emit('spawn')
    }, 10)
    client.on('end', () => clearInterval(timer))
  } else {
    setImmediate(() => { if (!client.ended) client.emit('spawn') })
  }
  return client
}
