'use strict'

const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const { AutomationManager } = require('../agent/automations')
const { AutomationEngine } = require('../agent/automation-engine')
const { validateCondition } = require('../agent/automation-catalog')
const { validateCustomNode, evaluateCustomGraph, assertCustomGraphsAcyclic } = require('../agent/custom-nodes')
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

const condition = (path, operator, value) => ({
  join: 'and', connectors: [], next: 'and',
  rows: [{ left: { source: 'bot', path }, operator, right: { source: 'constant', value } }]
})

function flowDefinition() {
  return {
    id: 'flow-node',
    name: 'Flow custom',
    description: 'Executes actions and bounded control flow',
    acceptedTriggers: ['run', 'chat_message'],
    params: [],
    returns: [],
    graph: {
      nodes: [
        { id: 'input', kind: 'input', x: 0, y: 0, config: {} },
        { id: 'output', kind: 'output', x: 1000, y: 0, config: {} },
        { id: 'chat', kind: 'action', action: 'chat', x: 200, y: 0, config: { text: 'hello flow' } },
        { id: 'click', kind: 'action', action: 'left_click', x: 360, y: 0, config: {} },
        { id: 'branch', kind: 'if', x: 520, y: 0, condition: condition('health', 'gt', 10), config: {} },
        { id: 'thenLog', kind: 'action', action: 'log', x: 700, y: -80, config: { text: 'then {trigger.sender}' } },
        { id: 'elseLog', kind: 'action', action: 'log', x: 700, y: 80, config: { text: 'else' } },
        { id: 'repeat', kind: 'repeat', x: 700, y: 220, config: { count: 2, delayMs: 250 } },
        { id: 'loopLog', kind: 'action', action: 'log', x: 900, y: 220, config: { text: 'loop' } },
        { id: 'while', kind: 'while', x: 900, y: 360, config: { maxIterations: 2, maxDurationMs: 60000, delayMs: 250, condition: condition('health', 'lt', 0) } },
        { id: 'toggle', kind: 'toggle', x: 1100, y: 360, config: { maxIterations: 1, maxDurationMs: 60000, delayMs: 250 } }
      ],
      edges: [
        { id: 'f1', from: 'input', fromPort: 'flow:out', to: 'chat', toPort: 'flow:in' },
        { id: 'f2', from: 'chat', fromPort: 'flow:out', to: 'click', toPort: 'flow:in' },
        { id: 'f3', from: 'click', fromPort: 'flow:out', to: 'branch', toPort: 'flow:in' },
        { id: 'f4', from: 'branch', fromPort: 'flow:true', to: 'thenLog', toPort: 'flow:in' },
        { id: 'f5', from: 'branch', fromPort: 'flow:false', to: 'elseLog', toPort: 'flow:in' },
        { id: 'f6', from: 'branch', fromPort: 'flow:out', to: 'repeat', toPort: 'flow:in' },
        { id: 'f7', from: 'repeat', fromPort: 'flow:each', to: 'loopLog', toPort: 'flow:in' },
        { id: 'f8', from: 'repeat', fromPort: 'flow:out', to: 'while', toPort: 'flow:in' },
        { id: 'f9', from: 'while', fromPort: 'flow:out', to: 'toggle', toPort: 'flow:in' },
        { id: 'f10', from: 'toggle', fromPort: 'flow:out', to: 'output', toPort: 'flow:in' }
      ]
    }
  }
}

