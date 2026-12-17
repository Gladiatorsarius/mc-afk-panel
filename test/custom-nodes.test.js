'use strict'

const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const { AutomationManager } = require('../agent/automations')
const { AutomationEngine } = require('../agent/automation-engine')
const { validateCondition } = require('../agent/automation-catalog')
const { validateCustomNode, evaluateCustomGraph } = require('../agent/custom-nodes')
const { botOperand } = require('../agent/mineflayer-automation')

const constant = (value) => ({ source: 'constant', value })

function definition() {
  return {
    id: 'notify',
    name: 'Notify admin',
    description: 'Compute a delivery summary and health result',
    acceptedTriggers: ['run', 'chat_message'],
    params: [{ name: 'note', type: 'string', required: true, default: '/afk' }],
    returns: [{ name: 'sent', type: 'boolean' }, { name: 'summary', type: 'string' }],
    graph: {
      nodes: [
        { id: 'input', kind: 'input', x: 0, y: 0, config: {} },
        { id: 'output', kind: 'output', x: 800, y: 0, config: {} },
        { id: 'threshold', kind: 'constant', x: 250, y: 0, config: { valueType: 'number', value: 10 } },
        { id: 'compare', kind: 'compare', x: 500, y: 0, config: { operator: 'gt' } }
      ],
      edges: [
        { id: 'message', from: 'input', fromPort: 'data:note', to: 'output', toPort: 'data:summary' },
        { id: 'health', from: 'input', fromPort: 'data:health', to: 'compare', toPort: 'data:A' },
        { id: 'threshold-edge', from: 'threshold', fromPort: 'data:value', to: 'compare', toPort: 'data:B' },
        { id: 'result', from: 'compare', fromPort: 'data:result', to: 'output', toPort: 'data:sent' }
      ]
    }
  }
}

class FakeClient extends EventEmitter {
  constructor() {
    super()
    this.username = 'FakeBot'
    this.health = 15
    this.food = 20
    this.currentWindow = null
    this.inventory = { inventoryStart: 0, inventoryEnd: 1, slots: [], items: () => [], emptySlotCount: () => 1 }
    this.chats = []
  }
  chat(text) { this.chats.push(text) }
}

function fixture() {
  const state = { settings: {}, automations: [], customNodes: [], bots: [{ id: 'bot', name: 'Bot', variables: {}, automationAttachments: [] }] }
  const client = new FakeClient()
  let id = 0
  const manager = new AutomationManager({
    state,
    save() {}, saveNow() {}, changed() {}, log() {}, emit() {}, logBot() {},
    newId: () => `id${++id}`,
    joinDelay: () => 0,
    command: (bot, text) => { client.chat(text); return [bot.id] },
    reconnect() {}, stop() {}
  })
  manager.attach(state.bots[0], client)
  return { state, client, manager }
}

async function finished(manager, id) {
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    const run = manager.listRuns({ id: 'bot' }).find((item) => item.id === id)
    if (run && run.status !== 'running') return run
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`run ${id} did not finish`)
}

