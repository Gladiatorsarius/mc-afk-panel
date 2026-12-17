'use strict'

const assert = require('node:assert')
const { CATALOG, SERVER_RULE_WARNING, validateAutomation, validateVariables, validateCondition, migrateState } = require('../agent/automation-catalog')

const constant = (value) => ({ source: 'constant', value })
const condition = () => ({
  join: 'and',
  rows: [{ left: { source: 'bot', path: 'health' }, operator: 'lte', right: constant(20) }]
})
const logNode = (id = 'log') => ({ id, kind: 'action', action: 'log', config: { text: 'hello {run.message}' } })

function valid() {
  return {
    name: 'Test automation',
    trigger: { type: 'run', config: {} },
    nodes: [
      logNode(),
      {
        id: 'if', kind: 'if', condition: condition(),
        thenNodes: [{ id: 'inside', kind: 'action', action: 'set_variable', config: { scope: 'run', name: 'result', valueType: 'boolean', value: 'true' } }],
        elseNodes: []
      },
      { id: 'repeat', kind: 'repeat', config: { count: 2, delayMs: 0 }, body: [] },
      { id: 'while', kind: 'while', config: { condition: condition(), maxIterations: 2, maxDurationMs: 1000, delayMs: 10 }, body: [] },
      { id: 'toggle', kind: 'toggle', config: { maxIterations: 2, maxDurationMs: 1000, delayMs: 10 }, body: [] }
    ]
  }
}

const normalized = validateAutomation(valid())
assert.equal(normalized.nodes.length, 5)
assert.equal(normalized.trigger.type, 'run')
for (const kind of ['repeat', 'while', 'toggle']) {
  assert.equal(normalized.nodes.find((node) => node.kind === kind).config.delayMs, 250, `${kind} clamps previously saved sub-minimum delays`)
}
assert.throws(() => validateAutomation({ ...valid(), nodes: [{ id: 'repeat', kind: 'repeat', config: {}, body: [] }] }), /count is mandatory/)
assert.throws(() => validateAutomation({ ...valid(), nodes: [{ id: 'while', kind: 'while', config: { condition: condition(), maxIterations: 2, maxDurationMs: 1000 }, body: [] }] }), /delayMs is mandatory/)
assert.throws(() => validateAutomation({ ...valid(), nodes: [logNode('same'), logNode('same')] }), /unique/)
assert.throws(() => validateAutomation({ ...valid(), nodes: [{ id: 'bad', kind: 'action', action: 'unknown', config: {} }] }), /unknown action/)
assert.throws(() => validateAutomation({ ...valid(), trigger: { type: 'chat_message', config: { capturePrefix: '!', captureVariable: '__proto__' } } }), /invalid capture variable/)

const command = validateAutomation({
  name: 'Reply', trigger: { type: 'chat_message', config: {} },
  nodes: [{ id: 'command', kind: 'action', action: 'command', config: { command: '/home {run.where}', waitForReply: true } }]
})
assert.equal(command.nodes[0].config.replyTimeoutMs, 5000)
assert.equal(command.nodes[0].config.replyResultVariable, 'replyResult')
assert.throws(() => validateAutomation({
  name: 'Bad reply', trigger: { type: 'run', config: {} },
  nodes: [{ id: 'command', kind: 'action', action: 'command', config: { command: '/home', waitForReply: true, replyTextVariable: 'constructor' } }]
}), /invalid replyTextVariable/)

const builtCondition = validateCondition({
  join: 'or',
  rows: [
    { left: { source: 'saved', name: 'count' }, operator: 'gte', right: constant(2) },
    { left: { source: 'bot', path: 'inventory.freeCapacity', item: 'stone' }, operator: 'gt', right: constant(0) },
    { left: { source: 'trigger', path: 'sender' }, operator: 'eq', right: constant('Steve') },
    { left: { source: 'run', name: 'enabled' }, operator: 'isTrue' }
  ]
})
assert.equal(builtCondition.rows.length, 4)
assert.throws(() => validateCondition({ join: 'and', rows: [] }), /1–20/)
assert.throws(() => validateCondition({ join: 'and', rows: [{ left: { source: 'bot', path: 'inventory.count' }, operator: 'eq', right: constant(0) }] }), /item is required/)

assert.deepEqual(validateVariables({ text: 'hello', number: 1.5, bool: false }), { text: 'hello', number: 1.5, bool: false })
assert.throws(() => validateVariables({ bad: NaN }), /finite/)
assert.throws(() => validateVariables(JSON.parse('{"__proto__":"x"}')), /invalid variable name/)
assert.throws(() => validateVariables({ constructor: 'x' }), /invalid variable name/)

