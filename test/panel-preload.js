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
const clockFile = process.env.PANEL_TEST_CLOCK
const chatFile = process.env.PANEL_TEST_CHATS
if (clockFile) {
  const realNow = Date.now
  Date.now = () => fs.existsSync(clockFile) ? Number(fs.readFileSync(clockFile, 'utf8')) : realNow()
}

function failing(operation) {
  return !!control && fs.existsSync(path.join(control, operation))
}

const writeFileSync = fs.writeFileSync
const renameSync = fs.renameSync
const chmodSync = fs.chmodSync

fs.writeFileSync = function (file, ...args) {
  if (String(file) === stateFile + '.tmp') {
    if (failing('fail-write')) throw new Error('injected state write failure')
    if (failing('fail-write-once')) {
      fs.rmSync(path.join(control, 'fail-write-once'))
      throw new Error('injected one-time state write failure')
    }
  }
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
  chat(command) {
    this.chats.push(command)
    if (chatFile) fs.appendFileSync(chatFile, JSON.stringify(command) + '\n')
  }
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
