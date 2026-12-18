'use strict'

const { compare } = require('./automation-engine')

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/
const SAFE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const BLOCKED_NAMES = new Set(['__proto__', 'prototype', 'constructor'])
const TYPES = new Set(['string', 'number', 'boolean', 'any'])
const DATA_KINDS = new Set(['input', 'output', 'constant', 'bot', 'add', 'subtract', 'compare', 'concat'])
const CONTROL_KINDS = new Set(['if', 'repeat', 'while', 'toggle'])
const NODE_KINDS = new Set([...DATA_KINDS, ...CONTROL_KINDS, 'action', 'custom'])
const OPERATORS = new Set(['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'contains', 'startsWith', 'endsWith', 'isTrue', 'isFalse'])
const MAX_CUSTOM_DEPTH = 8
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key)
// Loaded lazily because automation-catalog requires this module at load time.
const catalog = () => require('./automation-catalog')

function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value
}

function name(value, label) {
  if (typeof value !== 'string' || !SAFE_NAME.test(value) || BLOCKED_NAMES.has(value)) throw new Error(`invalid ${label}`)
  return value
}

function primitive(value, type, label) {
  if (type === 'any') {
    if (!['string', 'number', 'boolean'].includes(typeof value) || (typeof value === 'number' && !Number.isFinite(value))) {
      throw new Error(`${label} must be a finite string, number, or boolean`)
    }
    return value
  }
  if (type === 'string' && typeof value !== 'string') throw new Error(`${label} must be a string`)
  if (type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) throw new Error(`${label} must be a finite number`)
  if (type === 'boolean' && typeof value !== 'boolean') throw new Error(`${label} must be boolean`)
  if (typeof value === 'string' && value.length > 4096) throw new Error(`${label} is too long`)
  return value
}

function port(node, direction, handle) {
  return `${node}:${direction}:${handle}`
}

function graphPorts(definition, node) {
  const inputs = []
  const outputs = []
  const flowInputs = []
  const flowOutputs = []
  const add = (list, handle, type) => list.push({ handle: `data:${handle}`, type })
  const flow = (list, branch, name) => list.push({ handle: `flow:${branch}`, name, branch })
  if (node.kind === 'input') {
    for (const [handle, type] of [['message', 'string'], ['sender', 'string'], ['player', 'string'], ['channel', 'string'], ['health', 'number'], ['food', 'number']]) add(outputs, handle, type)
    const fixed = new Set(outputs.map((item) => item.handle))
    for (const param of definition.params) if (!fixed.has(`data:${param.name}`)) add(outputs, param.name, param.type)
  } else if (node.kind === 'output') {
    for (const result of definition.returns) add(inputs, result.name, result.type)
  } else if (node.kind === 'constant') {
    add(outputs, 'value', node.config.valueType)
  } else if (node.kind === 'bot') {
    for (const [handle, type] of [['health', 'number'], ['food', 'number'], ['inventorySpace', 'number'], ['heldItem', 'string']]) add(outputs, handle, type)
  } else if (node.kind === 'add' || node.kind === 'subtract') {
    add(inputs, 'A', 'number'); add(inputs, 'B', 'number'); add(outputs, 'result', 'number')
  } else if (node.kind === 'compare') {
    add(inputs, 'A', 'any'); add(inputs, 'B', 'any'); add(outputs, 'result', 'boolean')
  } else if (node.kind === 'concat') {
    add(inputs, 'A', 'string'); add(inputs, 'B', 'string'); add(outputs, 'result', 'string')
  }
  if (node.kind === 'input') flow(flowOutputs, 'out', 'Run')
  else if (node.kind === 'output') flow(flowInputs, 'in', 'Run')
  else if (node.kind === 'action' || node.kind === 'custom') {
    flow(flowInputs, 'in', 'Run')
    flow(flowOutputs, 'out', 'Next')
  } else if (node.kind === 'if') {
    flow(flowInputs, 'in', 'Run')
    flow(flowOutputs, 'true', 'True')
    flow(flowOutputs, 'false', 'False')
    flow(flowOutputs, 'out', 'Next')
  } else if (CONTROL_KINDS.has(node.kind)) {
    flow(flowInputs, 'in', 'Run')
    flow(flowOutputs, 'each', 'Each')
    flow(flowOutputs, 'out', 'Next')
  }
  return { inputs, outputs, flowInputs, flowOutputs }
}

