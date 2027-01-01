'use strict'

// Runs inside the OS-isolated process. The bot API is only a JSON-lines RPC
// client on fd 3; every request is validated again by the parent.

const fs = require('fs')
const net = require('net')
const vm = require('vm')
const util = require('util')

const MAX_LOG_LINE = 512
const MAX_PROTOCOL_LINE = 64 * 1024
const MAX_TIMEOUT_MS = 30000
const MAX_VARIABLE_BYTES = 4 * 1024

let finished = false
const socket = new net.Socket({ fd: 3, readable: true, writable: true })
const pending = new Map()
const timers = new Set()
let nextId = 1
let buffer = ''

function writeLine(value) {
  if (finished && value.type !== 'done') return false
  try {
    socket.write(JSON.stringify(value) + '\n')
    return true
  } catch {
    return false
  }
}

function finish(payload) {
  if (finished) return
  finished = true
  for (const timer of timers) {
    clearTimeout(timer)
    clearInterval(timer)
  }
  timers.clear()
  const line = JSON.stringify(payload) + '\n'
  let exited = false
  const exit = () => {
    if (exited) return
    exited = true
    process.exit(payload.ok ? 0 : 1)
  }
  try {
    socket.write(line, exit)
  } catch {
    exit()
  }
  setTimeout(exit, 200)
}

function errorPayload(err) {
  const name = String(err && err.name ? err.name : 'Error').slice(0, 40)
  const raw = err && err.message !== undefined ? err.message : String(err)
  const message = String(raw).split(/\r?\n/)[0].slice(0, 300)
  return { name, message }
}

function finishError(err) {
  finish({ type: 'done', ok: false, error: errorPayload(err) })
}

let logWritten = 0

function logLine(line) {
  if (logWritten >= 2000) return
  for (const part of String(line).split(/\r?\n/).slice(0, 20)) {
    if (logWritten >= 2000) break
    logWritten++
    writeLine({ type: 'log', line: part.slice(0, MAX_LOG_LINE) })
  }
}

function log(...args) {
  let text
  try {
    text = util.formatWithOptions(
      { colors: false, depth: 2, maxArrayLength: 20, maxStringLength: MAX_LOG_LINE, breakLength: Infinity, compact: true },
      ...args
    )
  } catch {
    text = '[unprintable log value]'
  }
  logLine(text)
}

const safeConsole = {
  log: (...args) => log(...args),
  info: (...args) => log(...args),
  warn: (...args) => log(...args),
  error: (...args) => log(...args),
  debug: (...args) => log(...args)
}

function rpc(method, params) {
  if (finished) return Promise.reject(new Error('script already finished'))
  return new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    let ok = false
    try {
      ok = socket.write(JSON.stringify({ type: 'call', id, method, params }) + '\n')
    } catch {}
    if (!ok) {
      pending.delete(id)
      reject(new Error('sandbox channel closed'))
    }
  })
}

function variableKey(key) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(key)) {
    throw new TypeError('variable keys must be 1-64 letters, digits, underscores, dots or hyphens')
  }
  return key
}

function variableJson(value) {
  const json = JSON.stringify(value)
  if (json === undefined || Buffer.byteLength(json) > MAX_VARIABLE_BYTES) {
    throw new TypeError('variable values must be JSON of at most 4 KiB')
  }
  return json
}

const bot = {
  chat: (text) => rpc('chat', { text }),
  snapshot: () => rpc('snapshot', {}),
  closeWindow: (token) => rpc('closeWindow', { token }),
  getVar: async (key) => (await rpc('getVar', { key: variableKey(key) }))?.value,
  setVar: async (key, value) => rpc('setVar', { key: variableKey(key), json: variableJson(value) }),
  deleteVar: async (key) => rpc('deleteVar', { key: variableKey(key) }),
  trigger: async () => {
    const data = await rpc('trigger', {})
    return data === null ? null : Object.freeze(data)
  },
  waitForChat: (timeoutMs) => rpc('waitForChat', timeoutMs === undefined ? {} : { timeoutMs }),
  waitForWindow: (timeoutMs) => rpc('waitForWindow', timeoutMs === undefined ? {} : { timeoutMs }),
  clickSlot: async (token, slot, options) => {
    if (options !== undefined && (options === null || typeof options !== 'object')) {
      throw new TypeError('clickSlot options must be an object')
    }
    return rpc('clickSlot', {
      token,
      slot,
      button: options ? options.button : undefined,
      mode: options ? options.mode : undefined
    })
  }
}

