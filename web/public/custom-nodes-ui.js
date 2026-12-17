'use strict'

;(() => {
  const A = window.MCAutomation
  const { byId, makeEl, clone } = A
  const NODE_WIDTH = 216
  const CUSTOM_KINDS = [
    ['constant', 'Constant'], ['bot', 'Read bot values'], ['add', 'Add (+)'], ['subtract', 'Subtract (−)'],
    ['compare', 'Compare'], ['concat', 'Concat text'], ['input', 'Input'], ['output', 'Output']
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
    return { x: node.x + (direction === 'out' ? NODE_WIDTH : 0), y: node.y + 57 + index * 22 }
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
    A.customView = { x: 15, y: 15, scale }
    A.applyCustomView()
  }

  function renderCustomGraph() {
    const definition = A.customEditor
    const nodesHost = byId('custom-nodes')
    const svg = byId('custom-edges')
    nodesHost.replaceChildren()
    svg.replaceChildren()
    const nodeMap = new Map(definition.graph.nodes.map((node) => [node.id, node]))
    for (const edge of definition.graph.edges) {
      const from = nodeMap.get(edge.from)
      const to = nodeMap.get(edge.to)
      if (!from || !to) continue
      const d = path(portPosition(from, edge.fromPort, 'out'), portPosition(to, edge.toPort, 'in'))
      const visible = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      visible.setAttribute('d', d)
      visible.setAttribute('class', 'automation-edge data')
      const hit = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      hit.setAttribute('d', d)
      hit.setAttribute('class', 'automation-edge-hit')
      hit.setAttribute('data-edge-id', edge.id)
      hit.addEventListener('dblclick', () => {
        definition.graph.edges = definition.graph.edges.filter((item) => item.id !== edge.id)
        A.markCustomDirty(); A.renderCustomEditor()
      })
      svg.append(visible, hit)
    }
    if (wire) {
      const temp = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      temp.setAttribute('d', path(wire.from, wire.to))
      temp.setAttribute('class', 'automation-edge data selected')
      svg.append(temp)
    }
    for (const node of definition.graph.nodes) {
      const ports = A.customPorts(definition, node)
      const card = makeEl('div', { class: `automation-node custom ${A.selectedCustomNodeId === node.id ? 'selected' : ''}`, 'data-custom-node-id': node.id })
      card.style.left = `${node.x}px`
      card.style.top = `${node.y}px`
      card.append(makeEl('div', { class: 'automation-node-head' }, [makeEl('strong', { text: customTitle(node) }), makeEl('span', { class: 'automation-node-kind', text: node.kind })]))
      const rows = Math.max(ports.inputs.length, ports.outputs.length, 1)
      const portHost = makeEl('div', { class: 'custom-port-list' })
      for (let index = 0; index < rows; index += 1) {
        const line = makeEl('div', { class: 'custom-port-line' })
        const input = ports.inputs[index]
        const output = ports.outputs[index]
        if (input) {
          const dot = makeEl('span', { class: `custom-port-dot type-${input.type}`, 'data-direction': 'in', 'data-node': node.id, 'data-handle': input.handle, 'data-type': input.type, title: `${input.name} · ${input.type}` })
          line.append(dot, makeEl('span', { text: `${input.name} · ${input.type}` }))
        }
        if (output) {
          const right = makeEl('span', { class: 'custom-port-line output' })
          const dot = makeEl('span', { class: `custom-port-dot type-${output.type}`, 'data-direction': 'out', 'data-node': node.id, 'data-handle': output.handle, 'data-type': output.type, title: `${output.name} · ${output.type}` })
          right.append(makeEl('span', { text: `${output.name} · ${output.type}` }), dot)
          line.append(right)
        }
        portHost.append(line)
      }
      card.append(portHost)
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
    A.applyCustomView()
  }

  function customInspector() {
    const host = byId('custom-inspector')
    host.replaceChildren()
    const node = A.customEditor.graph.nodes.find((item) => item.id === A.selectedCustomNodeId)
    if (!node) {
      host.append(makeEl('p', { class: 'muted', text: 'Select a block to edit it. Input and Output are defined in Settings.' }))
      return
    }
    const section = makeEl('div', { class: 'inspector-section' })
    section.append(makeEl('div', { class: 'inspector-title', text: customTitle(node) }))
    if (node.kind === 'input') {
      section.append(makeEl('p', { class: 'inspector-note', text: `Accepted triggers: ${A.customEditor.acceptedTriggers.length ? A.customEditor.acceptedTriggers.map((type) => A.triggerSpec(type).label).join(', ') : 'Any trigger'}` }))
      const edit = makeEl('button', { class: 'ghost', type: 'button', text: 'Edit Input settings' })
      edit.addEventListener('click', () => A.openCustomSettings(A.selectedCustomId))
      section.append(edit)
    } else if (node.kind === 'output') {
      section.append(makeEl('p', { class: 'inspector-note', text: 'Wire graph values into the typed returns. Test results are evaluated by the agent from this graph.' }))
      const edit = makeEl('button', { class: 'ghost', type: 'button', text: 'Edit Output settings' })
      edit.addEventListener('click', () => A.openCustomSettings(A.selectedCustomId))
      section.append(edit)
    } else if (node.kind === 'constant') {
      const type = makeEl('select', { 'aria-label': 'Constant type' })
      for (const value of ['string', 'number', 'boolean']) type.append(makeEl('option', { value, text: value }))
      type.value = node.config.valueType
      type.addEventListener('change', () => {
        node.config.valueType = type.value
        node.config.value = type.value === 'number' ? 0 : type.value === 'boolean' ? false : ''
        A.markCustomDirty(); A.renderCustomEditor()
      })
      section.append(makeEl('label', { text: 'Value type' }), type)
      if (node.config.valueType === 'boolean') {
        const bool = makeEl('select', { 'aria-label': 'Constant value' })
        bool.append(makeEl('option', { value: 'true', text: 'true' }), makeEl('option', { value: 'false', text: 'false' }))
        bool.value = String(node.config.value)
        bool.addEventListener('change', () => { node.config.value = bool.value === 'true'; A.markCustomDirty() })
        section.append(makeEl('label', { text: 'Value' }), bool)
      } else {
        const value = makeEl('input', { type: node.config.valueType === 'number' ? 'number' : 'text', 'aria-label': 'Constant value' })
        value.value = node.config.value
        value.addEventListener('input', () => { node.config.value = node.config.valueType === 'number' ? Number(value.value) : value.value; A.markCustomDirty() })
        section.append(makeEl('label', { text: 'Value' }), value)
      }
    } else if (node.kind === 'compare') {
      const operator = makeEl('select', { 'aria-label': 'Custom comparison operator' })
      for (const item of A.catalog.operators) operator.append(makeEl('option', { value: item.value, text: item.label }))
      operator.value = node.config.operator
      operator.addEventListener('change', () => { node.config.operator = operator.value; A.markCustomDirty() })
      section.append(makeEl('label', { text: 'Comparison' }), operator, makeEl('p', { class: 'inspector-note', text: 'Wire A and B. The result is one Boolean value.' }))
    } else {
      section.append(makeEl('p', { class: 'inspector-note', text: node.kind === 'bot' ? 'Reads live Mineflayer values when the selected bot is online.' : 'Connect typed inputs and wire the result to another block.' }))
    }
    if (!['input', 'output'].includes(node.kind)) {
      const remove = makeEl('button', { class: 'danger', type: 'button', text: 'Remove block' })
      remove.addEventListener('click', () => {
        A.customEditor.graph.nodes = A.customEditor.graph.nodes.filter((item) => item.id !== node.id)
        A.customEditor.graph.edges = A.customEditor.graph.edges.filter((edge) => edge.from !== node.id && edge.to !== node.id)
        A.selectedCustomNodeId = null
        A.markCustomDirty(); A.renderCustomEditor()
      })
      section.append(remove)
    }
    host.append(section)
  }

  A.renderCustomEditor = () => {
    if (!A.customEditor || !A.catalog) return
    byId('custom-node-name').value = A.customEditor.name
    byId('custom-node-revision').textContent = A.selectedCustomId ? `rev ${A.customById(A.selectedCustomId).revision || 1}` : 'New'
    byId('custom-node-delete').hidden = !A.selectedCustomId
    byId('custom-node-dirty').textContent = A.customDirty ? 'Unsaved changes' : A.selectedCustomId ? 'Saved' : 'New custom node'
    const triggerLabels = A.customEditor.acceptedTriggers.length ? A.customEditor.acceptedTriggers.map((type) => A.triggerSpec(type).label).join(', ') : 'Any trigger'
    byId('custom-node-meta').textContent = `${triggerLabels} · ${A.customEditor.params.length} parameters · ${A.customEditor.returns.length} returns`
    const palette = byId('custom-block-palette')
    palette.replaceChildren(makeEl('span', { text: 'Snap a block' }))
    for (const [kind, label] of CUSTOM_KINDS) {
      const button = makeEl('button', { class: 'ghost', type: 'button', text: label, 'data-custom-block': kind })
      button.disabled = ['input', 'output'].includes(kind) && A.customEditor.graph.nodes.some((node) => node.kind === kind)
      button.addEventListener('click', () => A.addCustomBlock(kind))
      palette.append(button)
    }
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
      const row = makeEl('div', { class: 'custom-setting-row' })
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
      const remove = makeEl('button', { class: 'danger small-button', type: 'button', text: 'Remove' })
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
      const remove = makeEl('button', { class: 'danger small-button', type: 'button', text: 'Remove' })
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
    triggers.replaceChildren()
    for (const spec of A.catalog.triggers) {
      const label = makeEl('label', { class: 'trigger-check' })
      const check = makeEl('input', { type: 'checkbox', value: spec.type })
      check.checked = draft.acceptedTriggers.includes(spec.type)
      check.addEventListener('change', () => {
        if (check.checked && !draft.acceptedTriggers.includes(spec.type)) draft.acceptedTriggers.push(spec.type)
        if (!check.checked) draft.acceptedTriggers = draft.acceptedTriggers.filter((type) => type !== spec.type)
      })
      label.append(check, makeEl('span', { text: spec.label }))
      triggers.append(label)
    }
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
})()