function compatible(from, to) {
  return from === 'any' || to === 'any' || from === to
}

function validateCustomNode(input, options = {}) {
  const context = options instanceof Set ? { validTriggers: options } : options
  const validTriggers = context.validTriggers || null
  const customNodes = context.customNodes || []
  const source = object(input, 'custom node')
  if (typeof source.id !== 'string' || !SAFE_ID.test(source.id)) throw new Error('invalid custom node ID')
  if (typeof source.name !== 'string' || !source.name.trim() || source.name.trim().length > 80) throw new Error('custom node name is required (maximum 80 characters)')
  if (source.description !== undefined && (typeof source.description !== 'string' || source.description.length > 140)) throw new Error('custom node description is too long')
  if (!Array.isArray(source.acceptedTriggers) || source.acceptedTriggers.some((type) => typeof type !== 'string' || !SAFE_ID.test(type))) throw new Error('accepted triggers must be an array')
  const acceptedTriggers = [...new Set(source.acceptedTriggers)]
  if (validTriggers && acceptedTriggers.some((type) => !validTriggers.has(type))) throw new Error('accepted triggers contain an unknown trigger type')
  const params = (Array.isArray(source.params) ? source.params : []).map((param) => {
    object(param, 'custom node parameter')
    name(param.name, 'parameter name')
    if (!TYPES.has(param.type)) throw new Error('invalid parameter type')
    if (typeof param.required !== 'boolean') throw new Error('parameter required must be boolean')
    const result = { name: param.name, type: param.type, required: param.required, default: param.default }
    if (param.default !== undefined && param.default !== null) primitive(param.default, param.type, `default for ${param.name}`)
    else result.default = param.type === 'number' ? 0 : param.type === 'boolean' ? false : ''
    if (param.required && (param.default === undefined || param.default === null)) delete result.default
    return result
  })
  const returns = (Array.isArray(source.returns) ? source.returns : []).map((result) => {
    object(result, 'custom node return')
    name(result.name, 'return name')
    if (!TYPES.has(result.type)) throw new Error('invalid return type')
    return { name: result.name, type: result.type }
  })
  for (const [rows, label] of [[params, 'parameter'], [returns, 'return']]) {
    if (rows.length > 20) throw new Error(`at most 20 ${label}s are allowed`)
    if (new Set(rows.map((row) => row.name)).size !== rows.length) throw new Error(`${label} names must be unique`)
  }

  const graph = object(source.graph, 'custom node graph')
  if (!Array.isArray(graph.nodes) || graph.nodes.length < 2 || graph.nodes.length > 100) throw new Error('custom graph needs 2–100 nodes')
  if (!Array.isArray(graph.edges) || graph.edges.length > 400) throw new Error('custom graph supports at most 400 edges')
  const definition = {
    id: source.id,
    name: source.name.trim(),
    description: String(source.description || '').trim(),
    acceptedTriggers,
    params,
    returns,
    graph: null
  }
  const nodes = graph.nodes.map((node) => {
    object(node, 'custom graph node')
    if (typeof node.id !== 'string' || !SAFE_ID.test(node.id)) throw new Error('invalid custom graph node ID')
    if (!NODE_KINDS.has(node.kind)) throw new Error(`unknown custom graph node kind: ${node.kind}`)
    if (!Number.isFinite(node.x) || !Number.isFinite(node.y) || Math.abs(node.x) > 100000 || Math.abs(node.y) > 100000) throw new Error('invalid custom graph position')
    const config = object(node.config || {}, 'custom graph node config')
    let normalizedConfig = {}
    if (node.kind === 'constant') {
      if (!TYPES.has(config.valueType) || config.valueType === 'any') throw new Error('constant type must be string, number, or boolean')
      normalizedConfig = { valueType: config.valueType, value: primitive(config.value, config.valueType, 'constant value') }
    } else if (node.kind === 'compare') {
      if (!OPERATORS.has(config.operator)) throw new Error('invalid custom comparison operator')
      normalizedConfig = { operator: config.operator }
    } else if (node.kind === 'action') {
      if (typeof node.action !== 'string') throw new Error('custom action node requires an action type')
      normalizedConfig = catalog().validateActionConfig(node.action, config)
      return { id: node.id, kind: 'action', x: node.x, y: node.y, action: node.action, config: normalizedConfig }
    } else if (node.kind === 'if') {
      return { id: node.id, kind: 'if', x: node.x, y: node.y, condition: catalog().validateCondition(node.condition), config: {} }
    } else if (CONTROL_KINDS.has(node.kind)) {
      normalizedConfig = catalog().validateLoop(node, node.kind)
      if (node.kind === 'while') normalizedConfig.condition = catalog().validateCondition(node.config && node.config.condition)
      return { id: node.id, kind: node.kind, x: node.x, y: node.y, config: normalizedConfig }
    } else if (node.kind === 'custom') {
      if (typeof node.customId !== 'string' || !SAFE_ID.test(node.customId)) throw new Error('invalid custom node reference')
      const referenced = customNodes.find((item) => item.id === node.customId)
      if (!referenced) throw new Error(`unknown custom node: ${node.customId}`)
      return { id: node.id, kind: 'custom', x: node.x, y: node.y, customId: node.customId, config: validateCustomReference(referenced, config, null) }
    }
    return { id: node.id, kind: node.kind, x: node.x, y: node.y, config: normalizedConfig }
  })
  const nodeMap = new Map(nodes.map((node) => [node.id, node]))
  if (nodeMap.size !== nodes.length) throw new Error('custom graph node IDs must be unique')
  if (nodes.filter((node) => node.kind === 'input').length !== 1 || nodes.filter((node) => node.kind === 'output').length !== 1) {
    throw new Error('custom graph needs exactly one Input and one Output block')
  }
  const ports = new Map(nodes.map((node) => [node.id, graphPorts(definition, node)]))
  const incoming = new Set()
  const flowOutgoing = new Set()
  const adjacency = new Map(nodes.map((node) => [node.id, []]))
  const edgeIds = new Set()
  const edges = graph.edges.map((edge) => {
    object(edge, 'custom graph edge')
    if (typeof edge.id !== 'string' || !SAFE_ID.test(edge.id) || edgeIds.has(edge.id)) throw new Error('custom graph edge IDs must be safe and unique')
    edgeIds.add(edge.id)
    const from = nodeMap.get(edge.from)
    const to = nodeMap.get(edge.to)
    if (!from || !to || from === to) throw new Error('custom graph edge has invalid endpoints')
    const fromPorts = ports.get(from.id)
    const toPorts = ports.get(to.id)
    const isFlow = (typeof edge.fromPort === 'string' && edge.fromPort.startsWith('flow:')) || (typeof edge.toPort === 'string' && edge.toPort.startsWith('flow:'))
    if (isFlow) {
      const output = fromPorts.flowOutputs.find((item) => item.handle === edge.fromPort)
      const input = toPorts.flowInputs.find((item) => item.handle === edge.toPort)
      if (!output || !input) throw new Error('custom graph edge references an unknown flow port')
      const sourceKey = port(from.id, 'out', edge.fromPort)
      if (flowOutgoing.has(sourceKey)) throw new Error('custom graph flow outputs accept only one connection')
      flowOutgoing.add(sourceKey)
      const targetKey = port(to.id, 'in', edge.toPort)
      if (incoming.has(targetKey)) throw new Error('custom graph inputs accept only one connection')
      incoming.add(targetKey)
      adjacency.get(from.id).push(to.id)
      return { id: edge.id, from: from.id, fromPort: output.handle, to: to.id, toPort: input.handle }
    }
    const output = fromPorts.outputs.find((item) => item.handle === edge.fromPort)
    const input = toPorts.inputs.find((item) => item.handle === edge.toPort)
    if (!output || !input) throw new Error('custom graph edge references an unknown port')
    if (!compatible(output.type, input.type)) throw new Error(`cannot connect ${output.type} to ${input.type}`)
    const targetKey = port(to.id, 'in', edge.toPort)
    if (incoming.has(targetKey)) throw new Error('custom graph inputs accept only one connection')
    incoming.add(targetKey)
    adjacency.get(from.id).push(to.id)
    return { id: edge.id, from: from.id, fromPort: output.handle, to: to.id, toPort: input.handle, dataType: output.type }
  })
  const visiting = new Set()
  const visited = new Set()
  function visit(id) {
    if (visiting.has(id)) throw new Error('custom graph must not contain cycles')
    if (visited.has(id)) return
    visiting.add(id)
    for (const next of adjacency.get(id)) visit(next)
    visiting.delete(id)
    visited.add(id)
  }
  for (const node of nodes) visit(node.id)
  definition.graph = { nodes, edges }
  return definition
}

