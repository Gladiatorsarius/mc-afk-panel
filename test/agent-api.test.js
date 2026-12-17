'use strict'

const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const { spawn } = require('node:child_process')
const { once } = require('node:events')

const root = path.join(__dirname, '..')
const dataRoot = path.join(root, 'data')
fs.mkdirSync(dataRoot, { recursive: true, mode: 0o700 })
const dataDir = fs.mkdtempSync(path.join(dataRoot, 'agent-api-test-'))
const socket = path.join(dataDir, 'agent.sock')
const legacyState = {
  version: 1,
  settings: { joinDelayMs: 0, extraCommands: ['/extra'], antiIdle: false, webhookUrl: 'http://example.invalid/legacy', detailedLogs: false, staggerMs: 2000 },
  accounts: [],
  servers: [],
  bots: [{ id: 'bot1', name: 'Test bot', accountId: 'missing', serverId: 'missing', desiredState: 'stopped', joinCommand: '/join', createdAt: Date.now() }]
}
fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify(legacyState), { mode: 0o600 })
const child = spawn(process.execPath, [path.join(root, 'agent', 'index.js')], {
  env: { ...process.env, PANEL_DATA_DIR: dataDir, PANEL_SOCKET: socket, NOTIFY_SOCKET: '' },
  stdio: ['ignore', 'pipe', 'pipe']
})
let output = ''
child.stdout.on('data', (chunk) => { output += chunk })
child.stderr.on('data', (chunk) => { output += chunk })