function timeoutValue(value) {
  const ms = Number(value)
  if (!Number.isFinite(ms) || ms < 0 || ms > MAX_TIMEOUT_MS) {
    throw new RangeError(`timeout must be between 0 and ${MAX_TIMEOUT_MS} ms`)
  }
  return ms
}

function sandboxSetTimeout(fn, ms, ...args) {
  if (typeof fn !== 'function') throw new TypeError('setTimeout requires a function')
  const timer = setTimeout(() => {
    timers.delete(timer)
    try {
      fn(...args)
    } catch (err) {
      finishError(err)
    }
  }, timeoutValue(ms))
  timers.add(timer)
  return timer
}

function sandboxSetInterval(fn, ms, ...args) {
  if (typeof fn !== 'function') throw new TypeError('setInterval requires a function')
  const timer = setInterval(() => {
    try {
      fn(...args)
    } catch (err) {
      clearInterval(timer)
      timers.delete(timer)
      finishError(err)
    }
  }, Math.max(1, timeoutValue(ms)))
  timers.add(timer)
  return timer
}

function sandboxClearTimeout(timer) {
  if (!timer) return
  timers.delete(timer)
  clearTimeout(timer)
  clearInterval(timer)
}

function sandboxQueueMicrotask(fn) {
  if (typeof fn !== 'function') throw new TypeError('queueMicrotask requires a function')
  queueMicrotask(() => {
    try {
      fn()
    } catch (err) {
      finishError(err)
    }
  })
}

socket.setEncoding('utf8')
socket.on('data', (chunk) => {
  buffer += chunk
  if (buffer.length > MAX_PROTOCOL_LINE) {
    finishError(new Error('protocol message too large'))
    return
  }
  for (;;) {
    const end = buffer.indexOf('\n')
    if (end < 0) break
    const line = buffer.slice(0, end)
    buffer = buffer.slice(end + 1)
    if (!line.trim()) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      continue
    }
    if (!message || message.type !== 'reply') continue
    const waiter = pending.get(message.id)
    if (!waiter) continue
    pending.delete(message.id)
    if (message.ok) waiter.resolve(message.result === undefined ? null : message.result)
    else {
      const err = new Error(message.error && message.error.message ? message.error.message : 'bot call failed')
      err.code = message.error && message.error.code ? message.error.code : 'BOT_ERROR'
      waiter.reject(err)
    }
  }
})
socket.on('error', () => {
  if (!finished) finishError(new Error('sandbox channel failed'))
})
socket.on('close', () => {
  if (!finished) finishError(new Error('sandbox channel closed'))
})

process.on('uncaughtException', finishError)
process.on('unhandledRejection', finishError)

async function main() {
  const source = fs.readFileSync(0, 'utf8')
  const context = vm.createContext({
    bot,
    log: (...args) => log(...args),
    console: safeConsole,
    setTimeout: sandboxSetTimeout,
    clearTimeout: sandboxClearTimeout,
    setInterval: sandboxSetInterval,
    clearInterval: sandboxClearTimeout,
    queueMicrotask: sandboxQueueMicrotask
  })
  const script = new vm.Script(`(async () => {\n${source}\n})()`, { filename: 'script.js' })
  const result = script.runInContext(context)
  await Promise.resolve(result)
  if (!finished) finish({ type: 'done', ok: true })
}

main().catch(finishError)