function validateCustomReference(definition, input, triggerType) {
  if (triggerType && definition.acceptedTriggers.length && !definition.acceptedTriggers.includes(triggerType)) {
    throw new Error(`custom node ${definition.name} does not accept trigger ${triggerType}`)
  }
  const config = object(input || {}, 'custom node config')
  const paramsInput = object(config.params || {}, 'custom node parameters')
  const params = {}
  for (const param of definition.params) {
    const supplied = hasOwn(paramsInput, param.name)
    if (!supplied && param.required && param.default === undefined) throw new Error(`custom node parameter ${param.name} is required`)
    const value = supplied ? paramsInput[param.name] : param.default
    if (typeof value === 'string' && param.type !== 'string') {
      if (value.length > 4096) throw new Error(`custom node parameter ${param.name} is too long`)
      params[param.name] = value
    } else {
      params[param.name] = primitive(value, param.type, `custom node parameter ${param.name}`)
    }
  }
  const variablePrefix = config.variablePrefix === undefined ? 'custom' : name(config.variablePrefix, 'custom result variable prefix')
  for (const result of definition.returns) name(`${variablePrefix}_${result.name}`, 'custom result variable')
  return { params, variablePrefix }
}

function sampleCustomParams(definition, input) {
  const source = object(input || {}, 'custom test parameters')
  const result = {}
  for (const param of definition.params) {
    const value = hasOwn(source, param.name) ? source[param.name] : param.default
    if (value === undefined) throw new Error(`custom test parameter ${param.name} is required`)
    result[param.name] = primitive(value, param.type, `custom test parameter ${param.name}`)
  }
  return result
}

