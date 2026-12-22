'use strict'

const { spawn } = require('node:child_process')
const http = require('node:http')
const net = require('node:net')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

function available(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer({ pauseOnConnect: true }, (client) => client.destroy())
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => server.close(resolve))
  })
}

function healthy(socketPath, pid) {
  return new Promise((resolve) => {
    const req = http.get({ socketPath, path: '/health', signal: AbortSignal.timeout(500) }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        body += chunk
        if (body.length > 8192) req.destroy()
      })
      res.on('error', () => resolve(false))
      res.on('close', () => resolve(false))
      res.on('end', () => {
        try {
          const health = JSON.parse(body)
          resolve(res.statusCode === 200 && health.ok === true && health.pid === pid)
        } catch { resolve(false) }
      })
    })
    req.on('error', () => resolve(false))
    req.on('close', () => resolve(false))
  })
}

async function run({ socket, port, fingerprint }) {
  const children = new Set()
  let stopping = false
  let deadline
  function stop(code = 1) {
    if (stopping) return
    stopping = true
    process.exitCode = code
    for (const child of children) child.kill('SIGTERM')
    if (children.size) {
      deadline = setTimeout(() => {
        for (const child of children) child.kill('SIGKILL')
      }, 8000)
      deadline.unref()
    }
  }
  function start(role) {
    const child = spawn(process.execPath, [path.join(__dirname, 'local-panel.js'), role, fingerprint], {
      stdio: 'inherit'
    })
    children.add(child)
    child.once('error', () => {
      console.error(`[panel dev] could not launch ${role}`)
      stop()
    })
    child.once('close', (code, signal) => {
      children.delete(child)
      if (children.size === 0) clearTimeout(deadline)
      if (!stopping) {
        console.error(`[panel dev] ${role} exited (${signal || code}); stopping the panel`)
        stop()
      }
    })
    return child
  }
  process.on('SIGINT', () => stop(130))
  process.on('SIGTERM', () => stop(143))
  try {
    try { await available(port) } catch { throw new Error('QA loopback port is unavailable') }
    if (stopping) return
    const agent = start('agent')
    const readyBy = performance.now() + 15000
    while (!stopping && performance.now() < readyBy) {
      if (await healthy(socket, agent.pid)) {
        if (!stopping) start('web')
        return
      }
      await delay(100)
    }
    if (!stopping) throw new Error('QA agent did not become ready')
  } catch (err) {
    if (!stopping) console.error(`[panel dev] ${err.message}`)
    stop()
  }
}

module.exports = { run }
