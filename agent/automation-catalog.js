'use strict'

const { validateCustomNode, validateCustomReference, assertCustomGraphsAcyclic } = require('./custom-nodes')

const SERVER_RULE_WARNING = 'Server-rule warning: API support does not mean the server permits this behavior. Check server rules and anti-cheat restrictions.'
const LIMITS = Object.freeze({ maxNodes: 200, maxDepth: 8, maxSteps: 500, maxActiveRuns: 32, maxRunHistory: 50 })
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key)
const SAFE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/
const BLOCKED_NAMES = new Set(['__proto__', 'prototype', 'constructor'])

const f = (key, label, type, options = {}) => ({ key, label, type, ...options })
const text = (key, label, options = {}) => f(key, label, 'text', { default: '', maxLength: 256, ...options })
const number = (key, label, defaultValue, min, max, options = {}) => f(key, label, 'number', { default: defaultValue, min, max, ...options })
const list = (key, label, options = {}) => f(key, label, 'list', { default: [], maxLength: 256, ...options })
const select = (key, label, values, defaultValue, options = {}) => f(key, label, 'select', {
  default: defaultValue,
  options: values.map((value) => ({
    value,
    label: value.replace(/([A-Z])/g, ' $1').replace(/^./, (letter) => letter.toUpperCase())
  })),
  ...options
})
const check = (key, label, defaultValue = false, options = {}) => f(key, label, 'checkbox', { default: defaultValue, ...options })
const matcherFields = (prefix = '') => [
  select(`${prefix}matchOperator`, `${prefix ? 'Reply ' : ''}Text match`, ['contains', 'equals', 'startsWith', 'endsWith'], 'contains'),
  text(`${prefix}matchText`, `${prefix ? 'Reply ' : ''}Match text`, { maxLength: 512 })
]
const timeout = (defaultValue = 30000) => number('timeoutMs', 'Action timeout (ms)', defaultValue, 50, 120000, { required: true })
const coordinates = () => [number('x', 'X', 0, -30000000, 30000000), number('y', 'Y', 64, -2048, 2048), number('z', 'Z', 0, -30000000, 30000000)]
const securityFields = [
  list('allowedCommands', 'Allowed exact resolved commands'),
  list('allowedPrefixes', 'Allowed resolved command prefixes'),
  list('approvedSenders', 'Approved original DM senders')
]
const entry = (type, label, coverage, fields = [], warning = null) => ({ type, label, coverage, warning, fields, defaults: defaultsFor(fields) })
const playerAction = (type, label, group, fields = []) => ({ ...entry(type, label, 'Core', fields, SERVER_RULE_WARNING), group })
const PLAYER_ACTION_TYPES = ['left_click', 'right_click', 'toggle_sneak', 'toggle_sprint', 'jump', 'forward', 'backward', 'hold_sneak', 'ctrl', 'open_inventory', 'hotbar_slot', 'swap_offhand']
const LOGIC_ACTION_TYPES = ['set_variable', 'increment_variable', 'clear_variable', 'cancel_run']
const controlDuration = () => number('durationMs', 'Duration (ms)', 250, 250, 60000, { required: true })

function defaultsFor(fields) {
  return Object.fromEntries(fields.filter((field) => hasOwn(field, 'default')).map((field) => [field.key,
    Array.isArray(field.default) ? [...field.default] : field.default]))
}