function evaluateCustomGraph(definition, options = {}) {
  const trigger = options.trigger || {}
  const params = options.params || {}
  const botOperand = options.botOperand || (() => { throw new Error('live bot state unavailable') })
  const nodes = new Map(definition.graph.nodes.map((node) => [node.id, node]))
  const output = definition.graph.nodes.find((node) => node.kind === 'output')
  const cache = new Map()
  const active = new Set()
  function inputValue(node, handle) {
    const edge = definition.graph.edges.find((item) => item.to === node.id && item.toPort === `data:${handle}`)
    if (!edge) return undefined
    return evaluatePort(edge.from, edge.fromPort)
  }
  function evaluatePort(nodeId, handle) {
    const key = `${nodeId}|${handle}`
    if (cache.has(key)) return cache.get(key)
    if (active.has(key)) throw new Error('custom graph cycle detected')
    active.add(key)
    const node = nodes.get(nodeId)
    if (!node) throw new Error('custom graph node is missing')
    const portName = handle.replace(/^data:/, '')
    let value
    if (node.kind === 'input') {
      if (portName === 'message') value = trigger.message !== undefined ? trigger.message : trigger.text
      else if (portName === 'health' || portName === 'food') value = botOperand(portName)
      else if (['sender', 'player', 'channel'].includes(portName)) value = trigger[portName]
      else value = params[portName]
    } else if (node.kind === 'constant') {
      value = node.config.value
    } else if (node.kind === 'bot') {
      if (portName === 'health' || portName === 'food') value = botOperand(portName)
      else if (portName === 'inventorySpace') value = botOperand('inventory.freeSlots')
      else if (portName === 'heldItem') value = botOperand('heldItem')
    } else if (node.kind === 'add' || node.kind === 'subtract') {
      const a = Number(inputValue(node, 'A') ?? 0)
      const b = Number(inputValue(node, 'B') ?? 0)
      if (!Number.isFinite(a) || !Number.isFinite(b)) throw new Error('custom math inputs must be finite numbers')
      value = node.kind === 'add' ? a + b : a - b
    } else if (node.kind === 'compare') {
      const left = inputValue(node, 'A')
      const right = inputValue(node, 'B')
      value = compare(node.config.operator, left, right)
    } else if (node.kind === 'concat') {
      value = String(inputValue(node, 'A') ?? '') + String(inputValue(node, 'B') ?? '')
    }
    cache.set(key, value)
    active.delete(key)
    return value
  }
  const values = {}
  const logs = []
  for (const result of definition.returns) {
    const edge = definition.graph.edges.find((item) => item.to === output.id && item.toPort === `data:${result.name}`)
    let value = edge ? evaluatePort(edge.from, edge.fromPort) : undefined
    if (value !== undefined && value !== null) {
      if (result.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) throw new Error(`return ${result.name} must be a finite number`)
      if (result.type === 'boolean' && typeof value !== 'boolean') throw new Error(`return ${result.name} must be boolean`)
      if (result.type === 'string') value = String(value)
    }
    values[result.name] = value === undefined ? null : value
    logs.push(value === undefined || value === null
      ? `return ${result.name} (${result.type}) = (unwired or no value)`
      : `return ${result.name} (${result.type}) = ${JSON.stringify(value)}`)
  }
  return { values, logs }
}

