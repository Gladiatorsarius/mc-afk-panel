'use strict'

const { spawn, execFileSync } = require('child_process')
const fs = require('fs')
const path = require('path')

const NODE = process.execPath
const RUNNER = path.join(__dirname, 'script-runner.js')
const MAX_PROTOCOL_LINE = 64 * 1024
const MAX_LOG_LINE = 512
const MAX_REPLY_BYTES = 64 * 1024

const SANDBOX_LIMITS = {
  wallMs: 30000,
  cpuSeconds: 10,
  addressSpaceKb: 1228800,
  noFile: 32,
  heapMb: 96,
  fileSize: 0,
  core: 0
}

const WRAPPER = `
set -euo pipefail
NODE=$1
RUNNER=$2
shift 2
ROOT=/tmp/mc-script-root
/usr/bin/mount -t tmpfs -o nosuid,nodev,size=2m tmpfs /tmp
/bin/mkdir -p "$ROOT/app"
: > "$ROOT/node"
/usr/bin/mount --bind "$NODE" "$ROOT/node"
/usr/bin/mount -o remount,bind,ro "$ROOT/node"
: > "$ROOT/app/runner.js"
/usr/bin/mount --bind "$RUNNER" "$ROOT/app/runner.js"
/usr/bin/mount -o remount,bind,ro "$ROOT/app/runner.js"
for lib in "$@"; do
  DIR="\${lib%/*}"
  /bin/mkdir -p "$ROOT$DIR"
  : > "$ROOT$lib"
  /usr/bin/mount --bind "$lib" "$ROOT$lib"
  /usr/bin/mount -o remount,bind,ro "$ROOT$lib"
done
ulimit -t ${SANDBOX_LIMITS.cpuSeconds}
ulimit -v ${SANDBOX_LIMITS.addressSpaceKb}
ulimit -n ${SANDBOX_LIMITS.noFile}
ulimit -f ${SANDBOX_LIMITS.fileSize}
ulimit -c ${SANDBOX_LIMITS.core}
exec /usr/sbin/chroot "$ROOT" /node --permission --max-old-space-size=${SANDBOX_LIMITS.heapMb} /app/runner.js
`

let cachedLibs = null

function nodeLibs() {
  if (cachedLibs) return cachedLibs
  let output
  try {
    output = execFileSync('/usr/bin/ldd', [NODE], { encoding: 'utf8', timeout: 5000 })
  } catch (err) {
    throw sandboxError('SANDBOX_UNAVAILABLE', `could not resolve Node shared libraries: ${err.message}`)
  }
  const libs = []
  for (const line of output.split('\n')) {
    const match = line.match(/(\/\S+)\s+\(0x/)
    if (match) libs.push(match[1])
  }
  if (!libs.length) throw sandboxError('SANDBOX_UNAVAILABLE', 'could not resolve Node shared libraries')
  cachedLibs = [...new Set(libs)]
  return cachedLibs
}

function sandboxError(code, message, extra) {
  const err = new Error(message)
  err.code = code
  if (extra) Object.assign(err, extra)
  return err
}

function cleanErrorMessage(value) {
  return String(value == null ? '' : value).split(/\r?\n/)[0].slice(0, 300)
}

function runScript(options) {
  const source = options && options.source
  const call = options && options.call
  const onLog = options && options.onLog
  const wallMs = options && Number.isFinite(options.wallMs) && options.wallMs > 0 ? options.wallMs : SANDBOX_LIMITS.wallMs
  if (typeof source !== 'string') throw sandboxError('INVALID_SCRIPT', 'script source must be a string')
  if (typeof call !== 'function') throw sandboxError('INVALID_ARGUMENT', 'call handler is required')

  let libs
  try {
    libs = nodeLibs()
  } catch (err) {
    const failed = Promise.reject(err)
    failed.catch(() => {})
    return { pid: null, kill() {}, promise: failed }
  }

  let child
  try {
    child = spawn('/usr/bin/unshare', [
      '--user', '--map-root-user', '--mount', '--net', '--pid', '--fork', '--ipc', '--uts',
      '--propagation', 'private', '--kill-child',
      '/usr/bin/bash', '--noprofile', '--norc', '-c', WRAPPER, 'sandbox', NODE, RUNNER, ...libs
    ], {
      stdio: ['pipe', 'ignore', 'pipe', 'pipe'],
      env: {}
    })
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

  const timer = setTimeout(() => {
    timedOut = true
    try { child.kill('SIGKILL') } catch {}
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
      finishTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
      }, 500)
    }
  }

  proto.setEncoding('utf8')
  proto.on('data', (chunk) => {
    protocol += chunk
    if (protocol.length > MAX_PROTOCOL_LINE) {
      try { child.kill('SIGKILL') } catch {}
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

  child.on('exit', (code, signal) => {
    clearTimeout(timer)
    if (killed) return settle(sandboxError('CANCELLED', 'script run was cancelled'))
    if (timedOut) return settle(sandboxError('TIMEOUT', `script exceeded the ${Math.round(wallMs / 1000)}s wall limit`))
    if (doneMessage) {
      if (doneMessage.ok) return settle(null, { ok: true })
      return settle(null, { ok: false, error: doneMessage.error })
    }
    if (signal === 'SIGXCPU' || signal === 'SIGKILL') {
      return settle(sandboxError('CPU_LIMIT', `script exceeded the ${SANDBOX_LIMITS.cpuSeconds}s CPU limit`))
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
      try { child.kill('SIGKILL') } catch {}
    },
    promise
  }
}

module.exports = { runScript, SANDBOX_LIMITS, RUNNER }