assert.ok(CATALOG.triggers.some((item) => item.type === 'sound' && item.coverage === 'Core'))
assert.ok(CATALOG.actions.some((item) => item.type === 'dig' && item.warning === SERVER_RULE_WARNING))
assert.ok(CATALOG.actions.some((item) => item.type === 'set_variable' && item.coverage === 'Panel' && item.warning === null))
assert.ok(CATALOG.actions.some((item) => item.type === 'pathfinder_go_to' && item.coverage === 'Plugin — mineflayer-pathfinder'))
assert.ok(CATALOG.actions.some((item) => item.type === 'collect_block' && item.coverage === 'Plugin — mineflayer-collectblock'))
for (const action of ['dig', 'place', 'attack', 'consume', 'fish']) assert.ok(CATALOG.actions.some((item) => item.type === action), `${action} missing`)
const click = CATALOG.actions.find((item) => item.type === 'window_click')
assert.deepEqual(click.fields.find((field) => field.key === 'button').options.map((option) => option.value), ['left', 'right'])
assert.equal(click.fields.some((field) => field.key === 'mode'), false)

const friendlyTransfer = CATALOG.actions.find((item) => item.type === 'transfer_step')
assert.deepEqual(friendlyTransfer.fields.find((field) => field.key === 'direction').options.map((option) => option.value), ['deposit', 'withdraw'])
assert.deepEqual(friendlyTransfer.fields.find((field) => field.key === 'itemFilter').options.map((option) => option.value), ['all', 'single'])
assert.deepEqual(friendlyTransfer.fields.find((field) => field.key === 'amountMode').options.map((option) => option.value), ['all', 'quantity'])
assert.deepEqual(friendlyTransfer.fields.find((field) => field.key === 'item').visibleIf, { key: 'itemFilter', equals: 'single' })
assert.equal(friendlyTransfer.fields.find((field) => field.key === 'count').max, 100000)
const transfer = validateAutomation({
  ...valid(),
  nodes: [{ id: 'transfer', kind: 'action', action: 'transfer_step', config: { direction: 'withdraw', itemFilter: 'single', item: 'stone', amountMode: 'quantity', count: 5 } }]
})
assert.equal(transfer.nodes[0].config.count, 5)
assert.equal(transfer.nodes[0].config.direction, 'withdraw')
assert.throws(() => validateAutomation({
  ...valid(),
  nodes: [{ id: 'transfer', kind: 'action', action: 'transfer_step', config: { itemFilter: 'single' } }]
}), /transfer item is required/)
assert.throws(() => validateAutomation({
  ...valid(),
  nodes: [{ id: 'transfer', kind: 'action', action: 'transfer_step', config: { direction: 'sideways' } }]
}), /invalid value/)
const namedClick = validateAutomation({
  ...valid(),
  nodes: [{ id: 'click', kind: 'action', action: 'window_click_item', config: { item: 'Sell Now' } }]
})
assert.equal(namedClick.nodes[0].config.item, 'Sell Now')
assert.throws(() => validateAutomation({
  ...valid(),
  nodes: [{ id: 'click', kind: 'action', action: 'window_click_item', config: { item: ' ' } }]
}), /Item or custom label is required/)

const state = {
  version: 1,
  settings: { extraCommands: ['/extra-one', '/extra-two'] },
  bots: [
    { id: 'a', name: 'Alpha', joinCommand: '/login alpha' },
    { id: 'b', name: 'Beta', joinCommand: '' }
  ]
}
migrateState(state)
assert.equal(state.version, 3)
assert.deepEqual(state.automations, [], 'legacy join commands must not migrate into automations')
assert.deepEqual(state.settings, { extraCommands: ['/extra-one', '/extra-two'] })
assert.deepEqual(state.bots[0].variables, {})
assert.deepEqual(state.bots[1].variables, {})
assert.deepEqual(state.bots[0].automationAttachments, [])
assert.deepEqual(state.bots[1].automationAttachments, [])
assert.equal('joinCommand' in state.bots[0], false)
const serialized = JSON.stringify(state)
migrateState(state)
assert.equal(JSON.stringify(state), serialized, 'state normalization is not idempotent')

const future = { version: 4, automations: [{ keep: true }], bots: [{ id: 'future', variables: { keep: true } }] }
const futureSnapshot = JSON.stringify(future)
migrateState(future)
assert.equal(JSON.stringify(future), futureSnapshot, 'newer state format was rewritten')

console.log('automation catalog, validation, and state tests passed')
