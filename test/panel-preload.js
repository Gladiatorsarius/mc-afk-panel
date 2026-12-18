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
    this.clicks = []
    this.ended = false
    this.currentWindow = null
    this.windowCounter = 0
    this.inventory = { items: () => [] }
    this.entity = { position: { x: 1, y: 64, z: 2 } }
    this.health = 20
    this.food = 20
    this.pendingClicks = new Set()
  }
  openWindow(id) {
    const window = {
      id: id === undefined ? ++this.windowCounter : id,
      title: 'Test Chest',
      slots: Array.from({ length: 9 }, (_, slot) => ({ slot, name: `slot_${slot}`, count: 1, displayName: `Slot ${slot}` }))
    }
    this.currentWindow = window
    this.emit('windowOpen', window)
    return window
  }
  closeWindow() {
    if (!this.currentWindow) return
    const window = this.currentWindow
    this.currentWindow = null
    this.emit('windowClose', window)
  }
  chat(command) {
    this.chats.push(command)
    if (command === '/open') this.openWindow()
    else if (command === '/swap') this.openWindow(1)
    else if (command === '/close') this.closeWindow()
    else if (command === '/respawn') {
      this.currentWindow = null
      this.emit('respawn')
    } else if (command === '/emit-chat') {
      this.emit('chat', 'Tester', 'hello from fake')
    }
  }
  clickWindow(slot, button, mode) {
    this.clicks.push({ slot, button, mode })
    if (control) fs.appendFileSync(path.join(control, 'clicks.log'), JSON.stringify({ slot, button, mode }) + '\n')
    if (failing('hold-click')) {
      return new Promise((resolve) => {
        const timer = setInterval(() => {
          if (failing('hold-click')) return
          clearInterval(timer)
          this.pendingClicks.delete(entry)
          resolve()
        }, 20)
        const entry = { timer, resolve }
        this.pendingClicks.add(entry)
        this.once('end', () => clearInterval(timer))
      })
    }
    if (failing('reject-click')) return Promise.reject(new Error('fake click rejected'))
    return Promise.resolve()
  }
  look() {}
  quit() { this.end() }
  end() {
    if (this.ended) return
    this.ended = true
    for (const entry of this.pendingClicks) clearInterval(entry.timer)
    this.pendingClicks.clear()
    this.currentWindow = null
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
