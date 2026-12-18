'use strict'

window.MCAutomation = window.MCAutomation || {}

;(() => {
  const A = window.MCAutomation
  const clone = (value) => JSON.parse(JSON.stringify(value))
  const nodeId = (prefix = 'node') => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const byId = (id) => document.getElementById(id)
  const makeEl = (tag, props, children) => el(tag, props, children)
  const TYPE_NAMES = ['string', 'number', 'boolean', 'any']
  const SVG_OPEN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  const ICONS = {
    back: '<path d="m15 18-6-6 6-6"/>',
    play: '<path d="m6 3 14 9-14 9z"/>',
    stop: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    minus: '<path d="M5 12h14"/>',
    fit: '<path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3"/>',
    close: '<path d="M18 6 6 18M6 6l12 12"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
    trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v5M14 11v5"/>',
    inspect: '<path d="M4 4h6M4 4v6M20 4h-6M20 4v6M4 20h6M4 20v-6M20 20h-6M20 20v-6"/>',
    chat: '<path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    skull: '<path d="M12 3a7 7 0 0 0-7 7c0 2.6 1.4 4.4 3 5.5V19h8v-3.5c1.6-1.1 3-2.9 3-5.5a7 7 0 0 0-7-7z"/><circle cx="9" cy="11" r="1"/><circle cx="15" cy="11" r="1"/><path d="M10 19v2M14 19v2"/>',
    login: '<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="M10 17l5-5-5-5M15 12H3"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5M21 12H9"/>',
    branch: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="12" r="2"/><path d="M6 7v10M8 12h8"/>',
    repeat: '<path d="m17 2 4 4-4 4M3 11V9a4 4 0 0 1 4-4h14M7 22l-4-4 4-4M21 13v2a4 4 0 0 1-4 4H3"/>',
    terminal: '<path d="m4 17 6-6-6-6M12 19h8"/>',
    move: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    collect: '<path d="m12 3 9 5-9 5-9-5zM3 12l9 5 9-5M3 16l9 5 9-5"/>',
    use: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8"/>',
    braces: '<path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5a2 2 0 0 0 2 2h1M16 3h1a2 2 0 0 1 2 2v5a2 2 0 0 0 2 2 2 2 0 0 0-2 2v5a2 2 0 0 1-2 2h-1"/>',
    compare: '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="2"/><circle cx="15" cy="17" r="2"/>',
    heart: '<path d="M20.8 5.6a5 5 0 0 0-7.1 0L12 7.3l-1.7-1.7a5 5 0 0 0-7.1 7.1L12 21l8.8-8.3a5 5 0 0 0 0-7.1z"/>',
    eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    map: '<path d="M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3z"/><path d="M9 3v15M15 6v15"/>',
    box: '<path d="m12 3 9 5v8l-9 5-9-5V8z"/><path d="M3 8l9 5 9-5M12 13v8"/>',
    list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
    warn: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
    info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
    puzzle: '<path d="M19.4 13.5a2 2 0 0 1 0-3l1.2-.7a1 1 0 0 0 .4-1.3l-1.5-2.6a1 1 0 0 0-1.3-.4l-1.2.7a2 2 0 0 1-3-1.7V3a1 1 0 0 0-1-1h-3a1 1 0 0 0-1 1v1.8a2 2 0 0 1-3 1.7l-1.2-.7a1 1 0 0 0-1.3.4L2.9 8.5a1 1 0 0 0 .4 1.3l1.2.7a2 2 0 0 1 0 3l-1.2.7a1 1 0 0 0-.4 1.3l1.5 2.6a1 1 0 0 0 1.3.4l1.2-.7a2 2 0 0 1 3 1.7V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1.8a2 2 0 0 1 3-1.7l1.2.7a1 1 0 0 0 1.3-.4l1.5-2.6a1 1 0 0 0-.4-1.3z"/>',
    sound: '<path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/>',
    refresh: '<path d="M21 12a9 9 0 0 1-15.5 6.2L3 16M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5M3 21v-5h5"/>'
  }
  const TRIGGER_VISUALS = {
    run: ['play', 'amber'], bot_joined: ['login', 'green'], bot_died: ['skull', 'red'], post_death_spawn: ['login', 'blue'], bot_kicked: ['warn', 'amber'], bot_disconnected: ['logout', 'red'], dimension_changed: ['move', 'violet'],
    chat_message: ['chat', 'green'], system_message: ['chat', 'teal'], action_bar: ['list', 'blue'], title_message: ['inspect', 'violet'],
    player_joined: ['login', 'teal'], player_left: ['logout', 'slate'], entity_nearby: ['eye', 'amber'], threshold: ['heart', 'red'], item_collected: ['collect', 'teal'], held_item_changed: ['use', 'blue'], block_changed: ['map', 'blue'], container_opened: ['box', 'amber'], area: ['map', 'teal'], interval: ['clock', 'teal'], minecraft_time: ['clock', 'amber'], sound: ['sound', 'blue']
  }
  const PLAYER_ACTION_VISUALS = {
    left_click: ['use', 'blue', 'Left-click with the bot’s currently selected item.'],
    right_click: ['inspect', 'blue', 'Right-click / use the bot’s currently selected item.'],
    toggle_sneak: ['eye', 'teal', 'Toggle sneaking on or off.'],
    toggle_sprint: ['move', 'blue', 'Toggle sprinting on or off.'],
    jump: ['move', 'blue', 'Press jump.'],
    forward: ['move', 'blue', 'Move forward.'],
    backward: ['move', 'slate', 'Move backward.'],
    hold_sneak: ['eye', 'slate', 'Hold sneak.'],
    ctrl: ['terminal', 'slate', 'Press or hold Ctrl (Strg).'],
    open_inventory: ['box', 'amber', 'Open the player inventory screen.'],
    hotbar_slot: ['use', 'teal', 'Select hotbar slot 1–9.'],
    swap_offhand: ['refresh', 'violet', 'Swap the held item with the off-hand item.']
  }
  const FRIENDLY_ACTION_VISUALS = {
    command: ['terminal', 'green', 'Run a chat command and optionally wait for a matching reply.'],
    transfer_step: ['box', 'teal', 'Deposit or withdraw items through the open container.'],
    window_click_item: ['use', 'violet', 'Click a named item in the open GUI menu.']
  }
  const LOGIC_ACTION_VISUALS = {
    set_variable: ['braces', 'teal'], increment_variable: ['plus', 'teal'], clear_variable: ['trash', 'slate'], cancel_run: ['stop', 'red']
  }
  const CONTROL_VISUALS = {
    if: ['branch', 'amber', 'Logic'], repeat: ['repeat', 'amber', 'Loop'], while: ['repeat', 'amber', 'Loop'], toggle: ['repeat', 'slate', 'Loop']
  }
  const CUSTOM_VISUALS = {
    input: ['login', 'green', 'Input'], output: ['logout', 'violet', 'Output'], constant: ['braces', 'teal', 'Block'], bot: ['eye', 'amber', 'Block'],
    add: ['plus', 'teal', 'Block'], subtract: ['minus', 'blue', 'Block'], compare: ['compare', 'blue', 'Block'], concat: ['chat', 'teal', 'Block']
  }
  const TRIGGER_GROUP_MAP = {
    run: 'Manual run',
    bot_joined: 'Bot lifecycle', bot_died: 'Bot lifecycle', post_death_spawn: 'Bot lifecycle', bot_kicked: 'Bot lifecycle', bot_disconnected: 'Bot lifecycle', dimension_changed: 'Bot lifecycle',
    chat_message: 'Chat / DM', system_message: 'Chat / DM', action_bar: 'Chat / DM', title_message: 'Chat / DM',
    interval: 'Time', minecraft_time: 'Time', threshold: 'Health',
    item_collected: 'Inventory', held_item_changed: 'Inventory',
    player_joined: 'Nearby events', player_left: 'Nearby events', entity_nearby: 'Nearby events', block_changed: 'Nearby events', container_opened: 'Nearby events', area: 'Nearby events', sound: 'Nearby events'
  }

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
    automationView: { x: 20, y: 64, scale: 1 },
    customView: { x: 20, y: 64, scale: 1 },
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

  A.iconSvg = (name) => SVG_OPEN + (ICONS[name] || ICONS.info) + '</svg>'
  A.iconSpan = (name, className = 'node-icon') => {
    const span = document.createElement('span')
    span.className = className
    span.innerHTML = A.iconSvg(name)
    return span
  }
  A.inspectorShell = (host, { kicker, visual, title, subtitle, actions = [], footer = [] }) => {
    host.replaceChildren()
    const head = makeEl('div', { class: 'inspector-head' })
    const copy = makeEl('div')
    copy.append(makeEl('div', { class: 'inspector-kicker', text: kicker }))
    const idLine = makeEl('div', { class: 'inspector-id' })
    idLine.append(A.iconSpan(visual.icon, `node-icon tone-${visual.tone}`))
    const nameWrap = makeEl('div')
    nameWrap.append(makeEl('strong', { text: title }), makeEl('span', { class: 'muted', text: subtitle || '' }))
    idLine.append(nameWrap)
    copy.append(idLine)
    head.append(copy, ...actions)
    host.append(head)
    const body = makeEl('div', { class: 'inspector-body' })
    host.append(body)
    if (footer.length) {
      const foot = makeEl('div', { class: 'inspector-foot' })
      foot.append(...footer)
      host.append(foot)
    }
    return body
  }
  A.addEdgeDefs = (svg) => {
    const NS = 'http://www.w3.org/2000/svg'
    const colors = { exec: '#6b7784', true: '#46c46a', false: '#e05d5d', each: '#e0b24d', string: '#5a9cf8', number: '#4fc7c2', boolean: '#e0b24d', any: '#a987f5' }
    const defs = document.createElementNS(NS, 'defs')
    for (const [name, color] of Object.entries(colors)) {
      const marker = document.createElementNS(NS, 'marker')
      marker.setAttribute('id', `arrow-${name}`)
      marker.setAttribute('viewBox', '0 0 8 8')
      marker.setAttribute('refX', '7')
      marker.setAttribute('refY', '4')
      marker.setAttribute('markerWidth', '8')
      marker.setAttribute('markerHeight', '8')
      marker.setAttribute('orient', 'auto')
      marker.setAttribute('markerUnits', 'userSpaceOnUse')
      const arrow = document.createElementNS(NS, 'path')
      arrow.setAttribute('d', 'M0 0 L8 4 L0 8 z')
      arrow.setAttribute('fill', color)
      marker.append(arrow)
      defs.append(marker)
    }
    svg.append(defs)
  }
  A.triggerVisual = (type) => {
    const [icon, tone] = TRIGGER_VISUALS[type] || ['play', 'green']
    return { icon, tone, kind: 'Trigger' }
  }
  A.actionVisual = (type) => {
    const info = PLAYER_ACTION_VISUALS[type] || FRIENDLY_ACTION_VISUALS[type]
    if (info) return { icon: info[0], tone: info[1], kind: 'Action', description: info[2] }
    const logic = LOGIC_ACTION_VISUALS[type] || ['play', 'slate']
    return { icon: logic[0], tone: logic[1], kind: 'Action', description: '' }
  }
  A.controlVisual = (kind) => {
    const [icon, tone, label] = CONTROL_VISUALS[kind] || ['info', 'slate', 'Logic']
    return { icon, tone, kind: label }
  }
  A.customVisual = (kind) => {
    const [icon, tone, label] = CUSTOM_VISUALS[kind] || ['puzzle', 'violet', 'Block']
    return { icon, tone, kind: label }
  }
  A.nodeVisual = (node, isTrigger = false) => {
    if (isTrigger || node.id === 'trigger') return A.triggerVisual(A.editor ? A.editor.trigger.type : 'run')
    if (node.kind === 'action') return A.actionVisual(node.action)
    if (node.kind === 'custom') return { icon: 'puzzle', tone: 'violet', kind: 'Custom' }
    if (['if', 'repeat', 'while', 'toggle'].includes(node.kind)) return A.controlVisual(node.kind)
    return { icon: 'info', tone: 'slate', kind: 'Node' }
  }
  A.triggerGroup = (type) => TRIGGER_GROUP_MAP[type] || 'Nearby events'
  A.playerActionInfo = (type) => {
    const info = PLAYER_ACTION_VISUALS[type]
    return info ? { icon: info[0], tone: info[1], description: info[2] } : { icon: 'play', tone: 'slate', description: '' }
  }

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
    byId('automation-dirty').classList.add('dirty')
  }
  A.markCustomDirty = () => {
    A.customDirty = true
    byId('custom-node-dirty').textContent = 'Unsaved changes'
    byId('custom-node-dirty').classList.add('dirty')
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

  A.restoreAutomationView = (editor) => {
    const view = editor && editor.layout && editor.layout.viewport
    A.automationView = view && [view.x, view.y, view.scale].every(Number.isFinite)
      ? { x: view.x, y: view.y, scale: Math.max(0.45, Math.min(1.6, view.scale)) }
      : { x: 20, y: 64, scale: 1 }
  }

  A.customPorts = (definition, node) => {
    const inputs = []
    const outputs = []
    const flowInputs = []
    const flowOutputs = []
    const add = (list, name, type) => list.push({ handle: `data:${name}`, name, type })
    const flow = (list, branch, name) => list.push({ handle: `flow:${branch}`, name, branch })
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
    } else if (['repeat', 'while', 'toggle'].includes(node.kind)) {
      flow(flowInputs, 'in', 'Run')
      flow(flowOutputs, 'each', 'Each')
      flow(flowOutputs, 'out', 'Next')
    }
    return { inputs, outputs, flowInputs, flowOutputs }
  }

  A.freeSpot = (nodes, x, y) => {
    const overlaps = (nx, ny) => nodes.some((node) => Math.abs((node.x || 0) - nx) < 240 && Math.abs((node.y || 0) - ny) < 180)
    if (!overlaps(x, y)) return { x: Math.round(x), y: Math.round(y) }
    const step = 36
    for (let ring = 1; ring <= 24; ring += 1) {
      const candidates = []
      for (let dx = -ring; dx <= ring; dx += 1) {
        for (let dy = -ring; dy <= ring; dy += 1) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) === ring) candidates.push({ dx, dy })
        }
      }
      candidates.sort((a, b) => (a.dx * a.dx + a.dy * a.dy) - (b.dx * b.dx + b.dy * b.dy))
      for (const { dx, dy } of candidates) {
        const nx = x + dx * step
        const ny = y + dy * step
        if (!overlaps(nx, ny)) return { x: Math.round(nx), y: Math.round(ny) }
      }
    }
    return { x: Math.round(x), y: Math.round(y) }
  }

  A.revealCard = (card, canvasId, view, apply) => {
    if (!card) return
    const cr = card.getBoundingClientRect()
    const cv = byId(canvasId).getBoundingClientRect()
    const margin = 18
    let dx = 0
    let dy = 0
    if (cr.right > cv.right - margin) dx = (cv.right - margin) - cr.right
    if (cr.left + dx < cv.left + margin) dx = (cv.left + margin) - cr.left
    if (cr.bottom > cv.bottom - margin) dy = (cv.bottom - margin) - cr.bottom
    if (cr.top + dy < cv.top + margin) dy = (cv.top + margin) - cr.top
    if (dx || dy) {
      view.x += dx
      view.y += dy
      apply()
    }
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

  A.makeCustomBlock = (key, x = 60, y = 160) => {
    const id = nodeId(key.replace(/[:]/g, '-'))
    if (key.startsWith('action:')) {
      const action = key.slice(7)
      return { id, kind: 'action', x, y, action, config: clone(A.actionSpec(action).defaults) }
    }
    if (key.startsWith('custom:')) {
      const customId = key.slice(7)
      const definition = A.customById(customId)
      const params = {}
      for (const param of (definition && definition.params) || []) if (param.default !== undefined) params[param.name] = param.default
      const used = new Set(((A.customEditor && A.customEditor.graph && A.customEditor.graph.nodes) || []).filter((node) => node.kind === 'custom').map((node) => node.config.variablePrefix))
      let index = used.size + 1
      while (used.has(`custom${index}`)) index += 1
      return { id, kind: 'custom', x, y, customId, config: { params, variablePrefix: `custom${index}` } }
    }
    if (key === 'if') return { id, kind: 'if', x, y, condition: A.defaultCondition(), config: {} }
    if (key === 'repeat') return { id, kind: 'repeat', x, y, config: { count: 2, delayMs: 250 } }
    if (key === 'while') return { id, kind: 'while', x, y, config: { condition: A.defaultCondition(), maxIterations: 100, maxDurationMs: 60000, delayMs: 1000 } }
    if (key === 'toggle') return { id, kind: 'toggle', x, y, config: { maxIterations: 100, maxDurationMs: 60000, delayMs: 1000 } }
    const config = key === 'constant' ? { valueType: 'string', value: '' } : key === 'compare' ? { operator: 'gt' } : {}
    return { id, kind: key, x, y, config }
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