const triggers = [
  entry('run', 'Run button', 'Panel'),
  entry('bot_joined', 'Bot joined server', 'Core'),
  entry('bot_died', 'Bot died', 'Core'),
  entry('post_death_spawn', 'Post-death respawn', 'Core'),
  entry('bot_kicked', 'Bot kicked', 'Core'),
  entry('bot_disconnected', 'Bot disconnected', 'Core'),
  entry('dimension_changed', 'Dimension-change respawn', 'Core'),
  entry('chat_message', 'Chat Message (public, DM, or both)', 'Core', [
    select('channel', 'Channel', ['both', 'public', 'whisper'], 'both'),
    list('senders', 'Senders (empty = everyone)'),
    ...matcherFields(),
    text('capturePrefix', 'Optional capture prefix', { maxLength: 128 }),
    text('captureVariable', 'Captured run-local variable', { maxLength: 64 })
  ]),
  entry('system_message', 'System message', 'Core', matcherFields()),
  entry('action_bar', 'Action-bar message', 'Core', matcherFields()),
  entry('title_message', 'Title or subtitle', 'Core', matcherFields()),
  entry('player_joined', 'Player joined', 'Core', [text('player', 'Player (empty = anyone)')]),
  entry('player_left', 'Player left', 'Core', [text('player', 'Player (empty = anyone)')]),
  entry('entity_nearby', 'Entity appeared nearby', 'Core', [
    text('entity', 'Entity type/name (empty = any)'),
    number('maxDistance', 'Maximum distance', 16, 0, 256, { required: true })
  ]),
  entry('threshold', 'Health, food, or oxygen threshold', 'Core', [
    select('metric', 'Metric', ['health', 'food', 'oxygen'], 'health'),
    select('comparison', 'Trigger when', ['below', 'above'], 'below'),
    number('value', 'Threshold', 10, 0, 1000, { required: true })
  ]),
  entry('item_collected', 'Item collected', 'Core', [text('item', 'Item (empty = any)')]),
  entry('held_item_changed', 'Held item changed', 'Core', [text('item', 'Item (empty = any)')]),
  entry('block_changed', 'Block changed', 'Core', [
    check('usePosition', 'Only at configured coordinates'),
    ...coordinates(),
    text('newBlock', 'New block (empty = any)')
  ]),
  entry('container_opened', 'Container opened', 'Core', [
    text('windowType', 'Window type (empty = any)'),
    text('title', 'Title contains (empty = any)')
  ]),
  entry('area', 'Entered or left area', 'Core', [
    select('event', 'Boundary event', ['enter', 'leave'], 'enter'),
    ...coordinates(),
    number('radius', 'Radius (blocks)', 5, 0.1, 1000, { required: true })
  ]),
  entry('interval', 'Every interval', 'Panel', [number('intervalMs', 'Interval (ms)', 60000, 1000, 86400000, { required: true })]),
  entry('minecraft_time', 'Minecraft time reached', 'Core', [number('timeOfDay', 'Time of day (0–23999)', 0, 0, 23999, { required: true })]),
  entry('sound', 'Nearby sound', 'Core', [
    text('sound', 'Sound name or numeric ID', { required: true, maxLength: 256 }),
    text('category', 'Category (hardcoded sounds only)'),
    number('maxDistance', 'Maximum distance', 32, 0, 10000, { required: true }),
    number('volumeMin', 'Minimum volume (empty = any)', null, 0, 1000000),
    number('volumeMax', 'Maximum volume (empty = any)', null, 0, 1000000),
    number('pitchMin', 'Minimum pitch (empty = any)', null, 0, 1000),
    number('pitchMax', 'Maximum pitch (empty = any)', null, 0, 1000),
    number('cooldownMs', 'Cooldown (ms)', 1000, 0, 60000, { required: true })
  ])
]

