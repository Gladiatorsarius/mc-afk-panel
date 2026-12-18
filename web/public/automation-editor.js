'use strict'

;(() => {
  const A = window.MCAutomation
  const { byId, makeEl, clone } = A
  const NODE_WIDTH = 216
  let drag = null
  let wire = null
  let pan = null

  function nodePorts(node, isTrigger = false) {
    if (isTrigger || node.id === 'trigger') {
      return { inputs: [], outputs: [{ name: 'Next', branch: '', handle: 'out' }] }
    }
    if (node.kind === 'if') {
      return {
        inputs: [{ name: 'Run', handle: 'in' }],
        outputs: [
          { name: 'True', branch: 'true', handle: 'true' },
          { name: 'False', branch: 'false', handle: 'false' },
          { name: 'Next', branch: '', handle: 'out' }
        ]
      }
    }
    if (['repeat', 'while', 'toggle'].includes(node.kind)) {
      return {
        inputs: [{ name: 'Run', handle: 'in' }],
        outputs: [{ name: 'Each', branch: 'each', handle: 'each' }, { name: 'Next', branch: '', handle: 'out' }]
      }
    }
    return { inputs: [{ name: 'Run', handle: 'in' }], outputs: [{ name: 'Next', branch: '', handle: 'out' }] }
  }

  function nodeRows(node, isTrigger = false) {
    const ports = nodePorts(node, isTrigger)
    return Math.max(ports.inputs.length, ports.outputs.length, 1)
  }

  function nodeHeight(node, isTrigger = false) {
    return 74 + nodeRows(node, isTrigger) * 22
  }

  const TRIGGER_TITLES = {
    chat_message: 'Chat message', threshold: 'Health threshold', entity_nearby: 'Entity nearby',
    post_death_spawn: 'Post-death respawn', dimension_changed: 'Dimension change', action_bar: 'Action bar',
    title_message: 'Title / subtitle', minecraft_time: 'Minecraft time', container_opened: 'Container opened',
    held_item_changed: 'Held item changed', item_collected: 'Item collected', area: 'Area enter/leave',
    interval: 'Interval', sound: 'Nearby sound'
  }

  function triggerSubtitle(type, config = {}) {
    if (type === 'chat_message') return `${config.channel || 'both'} · ${config.matchText ? `${config.matchOperator || 'contains'} ${config.matchText}` : 'any message'}`
    if (type === 'interval') return `${config.intervalMs || 60000} ms`
    if (type === 'threshold') return `${config.metric || 'health'} ${config.comparison || 'below'} ${config.value ?? 10}`
    if (type === 'sound') return `${config.sound || 'any sound'} · ${config.maxDistance || 32} blocks`
    if (type === 'player_joined' || type === 'player_left') return config.player || 'any player'
    if (type === 'item_collected' || type === 'held_item_changed') return config.item || 'any item'
    return type
  }

  function nodeTitle(node) {
    if (node.id === 'trigger') {
      const type = A.editor.trigger.type
      return TRIGGER_TITLES[type] || A.triggerSpec(type).label.replace(/\s*\(.*\)$/, '')
    }
    if (node.kind === 'action') return A.actionSpec(node.action).label
    if (node.kind === 'custom') return (A.customById(node.customId) || { name: 'Missing custom node' }).name
    if (node.kind === 'if') return 'If / else'
    if (node.kind === 'repeat') return 'Repeat (bounded)'
    if (node.kind === 'while') return 'While condition (bounded)'
    return 'Toggle repeat loop (bounded)'
  }

  function nodeSubtitle(node) {
    if (node.id === 'trigger') return triggerSubtitle(A.editor.trigger.type, A.editor.trigger.config)
    if (node.kind === 'action') return A.actionVisual(node.action).description || A.actionSpec(node.action).label
    if (node.kind === 'custom') {
      const definition = A.customById(node.customId)
      if (!definition) return 'Missing custom node'
      return definition.description || `${definition.params.length} param${definition.params.length === 1 ? '' : 's'} · ${definition.returns.length} return${definition.returns.length === 1 ? '' : 's'}`
    }
    if (node.kind === 'if') return A.describeCondition(node.condition)
    if (node.kind === 'while') return `${A.describeCondition(node.config.condition)} · max ${node.config.maxIterations}`
    if (node.kind === 'repeat') return `${node.config.count} iterations · ${node.config.delayMs} ms`
    if (node.kind === 'toggle') return `max ${node.config.maxIterations} · ${node.config.maxDurationMs} ms`
    return ''
  }

  function layoutAutomation() {
    const stored = new Map(((A.editor.layout && A.editor.layout.nodes) || []).map((item) => [item.id, item]))
    const triggerVisual = { id: 'trigger', ref: null, x: 40, y: 35, width: NODE_WIDTH, height: nodeHeight({ id: 'trigger' }, true) }
    const visuals = [triggerVisual]
    const edges = []
    const adders = []
    const byIdMap = new Map(visuals.map((node) => [node.id, node]))
    function sequence(nodes, x, startY, parent) {
      let y = startY
      let previous = parent || null
      for (let index = 0; index < nodes.length; index += 1) {
        const node = nodes[index]
        const height = nodeHeight(node)
        const visual = { id: node.id, ref: node, x, y, width: NODE_WIDTH, height }
        visuals.push(visual)
        byIdMap.set(visual.id, visual)
        if (previous) edges.push({ from: previous.node.id, fromPort: previous.port || 'out', to: node.id, toPort: 'in', label: previous.label || '' })
        adders.push({ list: nodes, index: index + 1, ownerId: node.id, dx: NODE_WIDTH + 10, dy: 64, label: '+', small: true })
        let bottom = y + height
        if (node.kind === 'if') {
          const thenStart = y
          adders.push({ list: node.thenNodes, index: node.thenNodes.length, ownerId: node.id, dx: 265, dy: -30, label: '+ Then', branch: true, tone: 'true' })
          const thenResult = sequence(node.thenNodes, x + 285, thenStart, { node, port: 'true', label: 'true' })
          const elseY = Math.max(y + 100, thenResult.y + 15)
          adders.push({ list: node.elseNodes, index: node.elseNodes.length, ownerId: node.id, dx: 265, dy: (elseY - y) - 30, label: '+ Else', branch: true, tone: 'false' })
          const elseResult = sequence(node.elseNodes, x + 285, elseY, { node, port: 'false', label: 'false' })
          bottom = Math.max(bottom, thenResult.y, elseResult.y)
        } else if (['repeat', 'while', 'toggle'].includes(node.kind)) {
          adders.push({ list: node.body, index: node.body.length, ownerId: node.id, dx: 265, dy: -30, label: '+ Each', branch: true, tone: 'each' })
          const bodyResult = sequence(node.body, x + 285, y, { node, port: 'each', label: 'each' })
          bottom = Math.max(bottom, bodyResult.y)
        }
        y = bottom + 70
        previous = { node, port: 'out' }
      }
      return { y, previous }
    }
    sequence(A.editor.nodes, 40, 225, { node: visuals[0], port: 'out' })
    for (const visual of visuals) {
      const saved = stored.get(visual.id)
      if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
        visual.x = saved.x
        visual.y = saved.y
      }
    }
    for (const adder of adders) {
      const owner = byIdMap.get(adder.ownerId)
      adder.x = owner.x + adder.dx
      adder.y = owner.y + adder.dy
    }
    if (!A.editor.layout || typeof A.editor.layout !== 'object') A.editor.layout = {}
    A.editor.layout.nodes = visuals.map((visual) => ({ id: visual.id, x: Math.round(visual.x), y: Math.round(visual.y) }))
    A.editor.layout.viewport = { x: Math.round(A.automationView.x), y: Math.round(A.automationView.y), scale: Number(A.automationView.scale.toFixed(4)) }
    return { visuals, edges, adders, byIdMap }
  }

  function portPoint(visual, direction, handle) {
    const isTrigger = visual.id === 'trigger'
    const node = isTrigger ? { id: 'trigger' } : visual.ref
    const ports = nodePorts(node, isTrigger)
    const list = direction === 'out' ? ports.outputs : ports.inputs
    let index = list.findIndex((port) => port.handle === handle)
    if (index < 0) index = 0
    return {
      x: visual.x + (direction === 'out' ? visual.width : 0),
      y: visual.y + 76 + index * 22
    }
  }

  function svgPath(from, to) {
    const middle = Math.max(40, Math.abs(to.x - from.x) / 2)
    return `M ${from.x} ${from.y} C ${from.x + middle} ${from.y}, ${to.x - middle} ${to.y}, ${to.x} ${to.y}`
  }

  A.applyAutomationView = () => {
    const view = A.automationView
    const canvas = byId('automation-canvas')
    byId('automation-world').style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`
    byId('automation-zoom-label').textContent = `${Math.round(view.scale * 100)}%`
    canvas.style.backgroundPosition = `${view.x}px ${view.y}px`
    canvas.style.backgroundSize = `${24 * view.scale}px ${24 * view.scale}px`
    if (A.editor) {
      if (!A.editor.layout || typeof A.editor.layout !== 'object') A.editor.layout = {}
      A.editor.layout.viewport = { x: Math.round(view.x), y: Math.round(view.y), scale: Number(view.scale.toFixed(4)) }
    }
  }

  function renderAutomationCanvas() {
    const layout = layoutAutomation()
    const nodesHost = byId('automation-nodes')
    const svg = byId('automation-edges')
    nodesHost.replaceChildren()
    svg.replaceChildren()
    A.addEdgeDefs(svg)
    for (const edge of layout.edges) {
      const fromVisual = layout.byIdMap.get(edge.from)
      const toVisual = layout.byIdMap.get(edge.to)
      if (!fromVisual || !toVisual) continue
      const from = portPoint(fromVisual, 'out', edge.fromPort)
      const to = portPoint(toVisual, 'in', edge.toPort)
      const labelClass = edge.label === 'true' ? ' true' : edge.label === 'false' ? ' false' : edge.label === 'each' ? ' each' : ''
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      path.setAttribute('d', svgPath(from, to))
      path.setAttribute('class', `automation-edge exec${labelClass}`)
      svg.append(path)
      if (edge.label) {
        const tag = document.createElementNS('http://www.w3.org/2000/svg', 'g')
        tag.setAttribute('class', `edge-tag ${edge.label}`)
        const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
        rect.setAttribute('x', from.x + 6)
        rect.setAttribute('y', from.y + 9)
        rect.setAttribute('width', '38')
        rect.setAttribute('height', '18')
        rect.setAttribute('rx', '5')
        const text = document.createElementNS('http://www.w3.org/2000/svg', 'text')
        text.setAttribute('x', from.x + 25)
        text.setAttribute('y', from.y + 22)
        text.setAttribute('text-anchor', 'middle')
        text.textContent = edge.label.charAt(0).toUpperCase() + edge.label.slice(1)
        tag.append(rect, text)
        svg.append(tag)
      }
    }
    if (wire) {
      const temp = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      temp.setAttribute('d', svgPath(wire.from, wire.to))
      temp.setAttribute('class', 'automation-edge exec selected')
      svg.append(temp)
    }
    for (const visual of layout.visuals) {
      const isTrigger = visual.id === 'trigger'
      const node = isTrigger ? { id: 'trigger' } : visual.ref
      const kind = isTrigger ? 'trigger' : node.kind
      const info = A.nodeVisual(node, isTrigger)
      const title = nodeTitle(isTrigger ? { id: 'trigger' } : node)
      const subtitle = nodeSubtitle(isTrigger ? { id: 'trigger' } : node)
      const ports = nodePorts(node, isTrigger)
      const rows = Math.max(ports.inputs.length, ports.outputs.length, 1)
      const dragging = drag && drag.moved && drag.id === visual.id
      const card = makeEl('div', { class: `automation-node node ${kind}${A.selectedNodeId === visual.id ? ' selected' : ''}${dragging ? ' dragging' : ''}`, 'data-node-id': visual.id })
      card.style.left = `${visual.x}px`
      card.style.top = `${visual.y}px`
      card.style.width = `${visual.width}px`
      card.style.height = `${visual.height}px`
      const head = makeEl('div', { class: 'node-head automation-node-head' })
      head.append(A.iconSpan(info.icon, `node-icon tone-${info.tone}`))
      const headText = makeEl('div', { class: 'node-headtext' })
      headText.append(makeEl('span', { class: 'node-kind', text: info.kind }), makeEl('strong', { class: 'node-title', text: title }))
      head.append(headText)
      const sub = makeEl('div', { class: 'node-sub automation-node-subtitle', text: subtitle })
      sub.title = subtitle
      const portHost = makeEl('div', { class: 'node-ports' })
      for (let index = 0; index < rows; index += 1) {
        const row = makeEl('div', { class: 'port-row' })
        const input = ports.inputs[index]
        const output = ports.outputs[index]
        if (input) row.append(makeEl('span', { class: 'port-label in', text: input.name }))
        if (output) row.append(makeEl('span', { class: `port-label out${output.branch ? ` branch-${output.branch}` : ''}`, text: output.name }))
        portHost.append(row)
      }
      card.append(head, sub, portHost)
      ports.inputs.forEach((port, index) => {
        const hover = wire && wire.target && wire.target.node === visual.id && wire.target.handle === port.handle
        const pin = makeEl('span', { class: `port automation-port-dot in exec${wire ? ' compatible' : ''}${hover ? ' wire-hover' : ''}`, 'data-direction': 'in', 'data-node': visual.id, 'data-handle': port.handle })
        pin.style.top = `${76 + index * 22 - 7}px`
        pin.style.left = '-7px'
        pin.title = `Input · ${port.name} (execution)`
        pin.addEventListener('pointerdown', (event) => {
          if (event.button !== 0) return
          const from = portPoint(visual, 'in', port.handle)
          wire = { nodeId: visual.id, handle: port.handle, direction: 'in', from, to: from }
          byId('automation-canvas').classList.add('wire-dragging')
          event.preventDefault(); event.stopPropagation()
        })
        card.append(pin)
      })
      ports.outputs.forEach((port, index) => {
        const pin = makeEl('span', { class: `port automation-port-dot out exec${port.branch ? ` ${port.branch}` : ''}`, 'data-direction': 'out', 'data-node': visual.id, 'data-handle': port.handle })
        pin.style.top = `${76 + index * 22 - 7}px`
        pin.style.right = '-7px'
        pin.title = `Output · ${port.name} (execution)`
        pin.addEventListener('pointerdown', (event) => {
          if (event.button !== 0) return
          const from = portPoint(visual, 'out', port.handle)
          wire = { nodeId: visual.id, handle: port.handle, direction: 'out', from, to: from }
          byId('automation-canvas').classList.add('wire-dragging')
          event.preventDefault(); event.stopPropagation()
        })
        card.append(pin)
      })
      card.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || event.target.closest('.port, button')) return
        const stored = (A.editor.layout.nodes || []).find((item) => item.id === visual.id) || { x: visual.x, y: visual.y }
        drag = { id: visual.id, startX: event.clientX, startY: event.clientY, x: stored.x, y: stored.y, moved: false }
        event.preventDefault()
        if (A.selectedNodeId !== visual.id) {
          A.selectedNodeId = visual.id
          A.renderAutomationEditor()
        }
      })
      nodesHost.append(card)
    }
    for (const adder of layout.adders) {
      const button = makeEl('button', {
        class: adder.branch ? `ghost automation-branch-add node-plus ${adder.tone || ''}` : 'automation-node-add node-plus',
        type: 'button',
        text: adder.label,
        'aria-label': adder.branch ? `Add ${adder.label.replace('+ ', '')} node` : 'Add node after',
        title: adder.branch ? `Add ${adder.label.replace('+ ', '')} node` : 'Add node after'
      })
      button.style.left = `${adder.x}px`
      button.style.top = `${adder.y}px`
      button.addEventListener('click', () => A.openNodePicker({ list: adder.list, index: adder.index }))
      nodesHost.append(button)
    }
    const stats = byId('automation-canvas-stats')
    if (stats) stats.textContent = `${layout.visuals.length} nodes · ${layout.edges.length} execution · 0 data wires`
    A.applyAutomationView()
  }

  function connectAutomationPorts(source, target) {
    if (source.direction !== 'out') return
    const toId = target.dataset.node
    const fromId = source.nodeId
    if (!toId || toId === 'trigger' || toId === fromId) return
    const sourceContext = A.nodeContext(fromId)
    const targetContext = A.nodeContext(toId)
    if (!targetContext) return
    if (sourceContext) {
      let ancestor = sourceContext.parent ? sourceContext.parent.node : null
      while (ancestor) {
        if (ancestor.id === toId) { A.error('A node cannot be moved into its own branch.'); return }
        const parentContext = A.nodeContext(ancestor.id)
        ancestor = parentContext && parentContext.parent ? parentContext.parent.node : null
      }
    }
    let destList
    if (fromId === 'trigger') {
      destList = A.editor.nodes
    } else if (!sourceContext) return
    else if (sourceContext.node.kind === 'if' && (source.handle === 'true' || source.handle === 'false')) {
      destList = source.handle === 'true' ? sourceContext.node.thenNodes : sourceContext.node.elseNodes
    } else if (['repeat', 'while', 'toggle'].includes(sourceContext.node.kind) && source.handle === 'each') {
      destList = sourceContext.node.body
    } else {
      destList = sourceContext.list
    }
    targetContext.list.splice(targetContext.index, 1)
    let insertIndex
    if (fromId === 'trigger') insertIndex = 0
    else {
      const freshSource = A.nodeContext(fromId)
      if (!freshSource) { targetContext.list.splice(Math.min(targetContext.index, targetContext.list.length), 0, targetContext.node); return }
      if (destList === freshSource.list) insertIndex = freshSource.index + 1
      else {
        // Branch lists belong to the source node itself; append after any existing branch nodes.
        insertIndex = destList.length
      }
    }
    destList.splice(Math.min(insertIndex, destList.length), 0, targetContext.node)
    A.selectedNodeId = toId
    A.markDirty()
    A.renderAutomationEditor()
    A.revealAutomationNode(toId)
  }

  function fieldRow(labelText, input) {
    return makeEl('div', { class: 'config-field' }, [makeEl('label', { text: labelText }), input])
  }

  function input(value, onInput, type = 'text') {
    const result = makeEl('input', { type })
    result.value = value === undefined || value === null ? '' : value
    result.addEventListener('input', () => onInput(result.value))
    return result
  }

  function renderOperand(operand, row, rerender, markDirty) {
    const wrap = makeEl('span', { class: 'operand-editor' })
    const source = makeEl('select', { 'aria-label': 'Comparison value source' })
    for (const value of ['constant', 'saved', 'run', 'trigger', 'bot']) source.append(makeEl('option', { value, text: value }))
    source.value = operand.source
    source.addEventListener('change', () => {
      const replacement = { source: source.value }
      if (source.value === 'constant') replacement.value = ''
      if (source.value === 'saved' || source.value === 'run') replacement.name = 'name'
      if (source.value === 'trigger') replacement.path = 'text'
      if (source.value === 'bot') replacement.path = 'health'
      row.right = replacement
      markDirty()
      rerender()
    })
    wrap.append(source)
    if (operand.source === 'constant') {
      const type = makeEl('select', { 'aria-label': 'Comparison constant type' })
      for (const value of ['string', 'number', 'boolean']) type.append(makeEl('option', { value, text: value }))
      type.value = typeof operand.value
      type.addEventListener('change', () => {
        operand.value = type.value === 'number' ? 0 : type.value === 'boolean' ? false : ''
        markDirty(); rerender()
      })
      wrap.append(type)
      if (typeof operand.value === 'boolean') {
        const bool = makeEl('select', { 'aria-label': 'Comparison boolean value' })
        bool.append(makeEl('option', { value: 'true', text: 'true' }), makeEl('option', { value: 'false', text: 'false' }))
        bool.value = String(operand.value)
        bool.addEventListener('change', () => { operand.value = bool.value === 'true'; markDirty() })
        wrap.append(bool)
      } else {
        wrap.append(input(operand.value, (value) => { operand.value = typeof operand.value === 'number' ? Number(value) : value; markDirty() }, typeof operand.value === 'number' ? 'number' : 'text'))
      }
    } else if (operand.source === 'saved' || operand.source === 'run') {
      wrap.append(input(operand.name, (value) => { operand.name = value; markDirty() }))
    } else if (operand.source === 'trigger') {
      wrap.append(input(operand.path, (value) => { operand.path = value; markDirty() }))
    } else if (operand.source === 'bot') {
      const select = makeEl('select', { 'aria-label': 'Comparison bot value' })
      for (const item of A.catalog.botOperands) select.append(makeEl('option', { value: item.path, text: item.label }))
      select.value = operand.path
      select.addEventListener('change', () => {
        operand.path = select.value
        const spec = A.catalog.botOperands.find((item) => item.path === operand.path)
        if (spec.item) operand.item = operand.item || 'stone'
        else delete operand.item
        markDirty(); rerender()
      })
      wrap.append(select)
      const spec = A.catalog.botOperands.find((item) => item.path === operand.path)
      if (spec && spec.item) wrap.append(input(operand.item || 'stone', (value) => { operand.item = value; markDirty() }))
    }
    return wrap
  }

  function conditionHint(type) {
    if (type === 'number') return '+ −  > < ='
    if (type === 'boolean') return 'true / false'
    return 'contains  ='
  }

  function renderConditionBlock(row, index, condition, rerender, markDirty) {
    const block = A.conditionBlockForRow(row)
    const type = A.conditionValueType(row)
    const card = makeEl('div', { class: `cond-block ${type}`, 'data-condition-index': index })
    const head = makeEl('div', { class: 'cond-block-head' }, [
      makeEl('strong', { class: 'cond-block-name', text: block.label }),
      makeEl('span', { class: 'cond-block-hint', text: conditionHint(type) })
    ])
    const remove = makeEl('button', { class: 'icon-btn danger', type: 'button', text: '×', 'aria-label': `Remove ${block.label} condition` })
    remove.disabled = condition.rows.length === 1
    remove.addEventListener('click', () => {
      condition.rows.splice(index, 1)
      condition.connectors.splice(Math.max(0, index - 1), 1)
      A.normalizeCondition(condition)
      markDirty(); rerender()
    })
    head.append(remove)
    card.append(head)
    const body = makeEl('div', { class: 'cond-block-body' })
    if (block.customPath) {
      const path = input(row.left.path, (value) => { row.left.path = value; markDirty() })
      path.classList.add('cond-path')
      body.append(path)
    }
    if (block.item) body.append(input(row.left.item || 'stone', (value) => { row.left.item = value; markDirty() }))
    if (block.source === 'saved' || block.source === 'run') {
      const name = input(row.left.name, (value) => { row.left.name = value; markDirty() })
      name.classList.add('cond-name')
      body.append(name)
    }
    if (block.source === 'constant') {
      const constantType = makeEl('select', { 'aria-label': 'Constant type' })
      for (const value of ['string', 'number', 'boolean']) constantType.append(makeEl('option', { value, text: value }))
      constantType.value = typeof row.left.value
      constantType.addEventListener('change', () => {
        row.left.value = constantType.value === 'number' ? 0 : constantType.value === 'boolean' ? false : ''
        row.operator = constantType.value === 'boolean' ? 'isTrue' : 'eq'
        if (constantType.value === 'boolean') delete row.right
        else if (!row.right) row.right = { source: 'constant', value: '' }
        markDirty(); rerender()
      })
      body.append(constantType)
      if (typeof row.left.value === 'boolean') {
        const bool = makeEl('select', { 'aria-label': 'Constant boolean value' })
        bool.append(makeEl('option', { value: 'true', text: 'true' }), makeEl('option', { value: 'false', text: 'false' }))
        bool.value = String(row.left.value)
        bool.addEventListener('change', () => { row.left.value = bool.value === 'true'; markDirty() })
        body.append(bool)
      } else {
        body.append(input(row.left.value, (value) => { row.left.value = typeof row.left.value === 'number' ? Number(value) : value; markDirty() }, typeof row.left.value === 'number' ? 'number' : 'text'))
      }
    }
    if (block.math) {
      const math = makeEl('select', { 'aria-label': 'Math operator' })
      math.append(makeEl('option', { value: '', text: 'none' }), makeEl('option', { value: 'add', text: '+' }), makeEl('option', { value: 'subtract', text: '−' }))
      math.value = row.left.math ? row.left.math.operator : ''
      math.addEventListener('change', () => {
        if (math.value) row.left.math = { operator: math.value, value: row.left.math ? row.left.math.value : 1 }
        else delete row.left.math
        markDirty(); rerender()
      })
      body.append(math)
      if (row.left.math) body.append(input(row.left.math.value, (value) => { row.left.math.value = Number(value); markDirty() }, 'number'))
    }
    const operator = makeEl('select', { class: 'cond-op', 'aria-label': 'Comparison operator' })
    for (const [value, label] of A.conditionOperators(type)) operator.append(makeEl('option', { value, text: label }))
    if (!A.conditionOperators(type).some(([value]) => value === row.operator)) operator.append(makeEl('option', { value: row.operator, text: row.operator }))
    operator.value = row.operator
    operator.addEventListener('change', () => {
      row.operator = operator.value
      if (['isTrue', 'isFalse'].includes(row.operator)) delete row.right
      else if (!row.right) row.right = { source: 'constant', value: type === 'number' ? 0 : '' }
      markDirty(); rerender()
    })
    body.append(operator)
    if (row.right) body.append(renderOperand(row.right, row, rerender, markDirty))
    card.append(body)
    return card
  }

  function renderConditionPalette(condition, rerender, markDirty) {
    const wrap = makeEl('div', { class: 'cond-palette' })
    wrap.append(makeEl('div', { class: 'cond-palette-head' }, [makeEl('strong', { text: 'Conditions palette' }), makeEl('span', { text: 'Click or drag a block into the expression' })]))
    const groupsHost = makeEl('div', { class: 'cond-groups' })
    const groups = new Map()
    for (const block of A.catalog.conditionBlocks) {
      if (!groups.has(block.group)) groups.set(block.group, [])
      groups.get(block.group).push(block)
    }
    for (const [group, blocks] of groups) {
      const section = makeEl('div', { class: 'cond-group' })
      section.append(makeEl('div', { class: 'cond-group-title', text: group }))
      const tiles = makeEl('div', { class: 'cond-tiles' })
      for (const block of blocks) {
        const tile = makeEl('button', { class: `cond-tile ${block.valueType}`, type: 'button', draggable: 'true', 'data-condition-block': block.id, title: block.label })
        tile.append(makeEl('span', { text: block.label }), makeEl('span', { class: 'cond-tile-hint', text: conditionHint(block.valueType) }))
        tile.addEventListener('click', () => {
          if (condition.rows.length >= 20) return
          condition.connectors.push(condition.next)
          condition.rows.push(A.newConditionRow(block.id))
          A.normalizeCondition(condition)
          markDirty(); rerender()
        })
        tile.addEventListener('dragstart', (event) => event.dataTransfer.setData('text/plain', block.id))
        tiles.append(tile)
      }
      section.append(tiles)
      groupsHost.append(section)
    }
    wrap.append(groupsHost)
    return wrap
  }

  A.renderConditionEditor = (condition, options = {}) => {
    const rerender = options.rerender || A.renderAutomationEditor
    const markDirty = options.markDirty || A.markDirty
    A.normalizeCondition(condition)
    const wrap = makeEl('div', { class: 'inspector-section condition-editor' })
    wrap.append(makeEl('div', { class: 'inspector-title' }, [makeEl('span', { text: 'Condition expression' }), makeEl('span', { class: 'badge', text: 'one Boolean result' })]))
    wrap.append(renderConditionPalette(condition, rerender, markDirty))
    const board = makeEl('div', { class: 'cond-board' })
    board.addEventListener('dragover', (event) => { event.preventDefault(); board.classList.add('cond-over') })
    board.addEventListener('dragleave', () => board.classList.remove('cond-over'))
    board.addEventListener('drop', (event) => {
      event.preventDefault()
      board.classList.remove('cond-over')
      const id = event.dataTransfer.getData('text/plain')
      if (!A.conditionBlock(id) || condition.rows.length >= 20) return
      condition.connectors.push(condition.next)
      condition.rows.push(A.newConditionRow(id))
      A.normalizeCondition(condition)
      markDirty(); rerender()
    })
    board.append(makeEl('div', { class: 'cond-board-head' }, [makeEl('span', { text: 'Snapped blocks' }), makeEl('span', { text: 'evaluated left to right' })]))
    condition.rows.forEach((row, index) => {
      if (index > 0) {
        const connector = makeEl('button', { class: `cond-connector ${condition.connectors[index - 1] === 'or' ? 'or' : ''}`, type: 'button', text: condition.connectors[index - 1].toUpperCase(), 'data-connector': index - 1 })
        connector.addEventListener('click', () => {
          condition.connectors[index - 1] = condition.connectors[index - 1] === 'or' ? 'and' : 'or'
          markDirty(); rerender()
        })
        board.append(connector)
      }
      board.append(renderConditionBlock(row, index, condition, rerender, markDirty))
    })
    const tail = makeEl('div', { class: 'cond-tail' })
    const next = makeEl('button', { class: `cond-connector ${condition.next === 'or' ? 'or' : ''}`, type: 'button', text: condition.next.toUpperCase(), 'aria-label': 'Connector for next condition' })
    next.addEventListener('click', () => { condition.next = condition.next === 'or' ? 'and' : 'or'; markDirty(); rerender() })
    tail.append(next, makeEl('span', { class: 'muted small', text: 'for next snapped block' }))
    board.append(tail, makeEl('div', { class: 'cond-result' }, [makeEl('span', { text: 'Boolean result → branch decision' }), makeEl('span', { class: 'type-boolean', text: 'boolean' })]))
    wrap.append(board)
    return wrap
  }

  A.renderCustomInspector = (node, options = {}) => {
    const markDirty = options.markDirty || A.markDirty
    const definition = A.customById(node.customId)
    const section = makeEl('div', { class: 'inspector-section' })
    section.append(makeEl('div', { class: 'inspector-title', text: 'Custom node parameters' }))
    if (!definition) {
      section.append(makeEl('p', { class: 'error', text: 'This custom node no longer exists. Remove it before saving.' }))
      return section
    }
    section.append(makeEl('p', { class: 'muted small', text: definition.description || definition.name }))
    for (const param of definition.params) {
      let control
      if (param.type === 'boolean') {
        control = makeEl('select')
        control.append(makeEl('option', { value: 'true', text: 'true' }), makeEl('option', { value: 'false', text: 'false' }))
        control.value = String(node.config.params[param.name])
        control.addEventListener('change', () => { node.config.params[param.name] = control.value === 'true'; markDirty() })
      } else {
        control = input(node.config.params[param.name], (value) => {
          node.config.params[param.name] = param.type === 'number' && value !== '' && !value.includes('{') ? Number(value) : value
          markDirty()
        })
      }
      section.append(fieldRow(`${param.name} · ${param.type}${param.required ? ' · required' : ''}`, control))
    }
    section.append(fieldRow('Run-local result prefix', input(node.config.variablePrefix, (value) => { node.config.variablePrefix = value; markDirty() })))
    section.append(makeEl('p', { class: 'inspector-note', text: (definition.returns || []).map((result) => `{run.${node.config.variablePrefix}_${result.name}} · ${result.type}`).join('\n') || 'This node has no returned values.' }))
    if (options.onOpen !== false) {
      const edit = makeEl('button', { class: 'ghost', type: 'button', text: 'Open custom node workspace' })
      edit.addEventListener('click', () => {
        if (options.onOpen) options.onOpen(definition)
        else {
          A.selectCustomNode(definition.id)
          showPanel('custom')
          A.fitCustomView()
        }
      })
      section.append(edit)
    }
    return section
  }

  function renderAutomationInspector() {
    const inspector = byId('automation-inspector')
    if (A.selectedNodeId === 'trigger') {
      const spec = A.triggerSpec(A.editor.trigger.type)
      const add = makeEl('button', { class: 'ghost', type: 'button', text: 'Add node' })
      add.addEventListener('click', () => A.openNodePicker({ list: A.editor.nodes, index: A.editor.nodes.length }))
      const body = A.inspectorShell(inspector, {
        kicker: 'Trigger',
        visual: A.triggerVisual(A.editor.trigger.type),
        title: spec.label,
        subtitle: 'Trigger',
        footer: [add]
      })
      const section = makeEl('div', { class: 'inspector-section' })
      section.append(makeEl('div', { class: 'inspector-title', text: 'Trigger settings' }))
      const select = makeEl('select', { 'aria-label': 'Automation trigger' })
      for (const item of A.catalog.triggers) select.append(makeEl('option', { value: item.type, text: item.label }))
      select.value = A.editor.trigger.type
      select.addEventListener('change', () => {
        const next = A.triggerSpec(select.value)
        A.editor.trigger = { type: next.type, config: clone(next.defaults) }
        A.markDirty(); A.renderAutomationEditor()
      })
      section.append(fieldRow('Trigger type', select), A.coverage(spec), A.configFields(spec, A.editor.trigger.config, A.renderAutomationEditor, A.markDirty))
      body.append(section)
      return
    }
    const context = A.nodeContext(A.selectedNodeId)
    if (!context) {
      inspector.replaceChildren(makeEl('div', { class: 'inspector-empty' }, [
        A.iconSpan('inspect', 'empty-icon'),
        makeEl('h2', { text: 'Nothing selected' }),
        makeEl('p', { text: 'Select a node to edit its fields, condition blocks, or loop timing.' })
      ]))
      return
    }
    const node = context.node
    const buttons = []
    for (const [label, direction] of [['Move up', -1], ['Move down', 1]]) {
      const button = makeEl('button', { class: 'ghost', type: 'button', text: label })
      button.disabled = direction === -1 ? context.index === 0 : context.index === context.list.length - 1
      button.addEventListener('click', () => A.moveAutomationNode(node.id, direction))
      buttons.push(button)
    }
    const remove = makeEl('button', { class: 'danger', type: 'button', text: 'Remove node' })
    remove.addEventListener('click', () => A.removeAutomationNode(node.id))
    buttons.push(remove)
    const body = A.inspectorShell(inspector, {
      kicker: A.nodeVisual(node).kind,
      visual: A.nodeVisual(node),
      title: nodeTitle(node),
      subtitle: nodeSubtitle(node),
      footer: buttons
    })
    if (node.kind === 'action') {
      const spec = A.actionSpec(node.action)
      const section = makeEl('div', { class: 'inspector-section' })
      section.append(makeEl('div', { class: 'inspector-title', text: 'Action settings' }), A.coverage(spec), A.configFields(spec, node.config, A.renderAutomationEditor, A.markDirty))
      if (!(spec.fields || []).length) section.append(makeEl('p', { class: 'inspector-note', text: 'This player control has no extra settings. Wire its execution output to the next action.' }))
      body.append(section)
    } else if (node.kind === 'custom') {
      body.append(A.renderCustomInspector(node))
    } else if (node.kind === 'if') {
      body.append(A.renderConditionEditor(node.condition))
      body.append(makeEl('p', { class: 'inspector-note', text: 'Use + Then and + Else on the canvas, or drag a branch port onto a node, to move commands into either branch.' }))
    } else {
      if (node.kind === 'while') body.append(A.renderConditionEditor(node.config.condition))
      const fields = node.kind === 'repeat'
        ? [{ key: 'count', label: 'Iteration count', type: 'number', min: 1, max: 1000, required: true }, { key: 'delayMs', label: 'Delay between iterations (minimum 250 ms)', type: 'number', min: 250, max: 60000, required: true }]
        : [{ key: 'maxIterations', label: 'Iteration limit', type: 'number', min: 1, max: 1000, required: true }, { key: 'maxDurationMs', label: 'Maximum duration (ms)', type: 'number', min: 10, max: 3600000, required: true }, { key: 'delayMs', label: 'Delay between iterations (minimum 250 ms)', type: 'number', min: 250, max: 60000, required: true }]
      const section = makeEl('div', { class: 'inspector-section' })
      section.append(makeEl('div', { class: 'inspector-title', text: 'Loop settings' }), A.configFields({ fields }, node.config, A.renderAutomationEditor, A.markDirty), makeEl('p', { class: 'inspector-note', text: 'Use + Each on the canvas to build the loop body.' }))
      body.append(section)
    }
  }

  A.renderAutomationEditor = () => {
    if (!A.editor || !A.catalog) return
    byId('automation-name').value = A.editor.name
    const badge = byId('automation-revision')
    if (A.selectedAutomationId) {
      badge.className = 'badge ok'
      badge.replaceChildren(makeEl('span', { class: 'status-dot online' }), document.createTextNode('Active'))
    } else {
      badge.className = 'badge'
      badge.textContent = 'Draft'
    }
    byId('automation-delete').hidden = !A.selectedAutomationId
    const dirty = byId('automation-dirty')
    dirty.textContent = A.editorDirty ? 'Unsaved changes' : A.selectedAutomationId ? 'Saved' : 'New automation'
    dirty.classList.toggle('dirty', A.editorDirty)
    const attached = A.bots.reduce((sum, bot) => sum + (bot.automationAttachments || []).filter((item) => item.automationId === A.selectedAutomationId).length, 0)
    const revision = A.selectedAutomationId ? `rev ${(A.automationById(A.selectedAutomationId) || {}).revision || 1} · ` : ''
    byId('automation-meta').textContent = `${revision}${attached} bot${attached === 1 ? '' : 's'} attached`
    renderAutomationCanvas()
    renderAutomationInspector()
  }

  A.revealAutomationNode = (id) => {
    const card = byId('automation-nodes').querySelector(`[data-node-id="${CSS.escape(id)}"]`)
    A.revealCard(card, 'automation-canvas', A.automationView, A.applyAutomationView)
  }

  byId('automation-zoom-in').addEventListener('click', () => { A.automationView.scale = Math.min(1.6, A.automationView.scale + 0.1); A.applyAutomationView() })
  byId('automation-zoom-out').addEventListener('click', () => { A.automationView.scale = Math.max(0.45, A.automationView.scale - 0.1); A.applyAutomationView() })
  A.fitAutomationView = () => {
    const layout = layoutAutomation()
    const rect = byId('automation-canvas').getBoundingClientRect()
    if (!rect.width || !rect.height || !layout.visuals.length) return
    const minX = Math.min(...layout.visuals.map((visual) => visual.x))
    const minY = Math.min(...layout.visuals.map((visual) => visual.y))
    const maxX = Math.max(...layout.visuals.map((visual) => visual.x + visual.width))
    const maxY = Math.max(...layout.visuals.map((visual) => visual.y + visual.height))
    const width = Math.max(1, maxX - minX)
    const height = Math.max(1, maxY - minY)
    const scale = Math.max(0.42, Math.min(1.15, (rect.width - 72) / width, (rect.height - 104) / height))
    A.automationView = {
      x: (rect.width - width * scale) / 2 - minX * scale,
      y: (rect.height - height * scale) / 2 - minY * scale + 6,
      scale
    }
    A.applyAutomationView()
  }
  byId('automation-fit').addEventListener('click', A.fitAutomationView)

  byId('automation-canvas').addEventListener('pointerdown', (event) => {
    if (event.target.closest('.automation-node, button, .run-panel')) return
    if (A.selectedNodeId !== null) {
      A.selectedNodeId = null
      renderAutomationCanvas()
      renderAutomationInspector()
    }
    pan = { x: event.clientX, y: event.clientY, viewX: A.automationView.x, viewY: A.automationView.y }
    byId('automation-canvas').classList.add('panning')
  })
  byId('automation-canvas').addEventListener('pointermove', (event) => {
    if (!pan) return
    A.automationView.x = pan.viewX + event.clientX - pan.x
    A.automationView.y = pan.viewY + event.clientY - pan.y
    A.applyAutomationView()
  })
  byId('automation-canvas').addEventListener('pointerup', () => { pan = null; byId('automation-canvas').classList.remove('panning') })
  byId('automation-canvas').addEventListener('pointercancel', () => { pan = null; byId('automation-canvas').classList.remove('panning') })
  byId('automation-canvas').addEventListener('dblclick', (event) => {
    if (event.target.closest('.automation-node, button, .run-panel')) return
    A.openNodePicker({ list: A.editor.nodes, index: A.editor.nodes.length })
  })
  byId('automation-canvas').addEventListener('wheel', (event) => {
    event.preventDefault()
    const view = A.automationView
    const rect = byId('automation-canvas').getBoundingClientRect()
    const px = (event.clientX - rect.left - view.x) / view.scale
    const py = (event.clientY - rect.top - view.y) / view.scale
    const scale = Math.max(0.45, Math.min(1.6, view.scale * Math.exp(-event.deltaY * 0.0015)))
    view.x = event.clientX - rect.left - px * scale
    view.y = event.clientY - rect.top - py * scale
    view.scale = scale
    A.applyAutomationView()
  }, { passive: false })

  document.addEventListener('pointermove', (event) => {
    if (byId('panel-automations').hidden) return
    if (drag) {
      const scale = A.automationView.scale || 1
      const dx = (event.clientX - drag.startX) / scale
      const dy = (event.clientY - drag.startY) / scale
      if (Math.abs(dx) + Math.abs(dy) > 2) drag.moved = true
      if (drag.moved) {
        const item = (A.editor.layout.nodes || []).find((node) => node.id === drag.id)
        if (item) {
          item.x = Math.round(drag.x + dx)
          item.y = Math.round(drag.y + dy)
        }
        if (!drag.dirty) { drag.dirty = true; A.markDirty() }
        renderAutomationCanvas()
      }
    }
    if (wire) {
      const rect = byId('automation-canvas').getBoundingClientRect()
      wire.to = {
        x: (event.clientX - rect.left - A.automationView.x) / A.automationView.scale,
        y: (event.clientY - rect.top - A.automationView.y) / A.automationView.scale
      }
      const hovered = document.elementFromPoint(event.clientX, event.clientY)
      const target = hovered && hovered.closest ? hovered.closest('.automation-port-dot[data-direction="in"]') : null
      wire.target = target ? { node: target.dataset.node, handle: target.dataset.handle } : null
      renderAutomationCanvas()
    }
  })
  document.addEventListener('pointerup', (event) => {
    if (drag) {
      const moved = drag.moved
      drag = null
      if (moved) {
        A.markDirty()
        A.renderAutomationEditor()
      }
    }
    if (wire) {
      const current = wire
      wire = null
      byId('automation-canvas').classList.remove('wire-dragging')
      const hovered = document.elementFromPoint(event.clientX, event.clientY)
      const target = hovered && hovered.closest ? hovered.closest('.automation-port-dot[data-direction="in"]') : null
      if (target) connectAutomationPorts(current, target)
      else renderAutomationCanvas()
    }
  })

  document.addEventListener('keydown', (event) => {
    if (byId('panel-automations').hidden) return
    if (!byId('node-picker').hidden || !byId('custom-settings-modal').hidden) return
    if (event.target.closest && event.target.closest('input, textarea, select, [contenteditable="true"]')) return
    if (event.key === 'n' || event.key === 'N') {
      event.preventDefault()
      A.openNodePicker({ list: A.editor.nodes, index: A.editor.nodes.length })
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && A.selectedNodeId && A.selectedNodeId !== 'trigger') {
      event.preventDefault()
      A.removeAutomationNode(A.selectedNodeId)
    }
  })
})()