function dataCustom(id, acceptedTriggers, sourceId = 'input') {
  return {
    id,
    name: `Custom ${id}`,
    description: '',
    acceptedTriggers,
    params: [{ name: 'note', type: 'string', required: false, default: 'x' }],
    returns: [{ name: 'out', type: 'string' }],
    graph: {
      nodes: [
        { id: 'input', kind: 'input', x: 0, y: 0, config: {} },
        { id: 'output', kind: 'output', x: 300, y: 0, config: {} }
      ],
      edges: [{ id: 'e', from: sourceId, fromPort: 'data:note', to: 'output', toPort: 'data:out', dataType: 'string' }]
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
    const test = await manager.testCustomNode(state.bots[0], definition(), { message: '/afk' }, {})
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

  const flow = flowDefinition()
  const validatedFlow = validateCustomNode(flow, { validTriggers: new Set(['run', 'chat_message']), customNodes: [] })
  assert.equal(validatedFlow.graph.nodes.length, flow.graph.nodes.length)
  const badPort = flowDefinition()
  badPort.graph.edges[0].fromPort = 'flow:true'
  assert.throws(() => validateCustomNode(badPort), /unknown flow port/)
  const twoOutputs = flowDefinition()
  twoOutputs.graph.nodes.push({ id: 'extra', kind: 'action', action: 'log', x: 200, y: 200, config: { text: 'x' } })
  twoOutputs.graph.edges.push({ id: 'dup', from: 'input', fromPort: 'flow:out', to: 'extra', toPort: 'flow:in' })
  assert.throws(() => validateCustomNode(twoOutputs), /flow outputs accept only one connection/)
  const flowCycle = flowDefinition()
  flowCycle.graph.edges = flowCycle.graph.edges.filter((edge) => !['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10'].includes(edge.id))
  flowCycle.graph.nodes.push(
    { id: 'a', kind: 'action', action: 'log', x: 200, y: 500, config: { text: 'a' } },
    { id: 'b', kind: 'action', action: 'log', x: 400, y: 500, config: { text: 'b' } }
  )
  flowCycle.graph.edges.push(
    { id: 'ca', from: 'a', fromPort: 'flow:out', to: 'b', toPort: 'flow:in' },
    { id: 'cb', from: 'b', fromPort: 'flow:out', to: 'a', toPort: 'flow:in' }
  )
  assert.throws(() => validateCustomNode(flowCycle), /must not contain cycles/)
  const mixedEdge = flowDefinition()
  mixedEdge.graph.edges[0] = { id: 'f1', from: 'input', fromPort: 'data:message', to: 'chat', toPort: 'flow:in' }
  assert.throws(() => validateCustomNode(mixedEdge), /unknown flow port/)
  assert.throws(() => validateCustomNode({ ...flow, graph: { nodes: flow.graph.nodes, edges: flow.graph.edges.filter((edge) => edge.id !== 'f6').concat({ id: 'bad-branch', from: 'branch', fromPort: 'flow:true', to: 'thenLog', toPort: 'flow:in' }) } }), /already|only one/)

  const { state: flowState, client: flowClient, manager: flowManager } = fixture()
  try {
    const test = await flowManager.testCustomNode(flowState.bots[0], flow, { sender: 'Steve', health: 15, food: 20 }, {})
    assert.deepEqual(test.values, {})
    assert.equal(flowClient.chats.length, 0, 'dry run must not send chat from a custom action')
    assert.ok(test.logs.some((line) => line.includes('Would send chat: hello flow')), 'chat action is simulated')
    assert.ok(test.logs.some((line) => line.includes('Would swing right arm')), 'world player action is simulated')
    assert.ok(test.logs.some((line) => line === 'If condition: true'))
    assert.ok(test.logs.some((line) => line.includes('Would log: then Steve')), 'if branch runs and resolves trigger data')
    assert.ok(test.logs.some((line) => line === 'Repeat 1/2') && test.logs.some((line) => line === 'Repeat 2/2'), 'repeat runs count times')
    assert.equal(test.logs.filter((line) => line.includes('Would log: loop')).length, 2, 'loop body runs per iteration')
    assert.ok(test.logs.some((line) => line === 'While condition is false'), 'while condition is evaluated')
    assert.ok(test.logs.some((line) => line === 'Toggle iteration 1'), 'toggle body runs once')

    const cancelRun = flowDefinition()
    cancelRun.graph.nodes = [
      { id: 'input', kind: 'input', x: 0, y: 0, config: {} },
      { id: 'cancel', kind: 'action', action: 'cancel_run', x: 200, y: 0, config: {} },
      { id: 'output', kind: 'output', x: 400, y: 0, config: {} }
    ]
    cancelRun.graph.edges = [
      { id: 'c1', from: 'input', fromPort: 'flow:out', to: 'cancel', toPort: 'flow:in' },
      { id: 'c2', from: 'cancel', fromPort: 'flow:out', to: 'output', toPort: 'flow:in' }
    ]
    const cancelled = await flowManager.testCustomNode(flowState.bots[0], cancelRun, {}, {})
    assert.deepEqual(cancelled.values, {})
    assert.ok(cancelled.logs.includes('Would cancel this run'))

    const innerDef = dataCustom('inner', ['run'])
    const inner = flowManager.createCustomNode(innerDef)
    const outer = {
      id: 'outer',
      name: 'Outer custom',
      description: '',
      acceptedTriggers: [],
      params: [],
      returns: [],
      graph: {
        nodes: [
          { id: 'input', kind: 'input', x: 0, y: 0, config: {} },
          { id: 'nested', kind: 'custom', customId: inner.id, x: 300, y: 0, config: { params: { note: 'nested note' }, variablePrefix: 'inner' } },
          { id: 'output', kind: 'output', x: 600, y: 0, config: {} }
        ],
        edges: [
          { id: 'o1', from: 'input', fromPort: 'flow:out', to: 'nested', toPort: 'flow:in' },
          { id: 'o2', from: 'nested', fromPort: 'flow:out', to: 'output', toPort: 'flow:in' }
        ]
      }
    }
    flowManager.createCustomNode(outer)
    const innerRun = await flowManager.testCustomNode(flowState.bots[0], outer, { type: 'run' }, {})
    assert.ok(innerRun.logs.some((line) => line.includes('Would run custom node: Custom inner')))
    assert.ok(innerRun.logs.some((line) => line.includes('inner_out = "nested note"')))
    await assert.rejects(() => flowManager.testCustomNode(flowState.bots[0], outer, { type: 'chat_message' }, {}), /does not accept trigger/)
    assert.throws(() => flowManager.deleteCustomNode(inner), /used by another custom node|used by one or more automations/)

    const a = flowManager.createCustomNode(dataCustom('cycle-a', []))
    const b = flowManager.createCustomNode(dataCustom('cycle-b', []))
    // Point cycle-a at cycle-b, then point cycle-b back at cycle-a.
    const withRef = (base, refId) => ({
      ...base,
      graph: {
        nodes: [
          { id: 'input', kind: 'input', x: 0, y: 0, config: {} },
          { id: 'output', kind: 'output', x: 600, y: 0, config: {} },
          { id: 'nested', kind: 'custom', customId: refId, x: 300, y: 0, config: { variablePrefix: 'nested' } }
        ],
        edges: [
          { id: 'o1', from: 'input', fromPort: 'flow:out', to: 'nested', toPort: 'flow:in' },
          { id: 'o2', from: 'nested', fromPort: 'flow:out', to: 'output', toPort: 'flow:in' }
        ]
      }
    })
    flowManager.updateCustomNode(a, withRef(dataCustom('cycle-a', []), b.id))
    assert.throws(() => flowManager.updateCustomNode(b, withRef(dataCustom('cycle-b', []), a.id)), /must not reference each other in a cycle/)
    const nestedChain = (length) => Array.from({ length }, (_, index) => ({
      id: `d${index}`,
      graph: { nodes: [{ id: 'n', kind: 'custom', customId: index < length - 1 ? `d${index + 1}` : 'end' }] }
    }))
    assert.doesNotThrow(() => assertCustomGraphsAcyclic(nestedChain(8)))
    assert.throws(() => assertCustomGraphsAcyclic(nestedChain(9)), /nesting exceeds 8 levels/)
  } finally {
    flowManager.shutdown()
  }

  console.log('custom graph, typed returns, condition connectors/math, window operands, and automation execution tests passed')
}

main().catch((err) => { console.error(err); process.exit(1) })