const actions = [
  playerAction('left_click', 'Left click', 'Mouse'),
  playerAction('right_click', 'Right click', 'Mouse'),
  playerAction('toggle_sneak', 'Toggle sneak', 'Movement'),
  playerAction('toggle_sprint', 'Toggle sprint', 'Movement'),
  playerAction('jump', 'Jump', 'Movement', [controlDuration()]),
  playerAction('forward', 'Forward', 'Movement', [controlDuration()]),
  playerAction('backward', 'Backward', 'Movement', [controlDuration()]),
  playerAction('hold_sneak', 'Hold sneak', 'Movement', [controlDuration()]),
  playerAction('ctrl', 'Ctrl (Strg)', 'Movement', [controlDuration()]),
  playerAction('open_inventory', 'Open inventory', 'Inventory'),
  playerAction('hotbar_slot', 'Hotbar slot 1–9', 'Inventory', [select('slot', 'Slot', ['1', '2', '3', '4', '5', '6', '7', '8', '9'], '1', { required: true })]),
  playerAction('swap_offhand', 'Swap offhand', 'Inventory'),
  entry('chat', 'Chat', 'Core', [text('text', 'Message or command', { required: true, maxLength: 512 }), ...securityFields], SERVER_RULE_WARNING),
  entry('whisper', 'Whisper', 'Core', [text('target', 'Target player', { required: true }), text('text', 'Message', { required: true, maxLength: 512 })]),
  entry('command', 'Command with optional matching reply', 'Core + Panel', [
    text('command', 'Command', { required: true, maxLength: 512 }),
    ...securityFields,
    check('waitForReply', 'Wait for reply'),
    select('replyChannel', 'Reply channel', ['both', 'public', 'whisper'], 'both', { visibleIf: { key: 'waitForReply', equals: true } }),
    text('replySender', 'Expected reply sender (empty = any)', { visibleIf: { key: 'waitForReply', equals: true } }),
    ...matcherFields('reply').map((field) => ({ ...field, visibleIf: { key: 'waitForReply', equals: true } })),
    text('replyStripPrefix', 'Prefix to strip from reply', { maxLength: 128, visibleIf: { key: 'waitForReply', equals: true } }),
    number('replyTimeoutMs', 'Reply timeout (ms)', 5000, 50, 120000, { required: true, visibleIf: { key: 'waitForReply', equals: true } }),
    text('replyTextVariable', 'Reply text run-local variable', { default: 'replyText', required: true, maxLength: 64, visibleIf: { key: 'waitForReply', equals: true } }),
    text('replySenderVariable', 'Reply sender run-local variable', { default: 'replySender', required: true, maxLength: 64, visibleIf: { key: 'waitForReply', equals: true } }),
    text('replyResultVariable', 'Reply result run-local variable', { default: 'replyResult', required: true, maxLength: 64, visibleIf: { key: 'waitForReply', equals: true } })
  ], SERVER_RULE_WARNING),
  entry('look', 'Look at coordinates/entity', 'Core', [
    select('target', 'Target', ['coordinates', 'entity'], 'coordinates'),
    ...coordinates(),
    text('entity', 'Entity name (for entity target)'),
    number('maxDistance', 'Entity maximum distance', 16, 0, 256, { required: true })
  ], SERVER_RULE_WARNING),
  entry('random_look', 'Random look', 'Core', [], SERVER_RULE_WARNING),
  entry('move', 'Movement/control for bounded duration', 'Core', [
    select('control', 'Control', ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'], 'forward'),
    number('durationMs', 'Duration (ms)', 1000, 50, 60000, { required: true })
  ], SERVER_RULE_WARNING),
  entry('select_slot', 'Select hotbar slot', 'Core', [number('slot', 'Slot (0–8)', 0, 0, 8, { required: true })]),
  entry('equip', 'Equip inventory item', 'Core', [
    text('item', 'Item', { required: true }),
    select('destination', 'Destination', ['hand', 'off-hand', 'head', 'torso', 'legs', 'feet'], 'hand')
  ]),
  entry('unequip', 'Unequip', 'Core', [select('destination', 'Destination', ['hand', 'off-hand', 'head', 'torso', 'legs', 'feet'], 'hand')]),
  entry('drop_item', 'Drop item', 'Core', [text('item', 'Item', { required: true }), number('count', 'Count', 1, 1, 64, { required: true })]),
  entry('window_click', 'Stable GUI/container click', 'Core', [
    number('slot', 'Window slot', 0, -999, 999, { required: true }),
    select('button', 'Mouse button', ['left', 'right'], 'left')
  ], SERVER_RULE_WARNING),
  entry('window_click_item', 'Click named GUI item', 'Core', [
    text('item', 'Item or custom label', { required: true })
  ], SERVER_RULE_WARNING),
  entry('activate_block', 'Activate block', 'Core', coordinates(), SERVER_RULE_WARNING),
  entry('open_container', 'Open container/block', 'Core', [...coordinates(), timeout(10000)], SERVER_RULE_WARNING),
  entry('transfer_items', 'Transfer items', 'Core', [
    text('item', 'Item', { required: true }),
    number('count', 'Count', 1, 1, 64, { required: true }),
    number('sourceStart', 'Source start slot', 0, 0, 999, { required: true }),
    number('sourceEnd', 'Source end slot (exclusive)', 54, 1, 1000, { required: true }),
    number('destStart', 'Destination start slot', 54, 0, 999, { required: true }),
    number('destEnd', 'Destination end slot (exclusive)', 90, 1, 1000, { required: true })
  ], SERVER_RULE_WARNING),
  entry('transfer_step', 'Deposit or withdraw items', 'Core', [
    select('direction', 'Direction', ['deposit', 'withdraw'], 'deposit'),
    select('itemFilter', 'Item filter', ['all', 'single'], 'all'),
    text('item', 'Item type (single item filter)', { visibleIf: { key: 'itemFilter', equals: 'single' } }),
    select('amountMode', 'Amount', ['all', 'quantity'], 'all'),
    number('count', 'Quantity', 1, 1, 100000, { required: true, visibleIf: { key: 'amountMode', equals: 'quantity' } })
  ], SERVER_RULE_WARNING),
  entry('close_window', 'Close GUI/container', 'Core'),
  entry('swing_arm', 'Swing arm', 'Core', [select('hand', 'Hand', ['right', 'left'], 'right')]),
  entry('activate_item', 'Activate held item', 'Core', [check('offhand', 'Use off-hand')]),
  entry('respawn', 'Respawn', 'Core'),
  entry('sleep', 'Sleep in bed', 'Core', [...coordinates(), timeout(10000)]),
  entry('wake', 'Wake', 'Core'),
  entry('resource_pack', 'Accept/deny latest resource pack', 'Core', [select('decision', 'Decision', ['accept', 'deny'], 'accept')]),
  entry('dig', 'Dig block', 'Core', [...coordinates(), timeout()], SERVER_RULE_WARNING),
  entry('place', 'Place against block', 'Core', [
    ...coordinates(),
    number('faceX', 'Face vector X', 0, -1, 1, { required: true }),
    number('faceY', 'Face vector Y', 1, -1, 1, { required: true }),
    number('faceZ', 'Face vector Z', 0, -1, 1, { required: true }),
    timeout()
  ], SERVER_RULE_WARNING),
  entry('attack', 'Attack entity', 'Core', [text('entity', 'Entity (empty = nearest)'), number('maxDistance', 'Maximum distance', 16, 0, 256, { required: true })], SERVER_RULE_WARNING),
  entry('consume', 'Consume held item', 'Core', [timeout(10000)]),
  entry('fish', 'Fish', 'Core', [timeout(120000)]),
  entry('set_variable', 'Set variable', 'Panel', [
    select('scope', 'Scope', ['saved', 'run'], 'saved'),
    text('name', 'Variable name', { required: true, maxLength: 64 }),
    select('valueType', 'Value type', ['string', 'number', 'boolean'], 'string'),
    text('value', 'Value (templates allowed)', { maxLength: 4096 })
  ]),
  entry('increment_variable', 'Increment number', 'Panel', [
    select('scope', 'Scope', ['saved', 'run'], 'saved'),
    text('name', 'Variable name', { required: true, maxLength: 64 }),
    number('amount', 'Amount', 1, -1000000000, 1000000000, { required: true })
  ]),
  entry('clear_variable', 'Clear variable', 'Panel', [
    select('scope', 'Scope', ['saved', 'run'], 'saved'),
    text('name', 'Variable name', { required: true, maxLength: 64 })
  ]),
  entry('log', 'Log entry', 'Panel', [text('text', 'Log text', { required: true, maxLength: 2000 })]),
  entry('cancel_run', 'Cancel current run', 'Panel'),
  entry('webhook', 'Generic webhook', 'Panel', [text('url', 'HTTP(S) URL', { required: true, maxLength: 2048 }), f('text', 'Text', 'textarea', { default: '', required: true, maxLength: 4096 })]),
  entry('discord_webhook', 'Discord-formatted webhook', 'Panel', [
    text('url', 'Discord webhook URL', { required: true, maxLength: 2048 }),
    f('text', 'Message content', 'textarea', { default: '', required: true, maxLength: 2000 }),
    text('username', 'Optional username override', { maxLength: 80 })
  ]),
  entry('reconnect', 'Disconnect and reconnect', 'Core + Panel'),
  entry('stop_offline', 'Stop and stay offline', 'Core + Panel'),
  entry('pathfinder_go_to', 'Go to', 'Plugin — mineflayer-pathfinder', [...coordinates(), number('range', 'Arrival range', 1, 0, 32, { required: true }), timeout()], SERVER_RULE_WARNING),
  entry('pathfinder_follow', 'Follow entity', 'Plugin — mineflayer-pathfinder', [text('entity', 'Entity (empty = nearest)'), number('distance', 'Follow distance', 2, 0, 64, { required: true }), number('maxDistance', 'Target search distance', 32, 0, 256, { required: true })], SERVER_RULE_WARNING),
  entry('pathfinder_patrol', 'Patrol coordinate list', 'Plugin — mineflayer-pathfinder', [
    f('points', 'Points: x,y,z per line', 'textarea', { default: '', required: true, maxLength: 4096 }),
    number('range', 'Arrival range', 1, 0, 32, { required: true }),
    number('maxIterations', 'Maximum patrol passes', 10, 1, 1000, { required: true }),
    timeout(120000)
  ], SERVER_RULE_WARNING),
  entry('collect_block', 'Collect block', 'Plugin — mineflayer-collectblock', [...coordinates(), timeout()], SERVER_RULE_WARNING)
]

const botOperands = [
  { path: 'health', label: 'Health', coverage: 'Core' },
  { path: 'food', label: 'Food', coverage: 'Core' },
  { path: 'foodSaturation', label: 'Food saturation', coverage: 'Core' },
  { path: 'oxygenLevel', label: 'Oxygen', coverage: 'Core' },
  { path: 'quickBarSlot', label: 'Selected hotbar slot', coverage: 'Core' },
  { path: 'heldItem', label: 'Held item name', coverage: 'Core' },
  { path: 'inventory.count', label: 'inventory.count(item)', coverage: 'Core', item: true },
  { path: 'inventory.freeSlots', label: 'inventory.freeSlots', coverage: 'Core' },
  { path: 'inventory.freeCapacity', label: 'inventory.freeCapacity(item)', coverage: 'Core', item: true },
  { path: 'inventoryOpen', label: 'Is inventory open?', coverage: 'Core', valueType: 'boolean' },
  { path: 'containerOpen', label: 'Is container open?', coverage: 'Core', valueType: 'boolean' }
]
const operators = ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'contains', 'startsWith', 'endsWith', 'isTrue', 'isFalse']
  .map((value) => ({ value, label: value }))
