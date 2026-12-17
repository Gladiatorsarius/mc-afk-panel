'use strict'

;(() => {
  const A = window.MCAutomation
  const { byId, makeEl, clone } = A
  const NODE_WIDTH = 216
  const NODE_HEIGHT = 112

  function nodeTitle(node) {
    if (node.id === 'trigger') return A.triggerSpec(A.editor.trigger.type).label
    if (node.kind === 'action') return A.actionSpec(node.action).label
    if (node.kind === 'custom') return (A.customById(node.customId) || { name: 'Missing custom node' }).name
    if (node.kind === 'if') return 'If / else'
    if (node.kind === 'repeat') return 'Repeat (bounded)'
    if (node.kind === 'while') return 'While condition (bounded)'
    return 'Toggle repeat loop (bounded)'
  }

  function nodeSubtitle(node) {
    if (node.id === 'trigger') return A.editor.trigger.type
    if (node.kind === 'action') return node.action
    if (node.kind === 'custom') return `${node.customId} → {run.${node.config.variablePrefix}_*}`
    if (node.kind === 'if') return A.describeCondition(node.condition)
    if (node.kind === 'while') return `${A.describeCondition(node.config.condition)} · max ${node.config.maxIterations}`
    if (node.kind === 'repeat') return `${node.config.count} iterations · ${node.config.delayMs} ms`
    if (node.kind === 'toggle') return `max ${node.config.maxIterations} · ${node.config.maxDurationMs} ms`
    return ''
  }

  function layoutAutomation() {
    const visuals = [{ id: 'trigger', ref: null, x: 40, y: 35, width: NODE_WIDTH, height: NODE_HEIGHT }]
    const edges = []
    const adders = []
    const byIdMap = new Map(visuals.map((node) => [node.id, node]))
    function sequence(nodes, x, startY, parent) {
      let y = startY
      let previous = parent || null
      for (let index = 0; index < nodes.length; index += 1) {
        const node = nodes[index]
        const visual = { id: node.id, ref: node, x, y, width: NODE_WIDTH, height: NODE_HEIGHT }
        visuals.push(visual)
        byIdMap.set(visual.id, visual)
        if (previous) edges.push({ from: previous.node.id, fromPort: previous.port || 'out', to: node.id, label: previous.label || '' })
        adders.push({ list: nodes, index: index + 1, x: x + 184, y: y + 100, label: '＋', small: true })
        let bottom = y + NODE_HEIGHT
        if (node.kind === 'if') {
          const thenStart = y
          adders.push({ list: node.thenNodes, index: node.thenNodes.length, x: x + 265, y: thenStart - 30, label: '＋ Then', branch: true })
          const thenResult = sequence(node.thenNodes, x + 285, thenStart, { node, port: 'true', label: 'true' })
          const elseY = Math.max(y + 100, thenResult.y + 15)
          adders.push({ list: node.elseNodes, index: node.elseNodes.length, x: x + 265, y: elseY - 30, label: '＋ Else', branch: true })
          const elseResult = sequence(node.elseNodes, x + 285, elseY, { node, port: 'false', label: 'false' })
          bottom = Math.max(bottom, thenResult.y, elseResult.y)
        } else if (['repeat', 'while', 'toggle'].includes(node.kind)) {
          adders.push({ list: node.body, index: node.body.length, x: x + 265, y: y - 30, label: '＋ Each', branch: true })
          const bodyResult = sequence(node.body, x + 285, y, { node, port: 'each', label: 'each' })
          bottom = Math.max(bottom, bodyResult.y)
        }
        y = bottom + 70
        previous = { node, port: 'out' }
      }
      return { y, previous }
    }
    sequence(A.editor.nodes, 40, 225, { node: visuals[0], port: 'out' })
    return { visuals, edges, adders, byIdMap }
  }

  function automationPoint(visual, target) {
    if (target) return { x: visual.x + NODE_WIDTH / 2, y: visual.y }
    return { x: visual.x + NODE_WIDTH / 2, y: visual.y + NODE_HEIGHT }
  }

  function svgPath(from, to) {
    const middle = Math.max(35, Math.abs(to.y - from.y) / 2)
    return `M ${from.x} ${from.y} C ${from.x} ${from.y + middle}, ${to.x} ${to.y - middle}, ${to.x} ${to.y}`
  }

  A.applyAutomationView = () => {
    const view = A.automationView
    byId('automation-world').style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`
    byId('automation-zoom-label').textContent = `${Math.round(view.scale * 100)}%`
  }

  function renderAutomationCanvas(layout) {
    const nodesHost = byId('automation-nodes')
    const svg = byId('automation-edges')
    nodesHost.replaceChildren()
    svg.replaceChildren()
    for (const edge of layout.edges) {
      const fromVisual = layout.byIdMap.get(edge.from)
      const toVisual = layout.byIdMap.get(edge.to)
      if (!fromVisual || !toVisual) continue
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      path.setAttribute('d', svgPath(automationPoint(fromVisual, false), automationPoint(toVisual, true)))
      path.setAttribute('class', 'automation-edge')
      svg.append(path)
      if (edge.label) {
        const text = document.createElementNS('http://www.w3.org/2000/svg', 'text')
        const point = automationPoint(fromVisual, false)
        text.setAttribute('x', point.x + 8)
        text.setAttribute('y', point.y + 16)
        text.setAttribute('fill', '#9aa3ad')
        text.setAttribute('font-size', '10')
        text.textContent = edge.label
        svg.append(text)
      }
    }
    for (const visual of layout.visuals) {
      const node = visual.ref
      const kind = visual.id === 'trigger' ? 'trigger' : node.kind
      const card = makeEl('div', { class: `automation-node ${kind}${A.selectedNodeId === visual.id ? ' selected' : ''}`, 'data-node-id': visual.id })
      card.style.left = `${visual.x}px`
      card.style.top = `${visual.y}px`
      const head = makeEl('div', { class: 'automation-node-head' }, [
        makeEl('strong', { text: nodeTitle(visual.id === 'trigger' ? { id: 'trigger' } : node) }),
        makeEl('button', { class: 'ghost small-button', type: 'button', text: '＋', 'aria-label': visual.id === 'trigger' ? 'Add first node' : `Add after ${nodeTitle(node)}` })
      ])
      head.querySelector('button').addEventListener('click', (event) => {
        event.stopPropagation()
        if (visual.id === 'trigger') A.openNodePicker({ list: A.editor.nodes, index: 0 })
        else {
          const context = A.nodeContext(node.id)
          A.openNodePicker({ list: context.list, index: context.index + 1 })
        }
      })
      card.append(head, makeEl('div', { class: 'automation-node-kind', text: kind }), makeEl('div', { class: 'automation-node-subtitle', text: nodeSubtitle(visual.id === 'trigger' ? { id: 'trigger' } : node) }))
      card.addEventListener('click', () => {
        A.selectedNodeId = visual.id
        A.renderAutomationEditor()
      })
      nodesHost.append(card)
    }
    for (const adder of layout.adders) {
      const button = makeEl('button', { class: adder.branch ? 'ghost automation-branch-add' : 'automation-node-add', type: 'button', text: adder.label })
      button.style.left = `${adder.x}px`
      button.style.top = `${adder.y}px`
      button.addEventListener('click', () => A.openNodePicker({ list: adder.list, index: adder.index }))
      nodesHost.append(button)
    }
    A.applyAutomationView()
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

  function renderOperand(operand, row, rerender) {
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
      A.markDirty()
      rerender()
    })
    wrap.append(source)
    if (operand.source === 'constant') {
      const type = makeEl('select', { 'aria-label': 'Comparison constant type' })
      for (const value of ['string', 'number', 'boolean']) type.append(makeEl('option', { value, text: value }))
      type.value = typeof operand.value
      type.addEventListener('change', () => {
        operand.value = type.value === 'number' ? 0 : type.value === 'boolean' ? false : ''
        A.markDirty(); rerender()
      })
      wrap.append(type)
      if (typeof operand.value === 'boolean') {
        const bool = makeEl('select', { 'aria-label': 'Comparison boolean value' })
        bool.append(makeEl('option', { value: 'true', text: 'true' }), makeEl('option', { value: 'false', text: 'false' }))
        bool.value = String(operand.value)
        bool.addEventListener('change', () => { operand.value = bool.value === 'true'; A.markDirty() })
        wrap.append(bool)
      } else {
        wrap.append(input(operand.value, (value) => { operand.value = typeof operand.value === 'number' ? Number(value) : value; A.markDirty() }, typeof operand.value === 'number' ? 'number' : 'text'))
      }
    } else if (operand.source === 'saved' || operand.source === 'run') {
      wrap.append(input(operand.name, (value) => { operand.name = value; A.markDirty() }))
    } else if (operand.source === 'trigger') {
      wrap.append(input(operand.path, (value) => { operand.path = value; A.markDirty() }))
    } else if (operand.source === 'bot') {
      const select = makeEl('select', { 'aria-label': 'Comparison bot value' })
      for (const item of A.catalog.botOperands) select.append(makeEl('option', { value: item.path, text: item.label }))
      select.value = operand.path
      select.addEventListener('change', () => {
        operand.path = select.value
        const spec = A.catalog.botOperands.find((item) => item.path === operand.path)
        if (spec.item) operand.item = operand.item || 'stone'
        else delete operand.item
        A.markDirty(); rerender()
      })
      wrap.append(select)
      const spec = A.catalog.botOperands.find((item) => item.path === operand.path)
      if (spec && spec.item) wrap.append(input(operand.item || 'stone', (value) => { operand.item = value; A.markDirty() }))
    }
    return wrap
  }

  function renderConditionBlock(row, index, condition, rerender) {
    const block = A.conditionBlockForRow(row)
    const type = A.conditionValueType(row)
    const card = makeEl('div', { class: `cond-block ${type}`, 'data-condition-index': index })
    const head = makeEl('div', { class: 'cond-block-head' }, [makeEl('strong', { text: block.label })])
    const remove = makeEl('button', { class: 'danger small-button', type: 'button', text: '×', 'aria-label': `Remove ${block.label} condition` })
    remove.disabled = condition.rows.length === 1
    remove.addEventListener('click', () => {
      condition.rows.splice(index, 1)
      condition.connectors.splice(Math.max(0, index - 1), 1)
      A.normalizeCondition(condition)
      A.markDirty(); rerender()
    })
    head.append(remove)
    card.append(head)
    const body = makeEl('div', { class: 'cond-block-body' })
    if (block.customPath) {
      const path = input(row.left.path, (value) => { row.left.path = value; A.markDirty() })
      path.classList.add('cond-path')
      body.append(path)
    }
    if (block.item) body.append(input(row.left.item || 'stone', (value) => { row.left.item = value; A.markDirty() }))
    if (block.source === 'saved' || block.source === 'run') {
      const name = input(row.left.name, (value) => { row.left.name = value; A.markDirty() })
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
        A.markDirty(); rerender()
      })
      body.append(constantType)
      if (typeof row.left.value === 'boolean') {
        const bool = makeEl('select', { 'aria-label': 'Constant boolean value' })
        bool.append(makeEl('option', { value: 'true', text: 'true' }), makeEl('option', { value: 'false', text: 'false' }))
        bool.value = String(row.left.value)
        bool.addEventListener('change', () => { row.left.value = bool.value === 'true'; A.markDirty() })
        body.append(bool)
      } else {
        body.append(input(row.left.value, (value) => { row.left.value = typeof row.left.value === 'number' ? Number(value) : value; A.markDirty() }, typeof row.left.value === 'number' ? 'number' : 'text'))
      }
    }
    if (block.math) {
      const math = makeEl('select', { 'aria-label': 'Math operator' })
      math.append(makeEl('option', { value: '', text: 'none' }), makeEl('option', { value: 'add', text: '+' }), makeEl('option', { value: 'subtract', text: '−' }))
      math.value = row.left.math ? row.left.math.operator : ''
      math.addEventListener('change', () => {
        if (math.value) row.left.math = { operator: math.value, value: row.left.math ? row.left.math.value : 1 }
        else delete row.left.math
        A.markDirty(); rerender()
      })
      body.append(math)
      if (row.left.math) body.append(input(row.left.math.value, (value) => { row.left.math.value = Number(value); A.markDirty() }, 'number'))
    }
    const operator = makeEl('select', { class: 'cond-op', 'aria-label': 'Comparison operator' })
    for (const [value, label] of A.conditionOperators(type)) operator.append(makeEl('option', { value, text: label }))
    if (!A.conditionOperators(type).some(([value]) => value === row.operator)) operator.append(makeEl('option', { value: row.operator, text: row.operator }))
    operator.value = row.operator
    operator.addEventListener('change', () => {
      row.operator = operator.value
      if (['isTrue', 'isFalse'].includes(row.operator)) delete row.right
      else if (!row.right) row.right = { source: 'constant', value: type === 'number' ? 0 : '' }
      A.markDirty(); rerender()
    })
    body.append(operator)
    if (row.right) body.append(renderOperand(row.right, row, rerender))
    card.append(body)
    return card
  }

  function renderConditionPalette(condition, rerender) {
    const wrap = makeEl('div', { class: 'cond-palette' })
    wrap.append(makeEl('div', { class: 'cond-palette-head' }, [makeEl('strong', { text: 'Conditions palette' }), makeEl('span', { text: 'click or drag to snap' })]))
    const groups = new Map()
    for (const block of A.catalog.conditionBlocks) {
      if (!groups.has(block.group)) groups.set(block.group, [])
      groups.get(block.group).push(block)
    }
    for (const [group, blocks] of groups) {
      const section = makeEl('div')
      section.append(makeEl('div', { class: 'cond-group-title', text: group }))
      const tiles = makeEl('div', { class: 'cond-tiles' })
      for (const block of blocks) {
        const tile = makeEl('button', { class: `cond-tile type-${block.valueType}`, type: 'button', text: block.label, draggable: 'true', 'data-condition-block': block.id })
        tile.addEventListener('click', () => {
          if (condition.rows.length >= 20) return
          condition.connectors.push(condition.next)
          condition.rows.push(A.newConditionRow(block.id))
          A.normalizeCondition(condition)
          A.markDirty(); rerender()
        })
        tile.addEventListener('dragstart', (event) => event.dataTransfer.setData('text/plain', block.id))
        tiles.append(tile)
      }
      section.append(tiles)
      wrap.append(section)
    }
    return wrap
  }

  function renderConditionEditor(condition) {
    A.normalizeCondition(condition)
    const wrap = makeEl('div', { class: 'inspector-section condition-editor' })
    const rerender = () => A.renderAutomationEditor()
    wrap.append(makeEl('div', { class: 'inspector-title' }, [makeEl('span', { text: 'Condition expression' }), makeEl('span', { class: 'badge', text: 'one Boolean result' })]))
    wrap.append(renderConditionPalette(condition, rerender))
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
      A.markDirty(); rerender()
    })
    board.append(makeEl('div', { class: 'cond-board-head' }, [makeEl('span', { text: 'Snapped blocks' }), makeEl('span', { text: 'evaluated left to right' })]))
    condition.rows.forEach((row, index) => {
      if (index > 0) {
        const connector = makeEl('button', { class: `cond-connector ${condition.connectors[index - 1] === 'or' ? 'or' : ''}`, type: 'button', text: condition.connectors[index - 1].toUpperCase(), 'data-connector': index - 1 })
        connector.addEventListener('click', () => {
          condition.connectors[index - 1] = condition.connectors[index - 1] === 'or' ? 'and' : 'or'
          A.markDirty(); rerender()
        })
        board.append(connector)
      }
      board.append(renderConditionBlock(row, index, condition, rerender))
    })
    const tail = makeEl('div', { class: 'cond-tail' })
    const next = makeEl('button', { class: `cond-connector ${condition.next === 'or' ? 'or' : ''}`, type: 'button', text: condition.next.toUpperCase(), 'aria-label': 'Connector for next condition' })
    next.addEventListener('click', () => { condition.next = condition.next === 'or' ? 'and' : 'or'; A.markDirty(); rerender() })
    tail.append(next, makeEl('span', { class: 'muted small', text: 'for next snapped block' }))
    board.append(tail, makeEl('div', { class: 'cond-result' }, [makeEl('span', { text: 'Boolean result → branch decision' }), makeEl('span', { class: 'type-boolean', text: 'boolean' })]))
    wrap.append(board)
    return wrap
  }

  function renderCustomInspector(node) {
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
        control.addEventListener('change', () => { node.config.params[param.name] = control.value === 'true'; A.markDirty() })
      } else {
        control = input(node.config.params[param.name], (value) => {
          node.config.params[param.name] = param.type === 'number' && value !== '' && !value.includes('{') ? Number(value) : value
          A.markDirty()
        })
      }
      section.append(fieldRow(`${param.name} · ${param.type}${param.required ? ' · required' : ''}`, control))
    }
    section.append(fieldRow('Run-local result prefix', input(node.config.variablePrefix, (value) => { node.config.variablePrefix = value; A.markDirty() })))
    section.append(makeEl('p', { class: 'inspector-note', text: (definition.returns || []).map((result) => `{run.${node.config.variablePrefix}_${result.name}} · ${result.type}`).join('\n') || 'This node has no returned values.' }))
    const edit = makeEl('button', { class: 'ghost', type: 'button', text: 'Open custom node workspace' })
    edit.addEventListener('click', () => {
      A.selectCustomNode(definition.id)
      showPanel('custom')
      A.fitCustomView()
    })
    section.append(edit)
    return section
  }

  function renderAutomationInspector() {
    const inspector = byId('automation-inspector')
    inspector.replaceChildren()
    if (A.selectedNodeId === 'trigger') {
      const section = makeEl('div', { class: 'inspector-section' })
      section.append(makeEl('div', { class: 'inspector-title', text: 'Trigger' }))
      const select = makeEl('select', { 'aria-label': 'Automation trigger' })
      for (const spec of A.catalog.triggers) select.append(makeEl('option', { value: spec.type, text: spec.label }))
      select.value = A.editor.trigger.type
      select.addEventListener('change', () => {
        const spec = A.triggerSpec(select.value)
        A.editor.trigger = { type: spec.type, config: clone(spec.defaults) }
        A.markDirty(); A.renderAutomationEditor()
      })
      section.append(fieldRow('Trigger type', select), A.coverage(A.triggerSpec(A.editor.trigger.type)), A.configFields(A.triggerSpec(A.editor.trigger.type), A.editor.trigger.config, A.renderAutomationEditor, A.markDirty))
      inspector.append(section)
      return
    }
    const context = A.nodeContext(A.selectedNodeId)
    if (!context) {
      inspector.append(makeEl('p', { class: 'muted', text: 'Select a node to edit it.' }))
      return
    }
    const node = context.node
    const header = makeEl('div', { class: 'inspector-section' })
    header.append(makeEl('div', { class: 'inspector-title', text: nodeTitle(node) }))
    const buttons = makeEl('div', { class: 'inspector-buttons' })
    for (const [label, direction] of [['Move up', -1], ['Move down', 1]]) {
      const button = makeEl('button', { class: 'ghost small-button', type: 'button', text: label })
      button.disabled = direction === -1 ? context.index === 0 : context.index === context.list.length - 1
      button.addEventListener('click', () => A.moveAutomationNode(node.id, direction))
      buttons.append(button)
    }
    const remove = makeEl('button', { class: 'danger small-button', type: 'button', text: 'Remove node' })
    remove.addEventListener('click', () => A.removeAutomationNode(node.id))
    buttons.append(remove)
    header.append(buttons)
    inspector.append(header)
    if (node.kind === 'action') {
      const spec = A.actionSpec(node.action)
      const section = makeEl('div', { class: 'inspector-section' })
      section.append(A.coverage(spec), A.configFields(spec, node.config, A.renderAutomationEditor, A.markDirty))
      inspector.append(section)
    } else if (node.kind === 'custom') {
      inspector.append(renderCustomInspector(node))
    } else if (node.kind === 'if') {
      inspector.append(renderConditionEditor(node.condition))
      inspector.append(makeEl('p', { class: 'inspector-note', text: 'Use + Then and + Else on the canvas to add nodes to either branch.' }))
    } else {
      if (node.kind === 'while') inspector.append(renderConditionEditor(node.config.condition))
      const fields = node.kind === 'repeat'
        ? [{ key: 'count', label: 'Iteration count', type: 'number', min: 1, max: 1000, required: true }, { key: 'delayMs', label: 'Delay between iterations (minimum 250 ms)', type: 'number', min: 250, max: 60000, required: true }]
        : [{ key: 'maxIterations', label: 'Iteration limit', type: 'number', min: 1, max: 1000, required: true }, { key: 'maxDurationMs', label: 'Maximum duration (ms)', type: 'number', min: 10, max: 3600000, required: true }, { key: 'delayMs', label: 'Delay between iterations (minimum 250 ms)', type: 'number', min: 250, max: 60000, required: true }]
      const section = makeEl('div', { class: 'inspector-section' })
      section.append(A.configFields({ fields }, node.config, A.renderAutomationEditor, A.markDirty), makeEl('p', { class: 'inspector-note', text: 'Use + Each on the canvas to build the loop body.' }))
      inspector.append(section)
    }
  }

  A.renderAutomationEditor = () => {
    if (!A.editor || !A.catalog) return
    byId('automation-name').value = A.editor.name
    byId('automation-revision').textContent = A.selectedAutomationId ? `rev ${A.automationById(A.selectedAutomationId).revision || 1}` : 'New'
    byId('automation-delete').hidden = !A.selectedAutomationId
    byId('automation-dirty').textContent = A.editorDirty ? 'Unsaved changes' : A.selectedAutomationId ? 'Saved' : 'New automation'
    const attached = A.bots.reduce((sum, bot) => sum + (bot.automationAttachments || []).filter((item) => item.automationId === A.selectedAutomationId).length, 0)
    byId('automation-meta').textContent = `${A.editor.nodes.length} root nodes · ${attached} bot${attached === 1 ? '' : 's'} attached`
    renderAutomationCanvas(layoutAutomation())
    renderAutomationInspector()
  }

  byId('automation-zoom-in').addEventListener('click', () => { A.automationView.scale = Math.min(1.6, A.automationView.scale + 0.1); A.applyAutomationView() })
  byId('automation-zoom-out').addEventListener('click', () => { A.automationView.scale = Math.max(0.45, A.automationView.scale - 0.1); A.applyAutomationView() })
  byId('automation-fit').addEventListener('click', () => { A.automationView = { x: 20, y: 20, scale: 1 }; A.applyAutomationView() })
  let pan = null
  byId('automation-canvas').addEventListener('pointerdown', (event) => {
    if (event.target.closest('.automation-node, button')) return
    pan = { x: event.clientX, y: event.clientY, viewX: A.automationView.x, viewY: A.automationView.y }
    byId('automation-canvas').setPointerCapture(event.pointerId)
  })
  byId('automation-canvas').addEventListener('pointermove', (event) => {
    if (!pan) return
    A.automationView.x = pan.viewX + event.clientX - pan.x
    A.automationView.y = pan.viewY + event.clientY - pan.y
    A.applyAutomationView()
  })
  byId('automation-canvas').addEventListener('pointerup', () => { pan = null })
})()
