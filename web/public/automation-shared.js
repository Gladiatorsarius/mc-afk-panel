'use strict'

window.MCAutomation = window.MCAutomation || {}

;(() => {
  const A = window.MCAutomation
  const clone = (value) => JSON.parse(JSON.stringify(value))
  const nodeId = (prefix = 'node') => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const byId = (id) => document.getElementById(id)
  const makeEl = (tag, props, children) => el(tag, props, children)
  const TYPE_NAMES = ['string', 'number', 'boolean', 'any']

  Object.assign(A, {
    catalog: null,
    library: [],
    customLibrary: [],
    bots: [],
    selectedAutomationId: null,
    selectedCustomId: null,
    editor: null,
    customEditor: null,
    editorDirty: false,
    customDirty: false,
    selectedNodeId: 'trigger',
    selectedCustomNodeId: null,
    automationView: { x: 20, y: 20, scale: 1 },
    customView: { x: 20, y: 20, scale: 1 },
    variableRows: [],
    variablesDirty: false,
    testBotId: '',
    customTestBotId: '',
    clone,
    nodeId,
    byId,
    makeEl,
    TYPE_NAMES
  })

  A.triggerSpec = (type) => A.catalog && A.catalog.triggers.find((item) => item.type === type)
  A.actionSpec = (type) => A.catalog && A.catalog.actions.find((item) => item.type === type)
  A.customById = (id) => A.customLibrary.find((item) => item.id === id) || null
  A.automationById = (id) => A.library.find((item) => item.id === id) || null
  A.currentTestBot = () => A.bots.find((bot) => bot.id === A.testBotId) || null
  A.error = (message) => { byId('automation-error').textContent = message || '' }
  A.status = (message) => { byId('automation-status').textContent = message || '' }
  A.customError = (message) => { byId('custom-node-error').textContent = message || '' }
  A.customStatus = (message) => { byId('custom-node-status').textContent = message || '' }
  A.markDirty = () => {
    A.editorDirty = true
    byId('automation-dirty').textContent = 'Unsaved changes'
  }
  A.markCustomDirty = () => {
    A.customDirty = true
    byId('custom-node-dirty').textContent = 'Unsaved changes'
  }

  A.defaultCondition = () => ({
    join: 'and',
    connectors: [],
    next: 'and',
    rows: [{ left: { source: 'bot', path: 'health' }, operator: 'gt', right: { source: 'constant', value: 10 } }]
  })

  A.blankAutomation = () => {
    const trigger = A.catalog.triggers.find((item) => item.type === 'run') || A.catalog.triggers[0]
    return { name: 'Untitled automation', trigger: { type: trigger.type, config: clone(trigger.defaults) }, nodes: [] }
  }

  A.customPorts = (definition, node) => {
    const inputs = []
    const outputs = []
    const add = (list, name, type) => list.push({ handle: `data:${name}`, name, type })
    if (node.kind === 'input') {
      for (const [name, type] of [['message', 'string'], ['sender', 'string'], ['player', 'string'], ['channel', 'string'], ['health', 'number'], ['food', 'number']]) add(outputs, name, type)
      const fixed = new Set(outputs.map((item) => item.handle))
      for (const param of definition.params || []) if (!fixed.has(`data:${param.name}`)) add(outputs, param.name, param.type)
    } else if (node.kind === 'output') {
      for (const result of definition.returns || []) add(inputs, result.name, result.type)
    } else if (node.kind === 'constant') {
      add(outputs, 'value', node.config.valueType)
    } else if (node.kind === 'bot') {
      for (const [name, type] of [['health', 'number'], ['food', 'number'], ['inventorySpace', 'number'], ['heldItem', 'string']]) add(outputs, name, type)
    } else if (node.kind === 'add' || node.kind === 'subtract') {
      add(inputs, 'A', 'number'); add(inputs, 'B', 'number'); add(outputs, 'result', 'number')
    } else if (node.kind === 'compare') {
      add(inputs, 'A', 'any'); add(inputs, 'B', 'any'); add(outputs, 'result', 'boolean')
    } else if (node.kind === 'concat') {
      add(inputs, 'A', 'string'); add(inputs, 'B', 'string'); add(outputs, 'result', 'string')
    }
    return { inputs, outputs }
  }

  A.makeCustomSkeleton = (definition) => {
    const nodes = [
      { id: 'input', kind: 'input', x: 30, y: 160, config: {} },
      { id: 'output', kind: 'output', x: 800, y: 180, config: {} }
    ]
    const edges = []
    const stringReturn = (definition.returns || []).find((item) => item.type === 'string' || item.type === 'any')
    const boolReturn = (definition.returns || []).find((item) => item.type === 'boolean')
    if (stringReturn) edges.push({ id: 'edge-message', from: 'input', fromPort: 'data:message', to: 'output', toPort: `data:${stringReturn.name}`, dataType: 'string' })
    if (boolReturn) {
      nodes.push(
        { id: 'threshold', kind: 'constant', x: 300, y: 30, config: { valueType: 'number', value: 10 } },
        { id: 'health-check', kind: 'compare', x: 570, y: 30, config: { operator: 'gt' } }
      )
      edges.push(
        { id: 'edge-health', from: 'input', fromPort: 'data:health', to: 'health-check', toPort: 'data:A', dataType: 'number' },
        { id: 'edge-threshold', from: 'threshold', fromPort: 'data:value', to: 'health-check', toPort: 'data:B', dataType: 'number' },
        { id: 'edge-result', from: 'health-check', fromPort: 'data:result', to: 'output', toPort: `data:${boolReturn.name}`, dataType: 'boolean' }
      )
    }
    return { nodes, edges }
  }

  A.blankCustom = () => {
    const definition = {
      id: 'draft',
      name: 'Untitled custom node',
      description: '',
      acceptedTriggers: ['run'],
      params: [{ name: 'message', type: 'string', required: true, default: '' }],
      returns: [{ name: 'result', type: 'string' }]
    }
    definition.graph = A.makeCustomSkeleton(definition)
    return definition
  }

  A.makeCustomBlock = (kind) => {
    const positions = { input: [30, 160], output: [800, 180], constant: [300, 60], bot: [300, 300], add: [560, 60], subtract: [560, 120], compare: [560, 200], concat: [560, 300] }
    const [x, y] = positions[kind] || [400, 300]
    const config = kind === 'constant' ? { valueType: 'string', value: '' } : kind === 'compare' ? { operator: 'gt' } : {}
    return { id: nodeId(kind), kind, x, y, config }
  }

  A.makeAutomationNode = (choice) => {
    const id = nodeId('node')
    if (choice.startsWith('action:')) {
      const action = choice.slice(7)
      return { id, kind: 'action', action, config: clone(A.actionSpec(action).defaults) }
    }
    if (choice.startsWith('custom:')) {
      const customId = choice.slice(7)
      const definition = A.customById(customId)
      const params = {}
      for (const param of definition.params || []) if (param.default !== undefined) params[param.name] = param.default
      const prefixBase = `custom${A.collectNodes(A.editor.nodes).filter((node) => node.kind === 'custom').length + 1}`
      return { id, kind: 'custom', customId, config: { params, variablePrefix: prefixBase } }
    }
    if (choice === 'if') return { id, kind: 'if', condition: A.defaultCondition(), thenNodes: [], elseNodes: [] }
    if (choice === 'repeat') return { id, kind: 'repeat', config: { count: 2, delayMs: 250 }, body: [] }
    if (choice === 'while') return { id, kind: 'while', config: { condition: A.defaultCondition(), maxIterations: 100, maxDurationMs: 60000, delayMs: 1000 }, body: [] }
    return { id, kind: 'toggle', config: { maxIterations: 100, maxDurationMs: 60000, delayMs: 1000 }, body: [] }
  }

  A.collectNodes = (nodes, output = []) => {
    for (const node of nodes || []) {
      output.push(node)
      for (const key of ['thenNodes', 'elseNodes', 'body']) if (Array.isArray(node[key])) A.collectNodes(node[key], output)
    }
    return output
  }

  A.findNodeContext = (id, nodes, parent = null) => {
    for (let index = 0; index < nodes.length; index += 1) {
      const node = nodes[index]
      if (node.id === id) return { node, list: nodes, index, parent }
      for (const key of ['thenNodes', 'elseNodes', 'body']) {
        if (!Array.isArray(node[key])) continue
        const found = A.findNodeContext(id, node[key], { node, key })
        if (found) return found
      }
    }
    return null
  }

  A.nodeContext = (id) => A.findNodeContext(id, A.editor.nodes)

  A.removeAutomationNode = (id) => {
    const context = A.nodeContext(id)
    if (!context) return
    context.list.splice(context.index, 1)
    A.selectedNodeId = 'trigger'
    A.markDirty()
    A.renderAutomationEditor()
  }

  A.moveAutomationNode = (id, direction) => {
    const context = A.nodeContext(id)
    if (!context) return
    const target = context.index + direction
    if (target < 0 || target >= context.list.length) return
    const [node] = context.list.splice(context.index, 1)
    context.list.splice(target, 0, node)
    A.markDirty()
    A.renderAutomationEditor()
  }

  A.configFields = (spec, config, rerender, markDirty) => {
    const container = makeEl('div', { class: 'config-fields' })
    for (const field of spec.fields || []) {
      if (field.visibleIf && config[field.visibleIf.key] !== field.visibleIf.equals) continue
      const id = nodeId('field')
      const wrapper = makeEl('div', { class: 'config-field' })
      wrapper.append(makeEl('label', { for: id, text: field.label }))
      let input
      if (field.type === 'select') {
        input = makeEl('select', { id })
        for (const option of field.options) input.append(makeEl('option', { value: option.value, text: option.label }))
        input.value = config[field.key]
        input.addEventListener('change', () => { config[field.key] = input.value; markDirty(); rerender() })
      } else if (field.type === 'checkbox') {
        const check = makeEl('div', { class: 'check' })
        input = makeEl('input', { id, type: 'checkbox' })
        input.checked = Boolean(config[field.key])
        input.addEventListener('change', () => { config[field.key] = input.checked; markDirty(); rerender() })
        check.append(input, makeEl('label', { for: id, text: field.label }))
        wrapper.replaceChildren(check)
      } else {
        input = makeEl(field.type === 'textarea' || field.type === 'list' ? 'textarea' : 'input', { id })
        if (field.type === 'number') input.type = 'number'
        if (field.min !== undefined) input.min = field.min
        if (field.max !== undefined) input.max = field.max
        if (field.maxLength) input.maxLength = field.maxLength
        if (field.type === 'list') input.rows = 3
        const value = config[field.key]
        input.value = field.type === 'list' ? (value || []).join('\n') : value === null || value === undefined ? '' : value
        input.addEventListener('input', () => {
          if (field.type === 'number') config[field.key] = input.value === '' && !field.required ? null : Number(input.value)
          else if (field.type === 'list') config[field.key] = input.value.split(/\r?\n/)
          else config[field.key] = input.value
          markDirty()
        })
      }
      wrapper.append(input)
      container.append(wrapper)
    }
    return container
  }

  A.coverage = (spec) => {
    const line = makeEl('div', { class: 'coverage-line' }, [makeEl('span', { class: 'badge', text: spec.coverage || 'Panel' })])
    if (spec.warning) line.append(makeEl('p', { class: 'warn-text small', text: spec.warning }))
    return line
  }

  A.conditionBlock = (id) => A.catalog.conditionBlocks.find((item) => item.id === id)
  A.conditionBlockForRow = (row) => {
    const left = row.left
    if (left.source === 'trigger') return A.conditionBlock(`trigger.${left.path}`) || A.conditionBlock('trigger.custom')
    if (left.source === 'bot') return A.conditionBlock(`bot.${left.path}`) || A.conditionBlock('bot.health')
    return A.conditionBlock(left.source) || A.conditionBlock('constant')
  }
  A.conditionValueType = (row) => {
    const block = A.conditionBlockForRow(row)
    if (row.left.source === 'constant') return typeof row.left.value === 'number' ? 'number' : typeof row.left.value === 'boolean' ? 'boolean' : 'text'
    return block ? block.valueType : 'any'
  }
  A.conditionOperators = (type) => {
    if (type === 'number') return [['eq', '='], ['neq', '≠'], ['gt', '>'], ['lt', '<'], ['gte', '≥'], ['lte', '≤']]
    if (type === 'boolean') return [['isTrue', 'is true'], ['isFalse', 'is false']]
    if (type === 'text') return [['contains', 'contains'], ['eq', '='], ['neq', '≠'], ['startsWith', 'starts with'], ['endsWith', 'ends with']]
    return [['eq', '='], ['neq', '≠'], ['gt', '>'], ['lt', '<'], ['gte', '≥'], ['lte', '≤'], ['contains', 'contains'], ['startsWith', 'starts with'], ['endsWith', 'ends with'], ['isTrue', 'is true'], ['isFalse', 'is false']]
  }
  A.normalizeCondition = (condition) => {
    condition.join = condition.join === 'or' ? 'or' : 'and'
    if (!Array.isArray(condition.rows) || !condition.rows.length) return A.defaultCondition()
    condition.connectors = Array.isArray(condition.connectors) ? condition.connectors.slice(0, condition.rows.length - 1) : []
    while (condition.connectors.length < condition.rows.length - 1) condition.connectors.push(condition.join)
    condition.next = condition.next === 'or' ? 'or' : condition.connectors[condition.connectors.length - 1] || condition.join
    return condition
  }
  A.newConditionRow = (blockId) => {
    const block = A.conditionBlock(blockId) || A.conditionBlock('bot.health')
    const left = { source: block.source }
    if (block.source === 'trigger') left.path = block.customPath ? 'text' : block.path
    if (block.source === 'bot') {
      left.path = block.path
      if (block.item) left.item = 'stone'
    }
    if (block.source === 'saved' || block.source === 'run') left.name = 'name'
    if (block.source === 'constant') left.value = ''
    const row = { left, operator: block.valueType === 'boolean' ? 'isTrue' : block.valueType === 'number' ? 'gt' : block.valueType === 'text' ? 'contains' : 'eq' }
    if (!['isTrue', 'isFalse'].includes(row.operator)) row.right = { source: 'constant', value: block.valueType === 'number' ? 10 : '' }
    return row
  }
  A.describeOperand = (operand) => {
    if (!operand) return '…'
    if (operand.source === 'constant') return JSON.stringify(operand.value)
    if (operand.source === 'saved') return `{${operand.name}}`
    if (operand.source === 'run') return `{run.${operand.name}}`
    if (operand.source === 'trigger') return `{trigger.${operand.path}}`
    if (operand.source === 'bot') return `${operand.path}${operand.item ? `(${operand.item})` : ''}`
    return '…'
  }
  A.describeCondition = (condition) => {
    if (!condition || !condition.rows) return ''
    return condition.rows.map((row, index) => {
      const join = index ? ` ${(condition.connectors && condition.connectors[index - 1]) || condition.join} ` : ''
      const math = row.left.math ? ` ${row.left.math.operator === 'add' ? '+' : '−'} ${row.left.math.value}` : ''
      const op = (A.conditionOperators(A.conditionValueType(row)).find(([value]) => value === row.operator) || [null, row.operator])[1]
      return `${join}${A.describeOperand(row.left)}${math} ${op}${row.right ? ` ${A.describeOperand(row.right)}` : ''}`
    }).join('')
  }

  A.parseJson = (id) => {
    const value = byId(id).value.trim()
    return value ? JSON.parse(value) : {}
  }
})()