const controls = [
  { kind: 'if', label: 'If / else', coverage: 'Panel' },
  { kind: 'repeat', label: 'Repeat (bounded)', coverage: 'Panel' },
  { kind: 'while', label: 'While condition (bounded)', coverage: 'Panel' },
  { kind: 'toggle', label: 'Toggle repeat loop (bounded)', coverage: 'Panel' }
]
const eventConditionBlocks = [
  ['text', 'Message', 'text'], ['sender', 'Sender', 'text'], ['channel', 'Channel', 'text'],
  ['player', 'Player', 'text'], ['username', 'Bot name', 'text'], ['entityType', 'Entity type', 'text'],
  ['entityName', 'Entity name', 'text'], ['distance', 'Distance', 'number'], ['item', 'Item', 'text'],
  ['itemCount', 'Item count', 'number'], ['newBlock', 'Block', 'text'], ['title', 'Container title', 'text'],
  ['windowType', 'Window type', 'text'], ['metric', 'Metric', 'text'], ['value', 'Threshold value', 'number'],
  ['timeOfDay', 'Time of day', 'number'], ['sound', 'Sound', 'text'], ['category', 'Sound category', 'text'],
  ['reason', 'Reason', 'text'], ['dimension', 'Dimension', 'text'], ['kind', 'Title kind', 'text']
].map(([path, label, valueType]) => ({
  id: `trigger.${path}`, group: 'Event', label, source: 'trigger', path, valueType,
  math: valueType === 'number'
}))
eventConditionBlocks.push({ id: 'trigger.custom', group: 'Event', label: 'Event field', source: 'trigger', path: '', valueType: 'text', customPath: true })
const botConditionBlocks = botOperands.map((operand) => ({
  id: `bot.${operand.path}`,
  group: 'Bot',
  label: operand.label,
  source: 'bot',
  path: operand.path,
  valueType: operand.valueType || (operand.path === 'heldItem' ? 'text' : 'number'),
  math: operand.path !== 'heldItem' && !operand.valueType,
  item: !!operand.item
}))
const conditionBlocks = [
  ...eventConditionBlocks,
  ...botConditionBlocks,
  { id: 'saved', group: 'Values', label: 'Saved variable', source: 'saved', valueType: 'any' },
  { id: 'run', group: 'Values', label: 'Run variable', source: 'run', valueType: 'any' },
  { id: 'constant', group: 'Values', label: 'Constant', source: 'constant', valueType: 'any' }
]
const CATALOG = { triggers, actions, controls, botOperands, operators, conditionBlocks, playerActionTypes: [...PLAYER_ACTION_TYPES], logicActionTypes: [...LOGIC_ACTION_TYPES] }
const triggerSpecs = new Map(triggers.map((item) => [item.type, item]))
const actionSpecs = new Map(actions.map((item) => [item.type, item]))
const botOperandSpecs = new Map(botOperands.map((item) => [item.path, item]))

function plainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value
}

function variableName(value, label = 'variable name') {
  if (typeof value !== 'string' || !SAFE_NAME.test(value) || BLOCKED_NAMES.has(value)) throw new Error(`invalid ${label}`)
  return value
}

function normalizeConfig(spec, input) {
  const source = input === undefined ? {} : plainObject(input, `${spec.type || spec.action} config`)
  const config = {}
  for (const field of spec.fields) {
    const value = hasOwn(source, field.key) ? source[field.key] : field.default
    if ((field.type === 'text' || field.type === 'textarea')) {
      if (typeof value !== 'string') throw new Error(`${field.label} must be text`)
      if (field.required && !value.trim()) throw new Error(`${field.label} is required`)
      if (value.length > field.maxLength) throw new Error(`${field.label} is too long`)
      config[field.key] = value
    } else if (field.type === 'number') {
      if (value === null && !field.required) { config[field.key] = null; continue }
      if (typeof value !== 'number' || !Number.isFinite(value) || value < field.min || value > field.max) {
        throw new Error(`${field.label} must be a number from ${field.min} to ${field.max}`)
      }
      if (['count', 'maxIterations', 'maxDurationMs', 'delayMs', 'durationMs', 'intervalMs', 'timeOfDay', 'cooldownMs', 'replyTimeoutMs', 'timeoutMs', 'slot', 'sourceStart', 'sourceEnd', 'destStart', 'destEnd', 'faceX', 'faceY', 'faceZ'].includes(field.key) && !Number.isInteger(value)) {
        throw new Error(`${field.label} must be an integer`)
      }
      config[field.key] = value
    } else if (field.type === 'checkbox') {
      if (typeof value !== 'boolean') throw new Error(`${field.label} must be boolean`)
      config[field.key] = value
    } else if (field.type === 'select') {
      if (!field.options.some((option) => option.value === value)) throw new Error(`${field.label} has an invalid value`)
      config[field.key] = value
    } else if (field.type === 'list') {
      if (!Array.isArray(value) || value.length > 50) throw new Error(`${field.label} must be an array with at most 50 entries`)
      config[field.key] = value.map((item) => {
        if (typeof item !== 'string' || item.length > field.maxLength) throw new Error(`${field.label} contains invalid text`)
        // Prefixes may intentionally end in whitespace to require a token boundary.
        return field.key === 'allowedPrefixes' ? item : item.trim()
      }).filter((item) => item.trim().length > 0)
    }
  }
  return config
}

