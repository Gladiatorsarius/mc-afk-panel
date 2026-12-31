'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash, randomBytes } = require('node:crypto')

const MAX_VALUE_BYTES = 4 * 1024
const MAX_STATE_BYTES = 16 * 1024
const MAX_PENDING = 8

function error(code, message) {
  return Object.assign(new Error(message), { code })
}

async function readState(file) {
  try {
    const raw = await fs.readFile(file)
    if (raw.length > MAX_STATE_BYTES) throw new Error('oversized store')
    const state = JSON.parse(raw)
    if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('invalid store')
    return state
  } catch (err) {
    if (err.code === 'ENOENT') return {}
    throw error('STORAGE_ERROR', 'could not read saved script variables')
  }
}

async function writeState(file, state, checkActive) {
  const raw = JSON.stringify(state)
  if (Buffer.byteLength(raw) > MAX_STATE_BYTES) throw error('STORAGE_LIMIT', 'saved script variables are limited to 16 KiB')
  const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`
  const writeError = () => { throw error('STORAGE_ERROR', 'could not save script variables') }
  try {
    await fs.writeFile(temp, raw, { flag: 'wx', mode: 0o600 }).catch(writeError)
    // Submitting the atomic rename commits the change; a stop before this check must not publish it.
    checkActive()
    await fs.rename(temp, file).catch(writeError)
  } catch (err) {
    await fs.rm(temp, { force: true }).catch(() => {})
    throw err
  }
}

class ScriptVariables {
  constructor() {
    this.queues = new Map()
  }

  // Only host-selected IDs determine the namespace. Never accept an ID or file name over RPC.
  call(scriptDir, botId, method, { key, json }, checkActive) {
    if (typeof key !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(key)) {
      throw error('INVALID_PARAMS', 'variable keys must be 1-64 letters, digits, underscores, dots or hyphens')
    }
    let value
    if (method === 'setVar') {
      if (typeof json !== 'string' || Buffer.byteLength(json) > MAX_VALUE_BYTES) {
        throw error('INVALID_PARAMS', 'variable values must be JSON of at most 4 KiB')
      }
      try { value = JSON.parse(json) } catch { throw error('INVALID_PARAMS', 'variable value must be JSON') }
    }
    const name = createHash('sha256').update(botId).digest('hex')
    const file = path.join(scriptDir, `vars-${name}.json`)
    let queue = this.queues.get(file)
    if (!queue) {
      queue = { tail: Promise.resolve(), pending: 0 }
      this.queues.set(file, queue)
    }
    if (queue.pending >= MAX_PENDING) throw error('BUSY', 'too many pending variable calls')
    queue.pending++
    const result = queue.tail.then(async () => {
      checkActive()
      const state = await readState(file)
      checkActive()
      const exists = Object.hasOwn(state, key)
      if (method === 'getVar') return exists ? { value: state[key] } : null
      if (method === 'deleteVar') {
        if (!exists) return false
        delete state[key]
      } else {
        if (exists && JSON.stringify(state[key]) === JSON.stringify(value)) return null
        // Define an own JSON key without invoking inherited setters.
        Object.defineProperty(state, key, { value, writable: true, enumerable: true, configurable: true })
      }
      await writeState(file, state, checkActive)
      return method === 'deleteVar' ? true : null
    }).finally(() => {
      if (--queue.pending === 0) this.queues.delete(file)
    })
    queue.tail = result.catch(() => {})
    return result
  }
}

module.exports = { ScriptVariables }
