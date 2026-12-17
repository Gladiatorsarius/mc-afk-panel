'use strict'

;(() => {
  const A = window.MCAutomation
  const { byId, makeEl, clone } = A
  const NODE_WIDTH = 216
  const CUSTOM_KINDS = [
    ['constant', 'Constant'], ['add', 'Add (+)'], ['subtract', 'Subtract (−)'], ['compare', 'Compare'],
    ['concat', 'Concat text'], ['bot', 'Read bot values'], ['input', 'Input'], ['output', 'Output']
  ]
  let drag = null
  let wire = null
  let canvasPan = null

  function customTitle(node) {
    return ({ input: 'Input', output: 'Output', constant: 'Constant', bot: 'Read bot values', add: 'Add (+)', subtract: 'Subtract (−)', compare: 'Compare', concat: 'Concat text' })[node.kind] || node.kind
  }

  function portPosition(node, handle, direction) {
    const ports = A.customPorts(A.customEditor, node)[direction === 'out' ? 'outputs' : 'inputs']
    const index = Math.max(0, ports.findIndex((item) => item.handle === handle))
    return { x: node.x + (direction === 'out' ? NODE_WIDTH : 0), y: node.y + 76 + index * 22 }
  }

  function customSubtitle(node, ports) {
    if (node.kind === 'input') return `${ports.outputs.length} typed inputs`
    if (node.kind === 'output') return `${ports.inputs.length} typed returns`
    if (node.kind === 'constant') return `${node.config.valueType} · ${String(node.config.value)}`
    if (node.kind === 'compare') {
      const op = (A.catalog.operators.find((item) => item.value === node.config.operator) || {}).label || node.config.operator
      return `A ${op} B`
    }
    if (node.kind === 'add') return 'A + B'
    if (node.kind === 'subtract') return 'A − B'
    if (node.kind === 'concat') return 'A + B text'
    if (node.kind === 'bot') return 'Read live bot values'
    return ''
  }

  function path(from, to) {
    const distance = Math.max(40, Math.abs(to.x - from.x) / 2)
    return `M ${from.x} ${from.y} C ${from.x + distance} ${from.y}, ${to.x - distance} ${to.y}, ${to.x} ${to.y}`
  }

  A.applyCustomView = () => {
    const view = A.customView
    byId('custom-world').style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`
    byId('custom-zoom-label').textContent = `${Math.round(view.scale * 100)}%`
  }
  A.fitCustomView = () => {
    if (!A.customEditor) return
    const rect = byId('custom-canvas').getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const maxX = Math.max(...A.customEditor.graph.nodes.map((node) => node.x + NODE_WIDTH + 50), 500)
    const maxY = Math.max(...A.customEditor.graph.nodes.map((node) => node.y + 260), 500)
    const scale = Math.max(0.35, Math.min(1, (rect.width - 30) / maxX, (rect.height - 30) / maxY))
    A.customView = { x: 15, y: 64, scale }
    A.applyCustomView()
  }

  function renderCustomGraph() {
    const definition = A.customEditor
    const nodesHost = byId('custom-nodes')
    const svg = byId('custom-edges')
    nodesHost.replaceChildren()
    svg.replaceChildren()
    A.addEdgeDefs(svg)
    const nodeMap = new Map(definition.graph.nodes.map((node) => [node.id, node]))
    for (const edge of definition.graph.edges) {
      const from = nodeMap.get(edge.from)
      const to = nodeMap.get(edge.to)
      if (!from || !to) continue
      const fromPoint = portPosition(from, edge.fromPort, 'out')
      const toPoint = portPosition(to, edge.toPort, 'in')
      const d = path(fromPoint, toPoint)
      const type = edge.dataType || 'any'
      const visible = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      visible.setAttribute('d', d)
      visible.setAttribute('class', `automation-edge data type-${type}`)
      const hit = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      hit.setAttribute('d', d)
      hit.setAttribute('class', 'automation-edge-hit')
      hit.setAttribute('data-edge-id', edge.id)
      hit.addEventListener('dblclick', () => {
        definition.graph.edges = definition.graph.edges.filter((item) => item.id !== edge.id)
        A.markCustomDirty(); A.renderCustomEditor()
      })
      svg.append(visible, hit)
      if (type) {
        const tag = document.createElementNS('http://www.w3.org/2000/svg', 'g')
        tag.setAttribute('class', `edge-tag type-${type}`)
        const midX = (fromPoint.x + toPoint.x) / 2
        const midY = (fromPoint.y + toPoint.y) / 2
        const width = Math.max(34, type.length * 7 + 14)
        const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
        rect.setAttribute('x', midX - width / 2)
        rect.setAttribute('y', midY - 9)
        rect.setAttribute('width', String(width))
        rect.setAttribute('height', '18')
        rect.setAttribute('rx', '5')
        const text = document.createElementNS('http://www.w3.org/2000/svg', 'text')
        text.setAttribute('x', midX)
        text.setAttribute('y', midY + 4)
        text.setAttribute('text-anchor', 'middle')
        text.textContent = type
        tag.append(rect, text)
        svg.append(tag)
      }
    }
    if (wire) {
      const temp = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      temp.setAttribute('d', path(wire.from, wire.to))
      temp.setAttribute('class', `automation-edge data type-${wire.type || 'any'} selected`)
      svg.append(temp)
    }
    for (const node of definition.graph.nodes) {
      const ports = A.customPorts(definition, node)
      const visual = A.customVisual(node.kind)
      const rows = Math.max(ports.inputs.length, ports.outputs.length, 1)
      const height = 74 + rows * 22
      const card = makeEl('div', { class: `automation-node node custom ${A.selectedCustomNodeId === node.id ? ' selected' : ''}`, 'data-custom-node-id': node.id })
      card.style.left = `${node.x}px`
      card.style.top = `${node.y}px`
      card.style.width = `${NODE_WIDTH}px`
      card.style.height = `${height}px`
      const head = makeEl('div', { class: 'node-head automation-node-head' })
      head.append(A.iconSpan(visual.icon, `node-icon tone-${visual.tone}`))
      const headText = makeEl('div', { class: 'node-headtext' })
      headText.append(makeEl('span', { class: 'node-kind', text: visual.kind }), makeEl('strong', { class: 'node-title', text: customTitle(node) }))
      head.append(headText)
      const sub = makeEl('div', { class: 'node-sub automation-node-subtitle', text: customSubtitle(node, ports) })
      sub.title = sub.textContent
      const portHost = makeEl('div', { class: 'node-ports custom-port-list' })
      for (let index = 0; index < rows; index += 1) {
        const line = makeEl('div', { class: 'port-row custom-port-line' })
        const input = ports.inputs[index]
        const output = ports.outputs[index]
        if (input) {
          const label = makeEl('span', { class: 'port-label in data-label', text: input.name })
          label.title = `${input.name} · ${input.type}`
          line.append(label)
        }
        if (output) {
          const label = makeEl('span', { class: 'port-label out data-label', text: output.name })
          label.title = `${output.name} · ${output.type}`
          line.append(label)
        }
        portHost.append(line)
      }
      card.append(head, sub, portHost)
      ports.inputs.forEach((port, index) => {
        const dot = makeEl('span', { class: `custom-port-dot port data type-${port.type}`, 'data-direction': 'in', 'data-node': node.id, 'data-handle': port.handle, 'data-type': port.type, title: `${port.name} · ${port.type}` })
        dot.style.top = `${76 + index * 22 - 7}px`
        dot.style.left = '-7px'
        card.append(dot)
      })
      ports.outputs.forEach((port, index) => {
        const dot = makeEl('span', { class: `custom-port-dot port data type-${port.type}`, 'data-direction': 'out', 'data-node': node.id, 'data-handle': port.handle, 'data-type': port.type, title: `${port.name} · ${port.type}` })
        dot.style.top = `${76 + index * 22 - 7}px`
        dot.style.right = '-7px'
        card.append(dot)
      })
      card.addEventListener('click', () => {
        if (drag && drag.moved) return
        A.selectedCustomNodeId = node.id
        A.renderCustomEditor()
      })
      card.addEventListener('pointerdown', (event) => {
        if (event.target.closest('.custom-port-dot, button')) return
        drag = { node, startX: event.clientX, startY: event.clientY, x: node.x, y: node.y, moved: false }
        event.preventDefault()
      })
      nodesHost.append(card)
    }
    const stats = byId('custom-canvas-stats')
    if (stats) stats.textContent = `${definition.graph.nodes.length} nodes · 0 execution · ${definition.graph.edges.length} data wires`
    A.applyCustomView()
  }

  function customInspector() {
    const host = byId('custom-inspector')
    const node = A.customEditor.graph.nodes.find((item) => item.id === A.selectedCustomNodeId)
    if (!node) {
      host.replaceChildren(makeEl('div', { class: 'inspector-empty' }, [
        A.iconSpan('inspect', 'empty-icon'),
        makeEl('h2', { text: 'Nothing selected' }),
        makeEl('p', { text: 'Select a block to edit it. Input and Output are defined in Settings.' })
      ]))
      return
    }
    const ports = A.customPorts(A.customEditor, node)
    const visual = A.customVisual(node.kind)
    const footer = []
    if (['input', 'output'].includes(node.kind)) {
      const edit = makeEl('button', { class: 'ghost', type: 'button', text: `Edit ${customTitle(node)} settings` })
      edit.addEventListener('click', () => A.openCustomSettings(A.selectedCustomId))
      footer.push(edit)
    } else {
      const remove = makeEl('button', { class: 'danger', type: 'button', text: 'Remove block' })
      remove.addEventListener('click', () => {
        A.customEditor.graph.nodes = A.customEditor.graph.nodes.filter((item) => item.id !== node.id)
        A.customEditor.graph.edges = A.customEditor.graph.edges.filter((edge) => edge.from !== node.id && edge.to !== node.id)
        A.selectedCustomNodeId = null
        A.markCustomDirty(); A.renderCustomEditor()
      })
      footer.push(remove)
    }
    const body = A.inspectorShell(host, {
      kicker: visual.kind,
      visual,
      title: customTitle(node),
      subtitle: customSubtitle(node, ports),
      footer
    })
    const section = makeEl('div', { class: 'inspector-section' })
    const field = (labelText, control) => makeEl('div', { class: 'config-field' }, [makeEl('label', { text: labelText }), control])
    const portList = (list, direction) => {
      const wrap = makeEl('div', { class: 'conn-list' })
      for (const port of list) {
        const row = makeEl('div', { class: 'conn-line' })
        row.append(
          makeEl('span', { class: `conn-dot ${port.type}` }),
          makeEl('span', { class: 'conn-name', text: port.name }),
          makeEl('span', { class: `type-chip ${port.type}`, text: port.type })
        )
        wrap.append(row)
      }
      return wrap
    }
    if (node.kind === 'input') {
      section.append(
        makeEl('div', { class: 'inspector-title', text: 'Input block' }),
        makeEl('p', { class: 'inspector-note', text: `Accepted triggers: ${A.customEditor.acceptedTriggers.length ? A.customEditor.acceptedTriggers.map((type) => A.triggerSpec(type).label).join(', ') : 'Any trigger'}` }),
        portList(ports.outputs, 'out')
      )
    } else if (node.kind === 'output') {
      section.append(
        makeEl('div', { class: 'inspector-title', text: 'Output block' }),
        makeEl('p', { class: 'inspector-note', text: 'Wire graph values into the typed returns. Test results are evaluated by the agent from this graph.' }),
        portList(ports.inputs, 'in')
      )
    } else if (node.kind === 'constant') {
      section.append(makeEl('div', { class: 'inspector-title', text: 'Constant' }))
      const type = makeEl('select', { 'aria-label': 'Constant type' })
      for (const value of ['string', 'number', 'boolean']) type.append(makeEl('option', { value, text: value }))
      type.value = node.config.valueType
      type.addEventListener('change', () => {
        node.config.valueType = type.value
        node.config.value = type.value === 'number' ? 0 : type.value === 'boolean' ? false : ''
        A.markCustomDirty(); A.renderCustomEditor()
      })
      section.append(field('Value type', type))
      if (node.config.valueType === 'boolean') {
        const bool = makeEl('select', { 'aria-label': 'Constant value' })
        bool.append(makeEl('option', { value: 'true', text: 'true' }), makeEl('option', { value: 'false', text: 'false' }))
        bool.value = String(node.config.value)
        bool.addEventListener('change', () => { node.config.value = bool.value === 'true'; A.markCustomDirty() })
        section.append(field('Value', bool))
      } else {
        const value = makeEl('input', { type: node.config.valueType === 'number' ? 'number' : 'text', 'aria-label': 'Constant value' })
        value.value = node.config.value
        value.addEventListener('input', () => { node.config.value = node.config.valueType === 'number' ? Number(value.value) : value.value; A.markCustomDirty() })
        section.append(field('Value', value))
      }
    } else if (node.kind === 'compare') {
      section.append(makeEl('div', { class: 'inspector-title', text: 'Comparison' }))
      const operator = makeEl('select', { 'aria-label': 'Custom comparison operator' })
      for (const item of A.catalog.operators) operator.append(makeEl('option', { value: item.value, text: item.label }))
      operator.value = node.config.operator
      operator.addEventListener('change', () => { node.config.operator = operator.value; A.markCustomDirty() })
      section.append(field('Comparison', operator), makeEl('p', { class: 'inspector-note', text: 'Wire A and B. The result is one Boolean value.' }))
    } else {
      section.append(makeEl('div', { class: 'inspector-title', text: 'Inner graph block' }))
      section.append(makeEl('p', { class: 'inspector-note', text: node.kind === 'bot' ? 'Reads live Mineflayer values when the selected bot is online.' : 'Connect typed inputs and wire the result to another block.' }))
    }
    body.append(section)
  }

  A.renderCustomEditor = () => {
    if (!A.customEditor || !A.catalog) return
    byId('custom-node-name').value = A.customEditor.name
    byId('custom-node-revision').textContent = A.selectedCustomId ? `rev ${A.customById(A.selectedCustomId).revision || 1}` : 'New'
    byId('custom-node-delete').hidden = !A.selectedCustomId
    byId('custom-node-dirty').textContent = A.customDirty ? 'Unsaved changes' : A.selectedCustomId ? 'Saved' : 'New custom node'
    const triggerLabels = A.customEditor.acceptedTriggers.length ? A.customEditor.acceptedTriggers.map((type) => A.triggerSpec(type).label).join(', ') : 'Any trigger'
    byId('custom-node-meta').textContent = `${triggerLabels} · ${A.customEditor.params.length} param${A.customEditor.params.length === 1 ? '' : 's'} · ${A.customEditor.returns.length} return${A.customEditor.returns.length === 1 ? '' : 's'}`
    const palette = byId('custom-block-palette')
    palette.replaceChildren(makeEl('span', { class: 'custom-palette-label', text: 'Snap a block' }))
    const tiles = makeEl('div', { class: 'custom-palette-tiles' })
    for (const [kind, label] of CUSTOM_KINDS) {
      const visual = A.customVisual(kind)
      const button = makeEl('button', { class: 'custom-block', type: 'button', 'data-custom-block': kind, title: label })
      const icon = makeEl('span', { class: 'custom-block-icon' })
      icon.innerHTML = A.iconSvg(visual.icon)
      button.append(icon, makeEl('span', { text: label }))
      button.disabled = ['input', 'output'].includes(kind) && A.customEditor.graph.nodes.some((node) => node.kind === kind)
      button.addEventListener('click', () => A.addCustomBlock(kind))
      tiles.append(button)
    }
    palette.append(tiles)
    renderCustomGraph()
    customInspector()
  }

  A.addCustomBlock = (kind) => {
    const node = A.makeCustomBlock(kind)
    A.customEditor.graph.nodes.push(node)
    A.selectedCustomNodeId = node.id
    A.markCustomDirty()
    A.renderCustomEditor()
  }

  function compatible(from, to) {
    return from === 'any' || to === 'any' || from === to
  }

  document.addEventListener('pointermove', (event) => {
    if (canvasPan && byId('panel-custom').hidden === false) {
      A.customView.x = canvasPan.viewX + event.clientX - canvasPan.x
      A.customView.y = canvasPan.viewY + event.clientY - canvasPan.y
      A.applyCustomView()
    }
    if (drag && byId('panel-custom').hidden === false) {
      const scale = A.customView.scale
      const dx = (event.clientX - drag.startX) / scale
      const dy = (event.clientY - drag.startY) / scale
      if (Math.abs(dx) + Math.abs(dy) > 2) drag.moved = true
      drag.node.x = Math.round(drag.x + dx)
      drag.node.y = Math.round(drag.y + dy)
      A.markCustomDirty()
      renderCustomGraph()
    }
    if (wire && byId('panel-custom').hidden === false) {
      const rect = byId('custom-canvas').getBoundingClientRect()
      wire.to = { x: (event.clientX - rect.left - A.customView.x) / A.customView.scale, y: (event.clientY - rect.top - A.customView.y) / A.customView.scale }
      renderCustomGraph()
    }
  })
  document.addEventListener('pointerup', (event) => {
    canvasPan = null
    if (drag) {
      const moved = drag.moved
      drag = null
      if (moved) setTimeout(() => A.renderCustomEditor(), 0)
    }
    if (wire) {
      const current = wire
      wire = null
      const dot = document.elementFromPoint(event.clientX, event.clientY)
      const target = dot && dot.closest ? dot.closest('.custom-port-dot[data-direction="in"]') : null
      if (target) {
        const fromNode = A.customEditor.graph.nodes.find((node) => node.id === current.nodeId)
        const toNode = A.customEditor.graph.nodes.find((node) => node.id === target.dataset.node)
        if (fromNode && toNode && fromNode !== toNode && compatible(current.type, target.dataset.type)) {
          A.customEditor.graph.edges = A.customEditor.graph.edges.filter((edge) => !(edge.to === toNode.id && edge.toPort === target.dataset.handle))
          A.customEditor.graph.edges.push({ id: A.nodeId('edge'), from: fromNode.id, fromPort: current.handle, to: toNode.id, toPort: target.dataset.handle, dataType: current.type })
          A.markCustomDirty()
        } else {
          A.customStatus('Connection rejected: ports must have compatible types and cannot connect a block to itself.')
        }
      }
      A.renderCustomEditor()
    }
  })
  byId('custom-canvas').addEventListener('pointerdown', (event) => {
    const dot = event.target.closest('.custom-port-dot[data-direction="out"]')
    if (dot) {
      const node = A.customEditor.graph.nodes.find((item) => item.id === dot.dataset.node)
      wire = { nodeId: node.id, handle: dot.dataset.handle, type: dot.dataset.type, from: portPosition(node, dot.dataset.handle, 'out'), to: portPosition(node, dot.dataset.handle, 'out') }
      event.preventDefault()
      event.stopPropagation()
      return
    }
    if (event.target.closest('.automation-node, button')) return
    canvasPan = { x: event.clientX, y: event.clientY, viewX: A.customView.x, viewY: A.customView.y }
  })
  byId('custom-zoom-in').addEventListener('click', () => { A.customView.scale = Math.min(1.6, A.customView.scale + 0.1); A.applyCustomView() })
  byId('custom-zoom-out').addEventListener('click', () => { A.customView.scale = Math.max(0.45, A.customView.scale - 0.1); A.applyCustomView() })
  byId('custom-fit').addEventListener('click', A.fitCustomView)

  function renderSettingRows() {
    const modal = A.customModal
    const params = byId('custom-settings-params')
    params.replaceChildren()
    modal.draft.params.forEach((param, index) => {
      const row = makeEl('div', { class: 'custom-setting-row param' })
      const name = makeEl('input', { placeholder: 'message', 'aria-label': `Parameter ${index + 1} name` })
      name.value = param.name
      name.addEventListener('input', () => { param.name = name.value })
      const type = makeEl('select', { 'aria-label': `Parameter ${index + 1} type` })
      for (const value of A.TYPE_NAMES) type.append(makeEl('option', { value, text: value }))
      type.value = param.type
      type.addEventListener('change', () => { param.type = type.value; param.default = type.value === 'number' ? 0 : type.value === 'boolean' ? false : ''; renderSettingRows() })
      const fallback = makeEl('input', { placeholder: 'fallback', 'aria-label': `Parameter ${index + 1} fallback` })
      fallback.value = param.default === undefined ? '' : param.default
      fallback.addEventListener('input', () => { param.default = param.type === 'number' ? Number(fallback.value) : param.type === 'boolean' ? fallback.value === 'true' : fallback.value })
      const required = makeEl('label', { class: 'check' })
      const checkbox = makeEl('input', { type: 'checkbox', 'aria-label': `Parameter ${index + 1} required` })
      checkbox.checked = param.required
      checkbox.addEventListener('change', () => { param.required = checkbox.checked })
      required.append(checkbox, makeEl('span', { text: 'Required' }))
      const remove = makeEl('button', { class: 'icon-btn danger', type: 'button', text: '×', 'aria-label': `Remove parameter ${index + 1}` })
      remove.addEventListener('click', () => { modal.draft.params.splice(index, 1); renderSettingRows() })
      row.append(name, type, fallback, required, remove)
      params.append(row)
    })
    const returns = byId('custom-settings-returns')
    returns.replaceChildren()
    modal.draft.returns.forEach((result, index) => {
      const row = makeEl('div', { class: 'custom-setting-row return' })
      const name = makeEl('input', { placeholder: 'result', 'aria-label': `Return ${index + 1} name` })
      name.value = result.name
      name.addEventListener('input', () => { result.name = name.value })
      const type = makeEl('select', { 'aria-label': `Return ${index + 1} type` })
      for (const value of A.TYPE_NAMES) type.append(makeEl('option', { value, text: value }))
      type.value = result.type
      type.addEventListener('change', () => { result.type = type.value })
      const remove = makeEl('button', { class: 'icon-btn danger', type: 'button', text: '×', 'aria-label': `Remove return ${index + 1}` })
      remove.addEventListener('click', () => { modal.draft.returns.splice(index, 1); renderSettingRows() })
      row.append(name, type, remove)
      returns.append(row)
    })
  }

  A.openCustomSettings = (id, fresh = false) => {
    const source = id ? A.customById(id) : !fresh && A.customEditor ? A.customEditor : A.blankCustom()
    const draft = clone({ name: source.name, description: source.description, acceptedTriggers: source.acceptedTriggers, params: source.params, returns: source.returns })
    A.customModal = { id: id || null, draft }
    byId('custom-settings-title').textContent = id ? 'Edit custom node' : 'Create custom node'
    byId('custom-settings-save').textContent = id ? 'Apply settings' : 'Create custom node'
    byId('custom-settings-name').value = draft.name
    byId('custom-settings-description').value = draft.description
    byId('custom-settings-error').textContent = ''
    const triggers = byId('custom-settings-triggers')
    const triggerCount = byId('custom-settings-trigger-count')
    const updateTriggerCount = () => { triggerCount.textContent = `${draft.acceptedTriggers.length} of ${A.catalog.triggers.length} selected` }
    triggers.replaceChildren()
    for (const spec of A.catalog.triggers) {
      const label = makeEl('label', { class: 'trigger-check' })
      const check = makeEl('input', { type: 'checkbox', value: spec.type })
      check.checked = draft.acceptedTriggers.includes(spec.type)
      check.addEventListener('change', () => {
        if (check.checked && !draft.acceptedTriggers.includes(spec.type)) draft.acceptedTriggers.push(spec.type)
        if (!check.checked) draft.acceptedTriggers = draft.acceptedTriggers.filter((type) => type !== spec.type)
        updateTriggerCount()
      })
      label.append(check, makeEl('span', { text: spec.label }))
      triggers.append(label)
    }
    updateTriggerCount()
    renderSettingRows()
    byId('custom-settings-modal').hidden = false
    byId('custom-settings-name').focus()
  }

  function closeCustomSettings() {
    byId('custom-settings-modal').hidden = true
    A.customModal = null
  }
  A.closeCustomSettings = closeCustomSettings

  byId('custom-settings-add-param').addEventListener('click', () => {
    A.customModal.draft.params.push({ name: `param${A.customModal.draft.params.length + 1}`, type: 'string', required: false, default: '' })
    renderSettingRows()
  })
  byId('custom-settings-add-return').addEventListener('click', () => {
    A.customModal.draft.returns.push({ name: `result${A.customModal.draft.returns.length + 1}`, type: 'string' })
    renderSettingRows()
  })
  byId('custom-settings-save').addEventListener('click', () => {
    const modal = A.customModal
    const name = byId('custom-settings-name').value.trim()
    if (!name) { byId('custom-settings-error').textContent = 'Give the custom node a name.'; return }
    const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/
    for (const row of [...modal.draft.params, ...modal.draft.returns]) {
      if (!identifier.test(row.name) || ['__proto__', 'prototype', 'constructor'].includes(row.name)) {
        byId('custom-settings-error').textContent = `Invalid typed value name: ${row.name || '(empty)'}`
        return
      }
    }
    if (new Set(modal.draft.params.map((row) => row.name)).size !== modal.draft.params.length || new Set(modal.draft.returns.map((row) => row.name)).size !== modal.draft.returns.length) {
      byId('custom-settings-error').textContent = 'Parameter and return names must be unique.'
      return
    }
    if (modal.id) {
      Object.assign(A.customEditor, clone(modal.draft), { name, description: byId('custom-settings-description').value.trim() })
    } else {
      A.selectedCustomId = null
      A.customEditor = Object.assign(A.blankCustom(), clone(modal.draft), { id: 'draft', name, description: byId('custom-settings-description').value.trim() })
      A.customEditor.graph = A.makeCustomSkeleton(A.customEditor)
      A.selectedCustomNodeId = 'input'
    }
    A.markCustomDirty()
    closeCustomSettings()
    showPanel('custom')
    A.renderCustomEditor()
    A.fitCustomView()
  })
  for (const id of ['custom-settings-close', 'custom-settings-cancel']) byId(id).addEventListener('click', closeCustomSettings)
  byId('custom-settings-modal').addEventListener('pointerdown', (event) => { if (event.target === byId('custom-settings-modal')) closeCustomSettings() })
  byId('custom-settings-close').innerHTML = A.iconSvg('close')
  byId('custom-zoom-out').innerHTML = A.iconSvg('minus')
  byId('custom-zoom-in').innerHTML = A.iconSvg('plus')
  byId('custom-fit').innerHTML = A.iconSvg('fit')
  byId('custom-fit').setAttribute('aria-label', 'Fit workflow to view')
})()