function validateOperand(input) {
  const operand = plainObject(input, 'operand')
  if (operand.source === 'constant') {
    if (!['string', 'number', 'boolean'].includes(typeof operand.value) || (typeof operand.value === 'number' && !Number.isFinite(operand.value))) {
      throw new Error('constant operand must be a finite string, number, or boolean')
    }
    if (typeof operand.value === 'string' && operand.value.length > 4096) throw new Error('constant operand is too long')
    return { source: 'constant', value: operand.value }
  }
  if (operand.source === 'saved' || operand.source === 'run') return { source: operand.source, name: variableName(operand.name) }
  if (operand.source === 'trigger') {
    if (typeof operand.path !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(operand.path) || operand.path.split('.').some((part) => BLOCKED_NAMES.has(part))) {
      throw new Error('invalid trigger operand path')
    }
    return { source: 'trigger', path: operand.path }
  }
  if (operand.source === 'bot') {
    const spec = botOperandSpecs.get(operand.path)
    if (!spec) throw new Error('invalid live bot operand')
    const result = { source: 'bot', path: operand.path }
    if (spec.item) {
      if (typeof operand.item !== 'string' || !operand.item.trim() || operand.item.length > 256) throw new Error('inventory item is required')
      result.item = operand.item.trim()
    }
    return result
  }
  throw new Error('invalid operand source')
}

function validateCondition(input) {
  const condition = plainObject(input, 'condition')
  if (condition.join !== 'and' && condition.join !== 'or') throw new Error('condition join must be and or or')
  if (!Array.isArray(condition.rows) || condition.rows.length < 1 || condition.rows.length > 20) throw new Error('condition needs 1–20 rows')
  if (condition.connectors !== undefined && (!Array.isArray(condition.connectors) || condition.connectors.length !== condition.rows.length - 1 || condition.connectors.some((join) => join !== 'and' && join !== 'or'))) {
    throw new Error('condition connectors must contain one AND/OR per row boundary')
  }
  const normalized = {
    join: condition.join,
    rows: condition.rows.map((inputRow) => {
      const row = plainObject(inputRow, 'condition row')
      if (!operators.some((operator) => operator.value === row.operator)) throw new Error('invalid condition operator')
      const left = validateOperand(row.left)
      if (row.left.math !== undefined) {
        const math = plainObject(row.left.math, 'condition math')
        if (math.operator !== 'add' && math.operator !== 'subtract') throw new Error('condition math operator must be add or subtract')
        if (typeof math.value !== 'number' || !Number.isFinite(math.value)) throw new Error('condition math value must be a finite number')
        left.math = { operator: math.operator, value: math.value }
      }
      const normalizedRow = { left, operator: row.operator }
      if (row.operator !== 'isTrue' && row.operator !== 'isFalse') normalizedRow.right = validateOperand(row.right)
      return normalizedRow
    })
  }
  if (condition.connectors !== undefined) normalized.connectors = [...condition.connectors]
  return normalized
}