function compileCustomFlow(definition) {
  const nodes = new Map(definition.graph.nodes.map((node) => [node.id, node]))
  const flow = new Map()
  for (const edge of definition.graph.edges) {
    if (typeof edge.fromPort === 'string' && edge.fromPort.startsWith('flow:')) flow.set(`${edge.from}|${edge.fromPort}`, edge.to)
  }
  const next = (node, handle) => {
    const id = flow.get(`${node.id}|${handle}`)
    return id ? nodes.get(id) : null
  }
  function chain(node, seen = new Set()) {
    const list = []
    while (node && node.kind !== 'output') {
      if (seen.has(node.id)) throw new Error('custom graph execution cycle detected')
      seen.add(node.id)
      if (node.kind === 'action' || node.kind === 'custom') {
        list.push(node)
        node = next(node, 'flow:out')
      } else if (node.kind === 'if') {
        list.push({
          ...node,
          thenNodes: chain(next(node, 'flow:true'), new Set(seen)),
          elseNodes: chain(next(node, 'flow:false'), new Set(seen))
        })
        node = next(node, 'flow:out')
      } else if (CONTROL_KINDS.has(node.kind)) {
        list.push({ ...node, body: chain(next(node, 'flow:each'), new Set(seen)) })
        node = next(node, 'flow:out')
      } else {
        node = null
      }
    }
    return list
  }
  const input = definition.graph.nodes.find((node) => node.kind === 'input')
  return input ? chain(next(input, 'flow:out')) : []
}

async function runCustomGraph(manager, definition, options) {
  const flow = compileCustomFlow(definition)
  if (flow.length) await manager.engine.executeNodes(options.run, flow, manager.effects())
  return evaluateCustomGraph(definition, {
    trigger: options.trigger,
    params: options.params,
    botOperand: options.botOperand
  })
}

function customNodeReferences(definition) {
  return ((definition && definition.graph && definition.graph.nodes) || [])
    .filter((node) => node.kind === 'custom')
    .map((node) => node.customId)
}

function assertCustomGraphsAcyclic(definitions) {
  const byId = new Map(definitions.map((definition) => [definition.id, definition]))
  const state = new Map()
  function visit(id, depth) {
    if (state.get(id) === 1) throw new Error('custom node graphs must not reference each other in a cycle')
    if (depth >= MAX_CUSTOM_DEPTH) throw new Error(`custom node nesting exceeds ${MAX_CUSTOM_DEPTH} levels`)
    if (state.get(id) === 2) return
    state.set(id, 1)
    for (const ref of customNodeReferences(byId.get(id))) if (byId.has(ref)) visit(ref, depth + 1)
    state.set(id, 2)
  }
  for (const definition of definitions) visit(definition.id, 0)
}

function automationUsesCustomNode(nodes, customId) {
  return nodes.some((node) => node.kind === 'custom' && node.customId === customId ||
    ['thenNodes', 'elseNodes', 'body'].some((key) => Array.isArray(node[key]) && automationUsesCustomNode(node[key], customId)))
}

module.exports = {
  graphPorts,
  validateCustomNode,
  validateCustomReference,
  sampleCustomParams,
  evaluateCustomGraph,
  compileCustomFlow,
  runCustomGraph,
  customNodeReferences,
  assertCustomGraphsAcyclic,
  MAX_CUSTOM_DEPTH,
  automationUsesCustomNode
}