async function main() {
  const custom = validateCustomNode(definition())
  const event = { message: '/afk', health: 15 }
  const options = { trigger: event, params: { note: '/afk' }, botOperand: (path) => event[path] }
  const evaluated = evaluateCustomGraph(custom, options)
  assert.deepEqual(evaluated.values, { sent: true, summary: '/afk' })
  assert.ok(evaluated.logs.some((line) => line.includes('sent (boolean) = true')))
  custom.graph.nodes.find((node) => node.id === 'threshold').config.value = 20
  assert.equal(evaluateCustomGraph(custom, options).values.sent, false, 'return must change when graph constant changes')
  assert.throws(() => validateCustomNode({ ...definition(), graph: { nodes: definition().graph.nodes, edges: [{ id: 'bad', from: 'input', fromPort: 'data:health', to: 'output', toPort: 'data:summary' }] } }), /cannot connect number to string/)
  const cycle = definition()
  cycle.graph.edges.push({ id: 'cycle', from: 'compare', fromPort: 'data:result', to: 'output', toPort: 'data:summary' })
  assert.throws(() => validateCustomNode(cycle), /cannot connect boolean to string|inputs accept only one/)

  const mixed = validateCondition({
    join: 'and',
    connectors: ['or', 'and'],
    rows: [
      { left: constant(true), operator: 'isTrue' },
      { left: constant(false), operator: 'isTrue' },
      { left: constant(false), operator: 'isTrue' }
    ]
  })
  const math = validateCondition({
    join: 'and',
    connectors: ['or'],
    rows: [
      { left: { source: 'bot', path: 'health', math: { operator: 'subtract', value: 10 } }, operator: 'gt', right: constant(5) },
      { left: { source: 'bot', path: 'inventoryOpen' }, operator: 'isFalse' }
    ]
  })
  const engine = new AutomationEngine()
  const run = { trigger: {}, saved: {}, locals: {} }
  const effects = { botOperand: (_run, path) => ({ health: 15, inventoryOpen: false })[path] }
  assert.equal(engine.evaluateCondition(run, mixed, effects), false, 'connectors fold left to right: (true OR false) AND false')
  assert.equal(engine.evaluateCondition(run, math, effects), true, 'math applies before comparison, then OR is evaluated')
  const client = new FakeClient()
  assert.equal(botOperand(client, 'inventoryOpen'), false)
  assert.equal(botOperand(client, 'containerOpen'), false)
  client.currentWindow = { type: 'minecraft:chest' }
  assert.equal(botOperand(client, 'containerOpen'), true)
  assert.equal(botOperand(client, 'inventoryOpen'), false)
  client.currentWindow = client.inventory
  assert.equal(botOperand(client, 'inventoryOpen'), true)
  assert.equal(botOperand(client, 'containerOpen'), false)

  const { state, manager } = fixture()
  try {
    assert.throws(() => manager.createCustomNode({ ...definition(), acceptedTriggers: ['unknown'] }), /unknown trigger type/)
    const created = manager.createCustomNode(definition())
    assert.equal(created.id, 'id1')
    const test = manager.testCustomNode(state.bots[0], definition(), { message: '/afk' }, {})
    assert.deepEqual(test.values, { sent: true, summary: '/afk' })
    const automation = manager.createAutomation({
      name: 'Use custom', trigger: { type: 'run', config: {} },
      nodes: [
        { id: 'custom', kind: 'custom', customId: created.id, config: { variablePrefix: 'custom', params: { note: '/afk' } } },
        { id: 'log', kind: 'action', action: 'log', config: { text: 'sent {run.custom_sent}; {run.custom_summary}' } }
      ]
    })
    manager.attachAutomation(state.bots[0], automation, true)
    const started = manager.manualRun(state.bots[0], automation)
    const result = await finished(manager, started.id)
    assert.equal(result.status, 'succeeded', result.error)
    assert.ok(result.steps.some((step) => step.message === 'Log: sent true; /afk'), 'custom return values become run-local variables')
    assert.throws(() => manager.createAutomation({ name: 'Wrong trigger', trigger: { type: 'bot_died', config: {} }, nodes: [{ id: 'custom', kind: 'custom', customId: created.id, config: {} }] }), /does not accept trigger/)
    assert.throws(() => manager.deleteCustomNode(created), /used by one or more automations/)

    const changed = definition()
    changed.graph.nodes.find((node) => node.id === 'threshold').config.value = 20
    manager.updateCustomNode(created, changed)
    const second = await finished(manager, manager.manualRun(state.bots[0], automation).id)
    assert.ok(second.steps.some((step) => step.message === 'Log: sent false; /afk'))
  } finally {
    manager.shutdown()
  }

  console.log('custom graph, typed returns, condition connectors/math, window operands, and automation execution tests passed')
}

main().catch((err) => { console.error(err); process.exit(1) })