function validateLoop(node, kind) {
  const config = normalizeConfig({ type: kind, fields: kind === 'repeat'
    ? [number('count', 'Iteration count', 1, 1, 1000, { required: true }), number('delayMs', 'Delay (minimum 250 ms)', 250, 0, 60000)]
    : [
        number('maxIterations', 'Iteration limit', 100, 1, 1000, { required: true }),
        number('maxDurationMs', 'Maximum duration', 60000, 10, 3600000, { required: true }),
        number('delayMs', 'Inter-iteration delay (minimum 250 ms)', 1000, 0, 60000, { required: true })
      ] }, node.config)
  if (kind === 'repeat' && !hasOwn(node.config || {}, 'count')) throw new Error('repeat iteration count is mandatory')
  if (kind !== 'repeat') {
    for (const key of ['maxIterations', 'maxDurationMs', 'delayMs']) {
      if (!hasOwn(node.config || {}, key)) throw new Error(`${kind} ${key} is mandatory`)
    }
  }
  config.delayMs = Math.max(250, config.delayMs)
  return config
}

function validateActionSemantics(action, config) {
  if (['set_variable', 'increment_variable', 'clear_variable'].includes(action)) variableName(config.name)
  if (action === 'command' && config.waitForReply) {
    for (const key of ['replyTextVariable', 'replySenderVariable', 'replyResultVariable']) variableName(config[key], key)
  }
  if (action === 'transfer_items') {
    if (config.sourceEnd <= config.sourceStart || config.destEnd <= config.destStart) throw new Error('transfer slot ranges must have positive length')
  }
  if (action === 'transfer_step' && config.itemFilter === 'single' && !config.item.trim()) {
    throw new Error('transfer item is required for the single item filter')
  }
}

function validateActionConfig(action, input) {
  const spec = actionSpecs.get(action)
  if (!spec) throw new Error(`unknown action: ${action}`)
  const config = normalizeConfig(spec, input)
  validateActionSemantics(action, config)
  return config
}

function validateLayout(input) {
  if (input === undefined) return undefined
  const layout = plainObject(input, 'automation layout')
  const serialized = JSON.stringify(layout)
  if (serialized.length > 512 * 1024) throw new Error('automation layout is too large')
  const clean = JSON.parse(serialized)
  if (clean.view !== undefined) {
    const view = plainObject(clean.view, 'layout view')
    if (![view.x, view.y, view.scale].every(Number.isFinite)) throw new Error('layout view must contain finite x, y, and scale')
  }
  if (clean.nodes !== undefined) {
    if (!Array.isArray(clean.nodes) || clean.nodes.length > LIMITS.maxNodes + 1) throw new Error('layout nodes must be a bounded array')
    for (const node of clean.nodes) {
      plainObject(node, 'layout node')
      if (typeof node.id !== 'string' || !Number.isFinite(node.x) || !Number.isFinite(node.y)) throw new Error('layout node requires a safe id and finite x/y')
      if (node.title !== undefined && (typeof node.title !== 'string' || node.title.length > 80)) throw new Error('layout node title is invalid')
    }
  }
  if (clean.edges !== undefined) {
    if (!Array.isArray(clean.edges) || clean.edges.length > 500) throw new Error('layout edges must be a bounded array')
    for (const edge of clean.edges) {
      plainObject(edge, 'layout edge')
      if (![edge.id, edge.from, edge.to, edge.fromPort, edge.toPort].every((value) => typeof value === 'string' && value.length <= 80)) throw new Error('layout edge is invalid')
    }
  }
  return clean
}

