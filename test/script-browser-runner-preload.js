'use strict'

// Additional browser fixture for runners without disposable cgroups/userns.
// Keeps the production VM, RPC and ScriptManager, but deliberately does not
// claim OS isolation. Load only alongside the in-memory bot preload in tests.
const { spawn } = require('node:child_process')
const path = require('node:path')
const readline = require('node:readline')
const assert = require('node:assert/strict')
assert.ok(process.env.PANEL_TEST_CONTROL && process.env.PANEL_TEST_STATE)
const sandbox = require('../agent/script-sandbox')

sandbox.runScript = ({ source, call, onLog }) => {
  const child = spawn(process.execPath, [path.join(__dirname, '../agent/script-runner.js')], {
    stdio: ['pipe', 'ignore', 'inherit', 'pipe']
  })
  const peer = child.stdio[3]
  child.stdin.on('error', () => {})
  child.stdin.end(source)
  const reply = (value) => { if (!peer.destroyed && peer.writable) peer.write(JSON.stringify(value) + '\n', () => {}) }
  const promise = new Promise((resolve) => {
    const lines = readline.createInterface({ input: peer })
    lines.on('error', () => {})
    peer.on('error', () => {})
    lines.on('line', async (line) => {
      const msg = JSON.parse(line)
      if (msg.type === 'log') onLog(msg.line)
      if (msg.type === 'done') resolve(msg)
      if (msg.type !== 'call') return
      try {
        const result = await call(msg.method, msg.params)
        reply({ type: 'reply', id: msg.id, ok: true, result })
      } catch (err) {
        reply({ type: 'reply', id: msg.id, ok: false, error: { code: err.code, message: err.message } })
      }
    })
    child.on('exit', () => resolve({ ok: false, error: { code: 'TEST_RUNNER_EXIT', message: 'fixture runner exited' } }))
    child.on('error', (error) => resolve({ ok: false, error }))
  })
  return { promise, kill: () => child.kill() }
}
