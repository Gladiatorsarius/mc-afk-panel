'use strict'

const { spawn, execFile } = require('child_process')
const { promisify } = require('util')
const { randomBytes } = require('crypto')
const fs = require('fs')
const path = require('path')

const NODE = process.execPath
const RUNNER = path.join(__dirname, 'script-runner.js')
const GUARD = path.join(__dirname, '.panel-script-guard')
const ENTRY = path.join(__dirname, 'script-sandbox-entry.sh')
const SYSTEMD_RUN = '/usr/bin/systemd-run'
const exec = promisify(execFile)
const SYSTEMCTL = '/usr/bin/systemctl'
const MAX_PROTOCOL_LINE = 64 * 1024
const MAX_LOG_LINE = 512
const MAX_REPLY_BYTES = 64 * 1024

const SANDBOX_LIMITS = {
  wallMs: 10 * 60 * 1000,
  cpuSeconds: 10,
  addressSpaceKb: 1228800,
  scopeMemoryBytes: 256 * 1024 * 1024,
  scopeTasks: 32,
  noFile: 32,
  heapMb: 96,
  swapBytes: 0
}

let libsPromise

function nodeLibs() {
  if (!libsPromise) {
    libsPromise = exec('/usr/bin/ldd', [NODE], { encoding: 'utf8', timeout: 5000 })
      .then(({ stdout }) => {
        const libs = [...new Set([...stdout.matchAll(/(\/\S+)\s+\(0x/g)].map((m) => m[1]))]
        if (!libs.length) throw new Error('no Node shared libraries were found')
        return libs
      }).catch((err) => {
        libsPromise = null
        throw sandboxError('SANDBOX_UNAVAILABLE', `could not resolve Node shared libraries: ${err.message}`)
      })
  }
  return libsPromise
}

function sandboxError(code, message, extra) {
  const err = new Error(message)
  err.code = code
  if (extra) Object.assign(err, extra)
  return err
}

function cleanErrorMessage(value, max = 300) {
  return String(value == null ? '' : value).split(/\r?\n/)[0].slice(0, max)
}

function runScript(options) {
  const source = options && options.source
  const call = options && options.call
  const onLog = options && options.onLog
  const wallMs = options && Number.isFinite(options.wallMs) && options.wallMs > 0 ? Math.min(options.wallMs, SANDBOX_LIMITS.wallMs) : SANDBOX_LIMITS.wallMs
  if (typeof source !== 'string') throw sandboxError('INVALID_SCRIPT', 'script source must be a string')
  if (typeof call !== 'function') throw sandboxError('INVALID_ARGUMENT', 'call handler is required')

  const scope = `mc-panel-script-${randomBytes(12).toString('hex')}.scope`
  const parent = process.env.PANEL_SCRIPT_PARENT_UNIT
  const runtimeDir = `/run/user/${process.getuid()}`
  const scopeEnv = { XDG_RUNTIME_DIR: runtimeDir, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtimeDir}/bus` }
  // Cancellation and reservation callers still receive an immediate handle while
  // the first dependency check runs off the event loop. Closing that handle
  // before the async check finishes prevents any process from being launched.
  let live = null
  let canceled = false
  const promise = (async () => {
    if (process.env.NODE_ENV === 'production' && !parent) {
      throw sandboxError('SANDBOX_UNAVAILABLE', 'production Scripts requires the panel systemd service')
    }
    if (parent && !/^[a-zA-Z0-9_.@-]+\.service$/.test(parent)) {
      throw sandboxError('SANDBOX_UNAVAILABLE', 'invalid parent systemd service name')
    }
    try {
      fs.accessSync(GUARD, fs.constants.X_OK)
      if (!fs.statSync(path.join(runtimeDir, 'bus')).isSocket()) throw new Error('not a socket')
    } catch {
      throw sandboxError('SANDBOX_UNAVAILABLE', 'script guard and delegated user systemd are required')
    }
    const libs = await nodeLibs()
    if (canceled) throw sandboxError('CANCELLED', 'script run was cancelled')
    live = launch({ source, call, onLog, wallMs, scope, parent, scopeEnv, libs })
    return live.promise
  })()
  promise.catch(() => {})
  return {
    get pid() { return live?.pid ?? null },
    kill() { canceled = true; live?.kill() },
    promise
  }
}

function launch({ source, call, onLog, wallMs, scope, parent, scopeEnv, libs }) {
  let child
  try {
    child = spawn(GUARD, [
      '--bind-parent', String(process.pid), SYSTEMD_RUN,
      '--user', '--scope', '--quiet', '--collect', `--unit=${scope}`,
      `--property=MemoryMax=${SANDBOX_LIMITS.scopeMemoryBytes}`,
      `--property=TasksMax=${SANDBOX_LIMITS.scopeTasks}`,
      `--property=MemorySwapMax=${SANDBOX_LIMITS.swapBytes}`,
      // A user script (including PID 1 in its namespace) need not honor SIGTERM.
      '--property=KillMode=control-group',
      '--property=KillSignal=SIGKILL',
      '--property=TimeoutStopSec=5s',
      `--property=RuntimeMaxSec=${SANDBOX_LIMITS.wallMs}ms`,
      ...(parent ? [`--property=BindsTo=${parent}`, `--property=After=${parent}`] : []),
      '/usr/bin/env', '-i', '/usr/bin/unshare',
      '--user', '--map-root-user', '--mount', '--net', '--pid', '--fork', '--ipc', '--uts',
      '--propagation', 'private', '--kill-child',
      '/usr/bin/bash', '--noprofile', '--norc', ENTRY, NODE, RUNNER, GUARD, scope,
      ...['scopeMemoryBytes', 'scopeTasks', 'cpuSeconds', 'addressSpaceKb', 'noFile', 'heapMb', 'swapBytes']
        .map((key) => String(SANDBOX_LIMITS[key])),
      ...libs
    ], { stdio: ['pipe', 'ignore', 'pipe', 'pipe'], env: scopeEnv })
  } catch (err) {
    const failed = Promise.reject(sandboxError('SANDBOX_UNAVAILABLE', `could not start sandbox: ${err.message}`))
    failed.catch(() => {})
    return { pid: null, kill() {}, promise: failed }
  }

  let settled = false
  let killed = false
  let timedOut = false
  let doneMessage = null
  let protocol = ''
  let stderr = ''
  let finishTimer = null
  let stopping = false
  let resolvePromise
  let rejectPromise

  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  promise.catch(() => {})

  const proto = child.stdio[3]
  const stderrStream = child.stderr
  child.stdin.on('error', () => {})
  proto.on('error', () => {})
  stderrStream.on('data', (chunk) => {
    if (stderr.length < 1024) stderr += String(chunk).slice(0, 1024 - stderr.length)
  })

  function stopScope() {
    if (stopping) return
    stopping = true
    try { child.kill('SIGKILL') } catch {}
    const stoppingUnit = spawn(SYSTEMCTL, ['--user', 'stop', '--no-block', scope], {
      stdio: 'ignore', env: scopeEnv
    })
    stoppingUnit.on('error', () => {})
    stoppingUnit.unref()
  }

  const timer = setTimeout(() => {
    timedOut = true
    stopScope()
  }, wallMs)

  function settle(err, result) {
    if (settled) return
    settled = true
    clearTimeout(timer)
    clearTimeout(finishTimer)
    if (err) rejectPromise(err)
    else resolvePromise(result)
  }

  function sendReply(message) {
    if (settled || !proto.writable) return
    try {
      const line = JSON.stringify(message) + '\n'
      if (Buffer.byteLength(line) > MAX_REPLY_BYTES) {
        proto.write(JSON.stringify({ type: 'reply', id: message.id, ok: false, error: { code: 'RPC_TOO_LARGE', message: 'bot call result is too large' } }) + '\n')
        return
      }
      proto.write(line)
    } catch {}
  }

  function handleLine(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (!message || typeof message !== 'object') return
    if (message.type === 'log') {
      if (typeof message.line === 'string' && typeof onLog === 'function') {
        onLog(message.line.slice(0, MAX_LOG_LINE))
      }
      return
    }
    if (message.type === 'call') {
      if (!Number.isInteger(message.id) || typeof message.method !== 'string') return
      Promise.resolve()
        .then(() => call(message.method, message.params && typeof message.params === 'object' ? message.params : {}))
        .then((result) => sendReply({ type: 'reply', id: message.id, ok: true, result: result === undefined ? null : result }))
        .catch((err) => sendReply({
          type: 'reply',
          id: message.id,
          ok: false,
          error: { code: String(err && err.code ? err.code : 'BOT_ERROR').slice(0, 40), message: cleanErrorMessage(err && err.message ? err.message : err) }
        }))
      return
    }
    if (message.type === 'done') {
      if (doneMessage) return
      doneMessage = { ok: message.ok === true }
      if (!doneMessage.ok) {
        const error = message.error && typeof message.error === 'object' ? message.error : {}
        doneMessage.error = {
          code: typeof error.code === 'string' && error.code ? error.code.slice(0, 40) : 'SCRIPT_ERROR',
          name: typeof error.name === 'string' ? error.name.slice(0, 40) : 'Error',
          message: typeof error.message === 'string' ? error.message.slice(0, 300) : 'script failed'
        }
      }
      finishTimer = setTimeout(stopScope, 500)
    }
  }

  proto.setEncoding('utf8')
  proto.on('data', (chunk) => {
    protocol += chunk
    if (protocol.length > MAX_PROTOCOL_LINE) {
      stopScope()
      protocol = ''
      return
    }
    for (;;) {
      const end = protocol.indexOf('\n')
      if (end < 0) break
      const line = protocol.slice(0, end)
      protocol = protocol.slice(end + 1)
      if (line.trim()) handleLine(line)
    }
  })

  child.on('error', (err) => {
    settle(sandboxError('SANDBOX_UNAVAILABLE', `could not start sandbox: ${err.message}`))
  })

  // The last RPC result can arrive after the process exits, but before pipes close.
  child.on('close', (code, signal) => {
    clearTimeout(timer)
    if (killed) return settle(sandboxError('CANCELLED', 'script run was cancelled'))
    if (timedOut) return settle(sandboxError('TIMEOUT', `script exceeded the ${Math.round(wallMs / 1000)}s wall limit`))
    if (doneMessage) {
      if (doneMessage.ok) return settle(null, { ok: true })
      return settle(null, { ok: false, error: doneMessage.error })
    }
    if (signal === 'SIGXCPU') return settle(sandboxError('CPU_LIMIT', `script exceeded the ${SANDBOX_LIMITS.cpuSeconds}s CPU limit`))
    if (signal === 'SIGKILL' || code === 137) return settle(sandboxError('RESOURCE_LIMIT', 'script runner was killed; inspect systemd scope limits'))
    if (code === 70 || code === 78 || /Failed to (start|connect)|script scope limits not enforced/.test(stderr)) {
      return settle(sandboxError('SANDBOX_UNAVAILABLE', `script guard or delegated scope limits could not be established${stderr ? ': ' + cleanErrorMessage(stderr, 180) : ''}`))
    }
    if (signal === 'SIGABRT' || signal === 'SIGSEGV') {
      return settle(sandboxError('MEMORY_LIMIT', 'script exceeded the memory limit or aborted'))
    }
    const detail = stderr ? `: ${cleanErrorMessage(stderr)}` : ''
    settle(sandboxError('SANDBOX_EXIT', `sandbox exited (${signal || `code ${code}`})${detail}`))
  })

  try {
    child.stdin.end(source, 'utf8')
  } catch {}

  return {
    pid: child.pid,
    kill() {
      if (settled) return
      killed = true
      stopScope()
    },
    promise
  }
}

module.exports = { runScript, SANDBOX_LIMITS, RUNNER }