function validateAutomation(input, customNodes = []) {
  const automation = plainObject(input, 'automation')
  if (typeof automation.name !== 'string' || !automation.name.trim() || automation.name.trim().length > 80) throw new Error('automation name is required (maximum 80 characters)')
  const triggerInput = plainObject(automation.trigger, 'trigger')
  const triggerSpec = triggerSpecs.get(triggerInput.type)
  if (!triggerSpec) throw new Error('unknown trigger type')
  if (!Array.isArray(automation.nodes)) throw new Error('automation nodes must be an array')
  const ids = new Set()
  let count = 0
  const flags = (node, result) => {
    if (node.disabled === true) result.disabled = true
    return result
  }

  function nodes(list, depth) {
    if (!Array.isArray(list) || depth > LIMITS.maxDepth) throw new Error('invalid node list or excessive nesting')
    return list.map((inputNode) => {
      const node = plainObject(inputNode, 'node')
      count += 1
      if (count > LIMITS.maxNodes) throw new Error(`automation exceeds ${LIMITS.maxNodes} nodes`)
      if (typeof node.id !== 'string' || !SAFE_ID.test(node.id) || ids.has(node.id)) throw new Error('node IDs must be safe and unique')
      ids.add(node.id)
      if (node.kind === 'action') {
        return flags(node, { id: node.id, kind: 'action', action: node.action, config: validateActionConfig(node.action, node.config) })
      }
      if (node.kind === 'if') {
        return flags(node, { id: node.id, kind: 'if', condition: validateCondition(node.condition), thenNodes: nodes(node.thenNodes || [], depth + 1), elseNodes: nodes(node.elseNodes || [], depth + 1) })
      }
      if (node.kind === 'custom') {
        if (typeof node.customId !== 'string' || !SAFE_ID.test(node.customId)) throw new Error('invalid custom node reference')
        const definition = customNodes.find((item) => item.id === node.customId)
        if (!definition) throw new Error(`unknown custom node: ${node.customId}`)
        return flags(node, { id: node.id, kind: 'custom', customId: node.customId, config: validateCustomReference(definition, node.config, triggerInput.type) })
      }
      if (['repeat', 'while', 'toggle'].includes(node.kind)) {
        const result = { id: node.id, kind: node.kind, config: validateLoop(node, node.kind), body: nodes(node.body || [], depth + 1) }
        if (node.kind === 'while') result.config.condition = validateCondition(node.config.condition)
        return flags(node, result)
      }
      throw new Error(`unknown node kind: ${node.kind}`)
    })
  }

  const triggerConfig = normalizeConfig(triggerSpec, triggerInput.config)
  if (triggerInput.type === 'chat_message') {
    if (!!triggerConfig.capturePrefix !== !!triggerConfig.captureVariable) throw new Error('capture prefix and capture variable must be configured together')
    if (triggerConfig.captureVariable) variableName(triggerConfig.captureVariable, 'capture variable')
  }
  if (triggerInput.type === 'sound') {
    if (triggerConfig.volumeMin !== null && triggerConfig.volumeMax !== null && triggerConfig.volumeMin > triggerConfig.volumeMax) throw new Error('minimum volume cannot exceed maximum volume')
    if (triggerConfig.pitchMin !== null && triggerConfig.pitchMax !== null && triggerConfig.pitchMin > triggerConfig.pitchMax) throw new Error('minimum pitch cannot exceed maximum pitch')
  }
  const result = {
    name: automation.name.trim(),
    trigger: { type: triggerInput.type, config: triggerConfig },
    nodes: nodes(automation.nodes, 0)
  }
  if (automation.layout !== undefined) result.layout = validateLayout(automation.layout)
  return result
}

function validateVariables(input) {
  const variables = plainObject(input, 'variables')
  const entries = Object.entries(variables)
  if (entries.length > 100) throw new Error('at most 100 saved variables are allowed')
  const result = {}
  for (const [name, value] of entries) {
    variableName(name)
    if (!['string', 'number', 'boolean'].includes(typeof value) || (typeof value === 'number' && !Number.isFinite(value))) {
      throw new Error(`variable ${name} must be a finite string, number, or boolean`)
    }
    if (typeof value === 'string' && value.length > 4096) throw new Error(`variable ${name} is too long`)
    result[name] = value
  }
  return result
}

function migrateState(state) {
  plainObject(state, 'state')
  if (Number(state.version) > 3) return state
  if (state.customNodes === undefined) state.customNodes = []
  if (!Array.isArray(state.customNodes)) throw new Error('state customNodes must be an array')
  state.customNodes = state.customNodes.map((definition) => ({ ...definition, ...validateCustomNode(definition, {
    validTriggers: new Set(triggers.map((trigger) => trigger.type)),
    customNodes: state.customNodes
  }) }))
  assertCustomGraphsAcyclic(state.customNodes)
  if (state.automations === undefined) state.automations = []
  if (!Array.isArray(state.automations)) throw new Error('state automations must be an array')
  state.automations = state.automations.map((automation) => {
    if (!automation || typeof automation.id !== 'string' || !SAFE_ID.test(automation.id)) throw new Error('invalid stored automation ID')
    return { ...automation, ...validateAutomation(automation, state.customNodes) }
  })
  if (!Array.isArray(state.bots)) throw new Error('state bots must be an array')
  for (const bot of state.bots) {
    bot.variables = bot.variables === undefined ? {} : validateVariables(bot.variables)
    if (bot.automationAttachments === undefined) bot.automationAttachments = []
    if (!Array.isArray(bot.automationAttachments)) throw new Error('bot automationAttachments must be an array')
    bot.automationAttachments = bot.automationAttachments.map((attachment) => {
      if (!attachment || typeof attachment.automationId !== 'string' || typeof attachment.enabled !== 'boolean') throw new Error('invalid automation attachment')
      return { automationId: attachment.automationId, enabled: attachment.enabled }
    })
  }

  for (const bot of state.bots) delete bot.joinCommand
  state.version = 3
  return state
}

module.exports = {
  CATALOG,
  SERVER_RULE_WARNING,
  LIMITS,
  validateAutomation,
  validateActionConfig,
  validateLoop,
  validateVariables,
  validateCondition,
  migrateState
}
