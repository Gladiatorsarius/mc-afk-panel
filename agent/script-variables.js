'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash, randomBytes } = require('node:crypto')

const MAX_VALUE_BYTES = 4 * 1024
const MAX_STATE_BYTES = 16 * 1024
const MAX_PENDING = 8
// The stored document repeats the variables with indentation and a header, so the
// file is read back with room to spare while the limit stays on the variables.
const MAX_FILE_BYTES = MAX_STATE_BYTES * 2 + 2048
const STORE_KIND = 'mc-panel script variables'
const STORE_VERSION = 2

const METHODS = new Set(['getVar', 'setVar', 'deleteVar'])

function error(code, message) {
  return Object.assign(new Error(message), { code })
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

// Define an own JSON key without invoking inherited setters.
function setKey(state, key, value) {
  Object.defineProperty(state, key, { value, writable: true, enumerable: true, configurable: true })
}

// Current files wrap the variables in a readable header. Files written before that
// header existed are a flat map of variables, so both shapes read the same way.
function variablesOf(parsed) {
  if (!isPlainObject(parsed)) return null
  if (parsed.version === STORE_VERSION && isPlainObject(parsed.variables)) return parsed.variables
  return parsed
}

function fileName(botId) {
  return `vars-${createHash('sha256').update(botId).digest('hex')}.json`
}

async function readState(file) {
  try {
    const raw = await fs.readFile(file)
    if (raw.length > MAX_FILE_BYTES) throw new Error('oversized store')
    const state = variablesOf(JSON.parse(raw))
    if (!state) throw new Error('invalid store')
    return state
  } catch (err) {
    if (err.code === 'ENOENT') return {}
    throw error('STORAGE_ERROR', 'could not read saved script variables')
  }
}

async function writeState(file, state, labels, checkActive) {
  const compact = JSON.stringify(state)
  if (Buffer.byteLength(compact) > MAX_STATE_BYTES) throw error('STORAGE_LIMIT', 'saved script variables are limited to 16 KiB')
  const document = {
    store: STORE_KIND,
    version: STORE_VERSION,
    bot: typeof labels.bot === 'string' ? labels.bot : null,
    botId: labels.botId,
    script: typeof labels.script === 'string' ? labels.script : null,
    variables: state
  }
  const raw = `${JSON.stringify(document, null, 2)}\n`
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

  // Read-only access for the panel. Returns the stored variables, or {} when the
  // pair has never written anything. A store that no longer parses throws.
  async read(scriptDir, botId) {
    return readState(path.join(scriptDir, fileName(botId)))
  }

  // Only host-selected IDs determine the namespace. Never accept an ID or file name over RPC.
  call(scriptDir, botId, method, params = {}, checkActive, labels = {}) {
    if (!METHODS.has(method)) throw error('UNKNOWN_METHOD', 'method not allowed')
    const { key, json } = params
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
    const file = path.join(scriptDir, fileName(botId))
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
        setKey(state, key, value)
      }
      await writeState(file, state, { ...labels, botId }, checkActive)
      return method === 'deleteVar' ? true : null
    }).finally(() => {
      if (--queue.pending === 0) this.queues.delete(file)
    })
    queue.tail = result.catch(() => {})
    return result
  }
}

module.exports = { ScriptVariables }