function request(method, requestPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body)
    const req = http.request({
      socketPath: socket,
      path: requestPath,
      method,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}
    }, (res) => {
      let text = ''
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => {
        let data = {}
        try { data = JSON.parse(text) } catch { data = { text } }
        resolve({ status: res.statusCode, data })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

async function waitFor(check, message, timeout = 5000) {
  const deadline = Date.now() + timeout
  while (true) {
    try {
      const value = await check()
      if (value) return value
    } catch {}
    if (Date.now() > deadline) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function main() {
  await waitFor(async () => (await request('GET', '/health')).status === 200, 'agent did not start')
  const initial = await request('GET', '/state')
  assert.equal(initial.status, 200)
  assert.deepEqual(initial.data.automations, [], 'legacy join settings must not migrate into automations')
  assert.deepEqual(initial.data.customNodes, [])
  assert.equal(initial.data.bots[0].joinCommand, undefined)
  assert.deepEqual(initial.data.bots[0].settings, { webhookUrl: 'http://example.invalid/legacy', detailedLogs: false })
  assert.deepEqual(initial.data.bots[0].variables, {})
  assert.deepEqual(initial.data.bots[0].automationAttachments, [])

  const invalidSettings = await request('PUT', '/bots/bot1/settings', { webhookUrl: '' })
  assert.equal(invalidSettings.status, 400)
  const settings = await request('PUT', '/bots/bot1/settings', {
    detailedLogs: true,
    webhookUrl: 'http://127.0.0.1:9000/hook',
    joinCommand: '/legacy',
    joinDelayMs: 50,
    extraCommands: ['/extra'],
    antiIdle: true
  })
  assert.equal(settings.status, 200, JSON.stringify(settings.data))
  assert.deepEqual(settings.data.settings, { webhookUrl: 'http://127.0.0.1:9000/hook', detailedLogs: true })
  const afterSettings = await request('GET', '/state')
  assert.equal(afterSettings.data.bots[0].joinCommand, undefined)
  assert.deepEqual(afterSettings.data.automations, [])

  const created = await request('POST', '/automations', {
    name: 'Manual greeting',
    trigger: { type: 'run', config: {} },
    nodes: [{ id: 'log', kind: 'action', action: 'log', config: { text: 'hello {name}' } }]
  })
  assert.equal(created.status, 201, JSON.stringify(created.data))
  const automationId = created.data.automation.id
  const attached = await request('PUT', `/bots/bot1/automations/${automationId}`, { enabled: true })
  assert.equal(attached.status, 200, JSON.stringify(attached.data))
  const variables = await request('PUT', '/bots/bot1/variables', { variables: { name: 'Steve', count: 2, enabled: true } })
  assert.equal(variables.status, 200, JSON.stringify(variables.data))
  const invalidVariables = await request('PUT', '/bots/bot1/variables', { variables: { count: null } })
  assert.equal(invalidVariables.status, 400)

  const manual = await request('POST', `/bots/bot1/automations/${automationId}/run`, {})
  assert.equal(manual.status, 202, JSON.stringify(manual.data))
  const runId = manual.data.run.id
  await waitFor(async () => {
    const runs = await request('GET', '/bots/bot1/automation-runs')
    const run = runs.data.runs.find((item) => item.id === runId)
    return run && run.status === 'succeeded'
  }, 'manual run did not complete')

  const refusedDelete = await request('DELETE', `/automations/${automationId}`)
  assert.equal(refusedDelete.status, 409)
  const dry = await request('POST', '/bots/bot1/automation-dry-run', {
    automation: {
      name: 'Dry command',
      trigger: { type: 'run', config: {} },
      nodes: [{ id: 'command', kind: 'action', action: 'command', config: { command: '/home {name}', allowedPrefixes: ['/home '], waitForReply: true, replyTimeoutMs: 50 } }]
    },
    triggerData: { channel: 'panel' }
  })
  assert.equal(dry.status, 200, JSON.stringify(dry.data))
  assert.equal(dry.data.run.status, 'succeeded', dry.data.run.error)
  assert.ok(dry.data.run.steps.some((step) => step.message.includes('/home Steve')))
  assert.ok(dry.data.run.steps.some((step) => step.message.includes('simulated timeout')))

  const missing = await request('POST', '/bots/bot1/automation-dry-run', {
    automation: {
      name: 'Missing variable',
      trigger: { type: 'run', config: {} },
      nodes: [{ id: 'log', kind: 'action', action: 'log', config: { text: '{missing}' } }]
    },
    triggerData: {}
  })
  assert.equal(missing.data.run.status, 'failed')
  assert.match(missing.data.run.error, /missing saved variable/)

  assert.equal((await request('DELETE', `/bots/bot1/automations/${automationId}`)).status, 200)
  assert.equal((await request('DELETE', `/automations/${automationId}`)).status, 200)

  const customDefinition = {
    name: 'Message result', description: '', acceptedTriggers: ['run'], params: [], returns: [{ name: 'result', type: 'string' }],
    graph: {
      nodes: [{ id: 'input', kind: 'input', x: 0, y: 0, config: {} }, { id: 'output', kind: 'output', x: 300, y: 0, config: {} }],
      edges: [{ id: 'message', from: 'input', fromPort: 'data:message', to: 'output', toPort: 'data:result' }]
    }
  }
  const custom = await request('POST', '/custom-nodes', customDefinition)
  assert.equal(custom.status, 201, JSON.stringify(custom.data))
  const customTest = await request('POST', '/custom-nodes/test', { botId: 'bot1', customNode: custom.data.customNode, triggerData: { message: '/afk' }, params: {} })
  assert.equal(customTest.status, 200, JSON.stringify(customTest.data))
  assert.deepEqual(customTest.data.values, { result: '/afk' })
  const renamed = await request('PATCH', `/custom-nodes/${custom.data.customNode.id}`, { ...customDefinition, name: 'Renamed custom node' })
  assert.equal(renamed.status, 200, JSON.stringify(renamed.data))
  assert.equal(renamed.data.customNode.name, 'Renamed custom node')
  const badTrigger = await request('POST', '/custom-nodes', { ...customDefinition, acceptedTriggers: ['not_a_trigger'] })
  assert.equal(badTrigger.status, 400)
  assert.equal((await request('DELETE', `/custom-nodes/${custom.data.customNode.id}`)).status, 200)

  const catalog = await request('GET', '/automation-catalog')
  assert.equal(catalog.status, 200)
  assert.ok(catalog.data.actions.some((item) => item.type === 'fish'))

  const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'))
  assert.equal(persisted.version, 3)
  assert.deepEqual(persisted.settings, { staggerMs: 2000 })
  assert.deepEqual(persisted.bots[0].settings, { webhookUrl: 'http://127.0.0.1:9000/hook', detailedLogs: true })
  assert.equal('joinCommand' in persisted.bots[0], false)
  assert.deepEqual(persisted.automations, [])
  assert.deepEqual(persisted.customNodes, [])
  assert.deepEqual(persisted.bots[0].variables, { name: 'Steve', count: 2, enabled: true })
  assert.equal(fs.statSync(path.join(dataDir, 'state.json')).mode & 0o777, 0o600)
  assert.equal(fs.statSync(socket).mode & 0o777, 0o600)
  console.log('agent API startup settings, CRUD, runs, variables, dry-run, and permission tests passed')
}

main().then(async () => {
  child.kill('SIGTERM')
  await once(child, 'exit')
  fs.rmSync(dataDir, { recursive: true, force: true })
}).catch(async (err) => {
  console.error(err)
  console.error(output)
  if (child.exitCode === null) {
    child.kill('SIGTERM')
    await once(child, 'exit').catch(() => {})
  }
  fs.rmSync(dataDir, { recursive: true, force: true })
  process.exit(1)
})
