'use strict'

(() => {
  const byId = (id) => document.getElementById(id)
  const clone = (value) => JSON.parse(JSON.stringify(value))
  const nodeId = () => typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `node-${Date.now()}-${Math.random().toString(16).slice(2)}`

  let catalog = null
  let library = []
  let automationBots = []
  let selectedAutomationId = null
  let selectedBotId = ''
  let editor = null
  let editorDirty = false
  let variableRows = []
  let variablesDirty = false
  let runRefreshTimer = null

  function error(message) {
    byId('automation-error').textContent = message || ''
  }

  function status(message) {
    byId('automation-status').textContent = message || ''
  }

  function markDirty() {
    editorDirty = true
    byId('automation-dirty').textContent = 'Unsaved changes'
  }

  function triggerSpec(type) {
    return catalog.triggers.find((item) => item.type === type)
  }

  function actionSpec(type) {
    return catalog.actions.find((item) => item.type === type)
  }

  function blankEditor() {
    const trigger = catalog.triggers.find((item) => item.type === 'run') || catalog.triggers[0]
    return {
      name: 'Untitled automation',
      trigger: { type: trigger.type, config: clone(trigger.defaults) },
      nodes: []
    }
  }

  function defaultCondition() {
    return {
      join: 'and',
      rows: [{
        left: { source: 'bot', path: 'health' },
        operator: 'lte',
        right: { source: 'constant', value: 20 }
      }]
    }
  }

  function makeNode(choice) {
    const id = nodeId()
    if (choice.startsWith('action:')) {
      const action = choice.slice(7)
      return { id, kind: 'action', action, config: clone(actionSpec(action).defaults) }
    }
    if (choice === 'if') return { id, kind: 'if', condition: defaultCondition(), thenNodes: [], elseNodes: [] }
    if (choice === 'repeat') return { id, kind: 'repeat', config: { count: 2, delayMs: 100 }, body: [] }
    if (choice === 'while') return { id, kind: 'while', config: { condition: defaultCondition(), maxIterations: 100, maxDurationMs: 60000, delayMs: 1000 }, body: [] }
    return { id, kind: 'toggle', config: { maxIterations: 100, maxDurationMs: 60000, delayMs: 1000 }, body: [] }
  }

  function coverage(spec) {
    const line = el('div', { class: 'coverage-line' }, [el('span', { class: 'badge', text: spec.coverage })])
    if (spec.warning) line.append(el('p', { class: 'warn-text small', text: spec.warning }))
    return line
  }

  function configFields(spec, config, rerender) {
    const container = el('div', { class: 'config-fields' })
    for (const field of spec.fields || []) {
      if (field.visibleIf && config[field.visibleIf.key] !== field.visibleIf.equals) continue
      const id = `field-${nodeId()}`
      const wrapper = el('div', { class: 'config-field' })
      wrapper.append(el('label', { for: id, text: field.label + (field.required ? ' *' : '') }))
      let input
      if (field.type === 'select') {
        input = el('select', { id })
        for (const option of field.options) input.append(el('option', { value: option.value, text: option.label }))
        input.value = config[field.key]
        input.addEventListener('change', () => {
          config[field.key] = input.value
          markDirty()
          rerender()
        })
      } else if (field.type === 'checkbox') {
        input = el('input', { id, type: 'checkbox' })
        input.checked = !!config[field.key]
        input.addEventListener('change', () => {
          config[field.key] = input.checked
          markDirty()
          rerender()
        })
      } else if (field.type === 'number') {
        input = el('input', {
          id,
          type: 'number',
          min: field.min,
          max: field.max,
          step: ['count', 'maxIterations', 'maxDurationMs', 'delayMs', 'durationMs', 'intervalMs', 'timeoutMs', 'replyTimeoutMs', 'slot'].includes(field.key) ? '1' : 'any'
        })
        input.value = config[field.key] === null ? '' : config[field.key]
        input.required = !!field.required
        input.addEventListener('input', () => {
          config[field.key] = input.value === '' && !field.required ? null : Number(input.value)
          markDirty()
        })
      } else if (field.type === 'textarea' || field.type === 'list') {
        input = el('textarea', { id, rows: field.type === 'list' ? '2' : '4', maxlength: field.type === 'list' ? '10000' : field.maxLength })
        input.value = field.type === 'list' ? (config[field.key] || []).join('\n') : config[field.key]
        input.addEventListener('input', () => {
          config[field.key] = field.type === 'list' ? input.value.split(/\r?\n/) : input.value
          markDirty()
        })
      } else {
        input = el('input', { id, type: 'text', maxlength: field.maxLength || 256 })
        input.value = config[field.key] || ''
        input.required = !!field.required
        input.addEventListener('input', () => {
          config[field.key] = input.value
          markDirty()
        })
      }
      wrapper.append(input)
      container.append(wrapper)
    }
    return container
  }

  function replaceOperand(operand, replacement, rerender) {
    for (const key of Object.keys(operand)) delete operand[key]
    Object.assign(operand, replacement)
    markDirty()
    rerender()
  }

  function operandEditor(operand, rerender) {
    const container = el('div', { class: 'operand' })
    const source = el('select', { 'aria-label': 'Operand source' })
    for (const value of ['constant', 'saved', 'run', 'trigger', 'bot']) source.append(el('option', { value, text: value }))
    source.value = operand.source
    source.addEventListener('change', () => {
      const replacements = {
        constant: { source: 'constant', value: '' },
        saved: { source: 'saved', name: 'name' },
        run: { source: 'run', name: 'name' },
        trigger: { source: 'trigger', path: 'sender' },
        bot: { source: 'bot', path: 'health' }
      }
      replaceOperand(operand, replacements[source.value], rerender)
    })
    container.append(source)

    if (operand.source === 'constant') {
      const type = el('select', { 'aria-label': 'Constant type' })
      for (const value of ['string', 'number', 'boolean']) type.append(el('option', { value, text: value }))
      type.value = typeof operand.value
      type.addEventListener('change', () => {
        operand.value = type.value === 'number' ? 0 : type.value === 'boolean' ? false : ''
        markDirty()
        rerender()
      })
      container.append(type)
      if (typeof operand.value === 'boolean') {
        const value = el('select', { 'aria-label': 'Boolean value' })
        value.append(el('option', { value: 'true', text: 'true' }), el('option', { value: 'false', text: 'false' }))
        value.value = String(operand.value)
        value.addEventListener('change', () => { operand.value = value.value === 'true'; markDirty() })
        container.append(value)
      } else {
        const value = el('input', { type: typeof operand.value === 'number' ? 'number' : 'text', 'aria-label': 'Constant value' })
        value.value = operand.value
        value.addEventListener('input', () => {
          operand.value = typeof operand.value === 'number' ? Number(value.value) : value.value
          markDirty()
        })
        container.append(value)
      }
    } else if (operand.source === 'saved' || operand.source === 'run') {
      const name = el('input', { type: 'text', value: operand.name, 'aria-label': 'Variable name' })
      name.addEventListener('input', () => { operand.name = name.value; markDirty() })
      container.append(name)
    } else if (operand.source === 'trigger') {
      const path = el('input', { type: 'text', value: operand.path, 'aria-label': 'Trigger value path' })
      path.addEventListener('input', () => { operand.path = path.value; markDirty() })
      container.append(path)
    } else if (operand.source === 'bot') {
      const path = el('select', { 'aria-label': 'Live bot state' })
      for (const item of catalog.botOperands) path.append(el('option', { value: item.path, text: item.label }))
      path.value = operand.path
      path.addEventListener('change', () => {
        operand.path = path.value
        const spec = catalog.botOperands.find((item) => item.path === operand.path)
        if (spec.item && !operand.item) operand.item = 'stone'
        if (!spec.item) delete operand.item
        markDirty()
        rerender()
      })
      container.append(path)
      const spec = catalog.botOperands.find((item) => item.path === operand.path)
      if (spec && spec.item) {
        const item = el('input', { type: 'text', value: operand.item || 'stone', 'aria-label': 'Inventory item' })
        item.addEventListener('input', () => { operand.item = item.value; markDirty() })
        container.append(item)
      }
    }
    return container
  }

  function conditionEditor(condition, rerender) {
    const container = el('div', { class: 'condition-builder' })
    const join = el('select', { 'aria-label': 'Condition combination' })
    join.append(el('option', { value: 'and', text: 'All rows (AND)' }), el('option', { value: 'or', text: 'Any row (OR)' }))
    join.value = condition.join
    join.addEventListener('change', () => { condition.join = join.value; markDirty() })
    container.append(join)
    condition.rows.forEach((row, index) => {
      const line = el('div', { class: 'condition-row' })
      line.append(operandEditor(row.left, rerender))
      const operator = el('select', { 'aria-label': 'Condition operator' })
      for (const item of catalog.operators) operator.append(el('option', { value: item.value, text: item.label }))
      operator.value = row.operator
      operator.addEventListener('change', () => {
        row.operator = operator.value
        if (['isTrue', 'isFalse'].includes(row.operator)) delete row.right
        else if (!row.right) row.right = { source: 'constant', value: '' }
        markDirty()
        rerender()
      })
      line.append(operator)
      if (row.right) line.append(operandEditor(row.right, rerender))
      const remove = el('button', { type: 'button', class: 'danger small-button', text: 'Remove row' })
      remove.disabled = condition.rows.length === 1
      remove.addEventListener('click', () => { condition.rows.splice(index, 1); markDirty(); rerender() })
      line.append(remove)
      container.append(line)
    })
    const add = el('button', { type: 'button', class: 'ghost', text: 'Add condition row' })
    add.disabled = condition.rows.length >= 20
    add.addEventListener('click', () => {
      condition.rows.push({ left: { source: 'constant', value: '' }, operator: 'eq', right: { source: 'constant', value: '' } })
      markDirty()
      rerender()
    })
    container.append(add)
    return container
  }

  function addNodeControl(target, rerender) {
    const wrapper = el('div', { class: 'add-node' })
    const select = el('select', { 'aria-label': 'Node to add' })
    select.append(el('option', { value: '', text: 'Choose a node to add…' }))
    const controls = el('optgroup', { label: 'Conditions and loops' })
    for (const kind of ['if', 'repeat', 'while', 'toggle']) controls.append(el('option', { value: kind, text: kind }))
    const actions = el('optgroup', { label: 'Actions' })
    for (const spec of catalog.actions) actions.append(el('option', { value: `action:${spec.type}`, text: `${spec.label} — ${spec.coverage}` }))
    select.append(controls, actions)
    const button = el('button', { type: 'button', class: 'ghost', text: 'Add node' })
    button.addEventListener('click', () => {
      if (!select.value) return
      target.push(makeNode(select.value))
      markDirty()
      rerender()
    })
    wrapper.append(select, button)
    return wrapper
  }

  function renderNodeList(nodes, rerender) {
    const container = el('div', { class: 'node-list' })
    nodes.forEach((node, index) => {
      const card = el('div', { class: 'builder-node' })
      const heading = el('div', { class: 'row node-heading' })
      const spec = node.kind === 'action' ? actionSpec(node.action) : catalog.controls.find((item) => item.kind === node.kind)
      heading.append(el('strong', { class: 'grow', text: spec ? `${spec.label} (${node.id.slice(0, 8)})` : node.kind }))
      for (const [label, direction] of [['Up', -1], ['Down', 1]]) {
        const move = el('button', { type: 'button', class: 'ghost small-button', text: label })
        move.disabled = (direction === -1 && index === 0) || (direction === 1 && index === nodes.length - 1)
        move.addEventListener('click', () => {
          const [moved] = nodes.splice(index, 1)
          nodes.splice(index + direction, 0, moved)
          markDirty()
          rerender()
        })
        heading.append(move)
      }
      const remove = el('button', { type: 'button', class: 'danger small-button', text: 'Remove' })
      remove.addEventListener('click', () => {
        nodes.splice(index, 1)
        markDirty()
        rerender()
      })
      heading.append(remove)
      card.append(heading)
      if (spec) card.append(coverage(spec))

      if (node.kind === 'action') {
        card.append(configFields(spec, node.config, rerender))
      } else if (node.kind === 'if') {
        card.append(conditionEditor(node.condition, rerender))
        for (const [key, label] of [['thenNodes', 'Then'], ['elseNodes', 'Else']]) {
          card.append(el('h4', { text: label }))
          card.append(renderNodeList(node[key], rerender))
          card.append(addNodeControl(node[key], rerender))
        }
      } else {
        if (node.kind === 'while') {
          card.append(el('h4', { text: 'While condition' }))
          card.append(conditionEditor(node.config.condition, rerender))
        }
        const loopSpec = {
          fields: node.kind === 'repeat'
            ? [
                { key: 'count', label: 'Iteration count', type: 'number', min: 1, max: 1000, required: true },
                { key: 'delayMs', label: 'Delay between iterations (ms)', type: 'number', min: 0, max: 60000, required: true }
              ]
            : [
                { key: 'maxIterations', label: 'Iteration limit', type: 'number', min: 1, max: 1000, required: true },
                { key: 'maxDurationMs', label: 'Maximum duration (ms)', type: 'number', min: 10, max: 3600000, required: true },
                { key: 'delayMs', label: 'Delay between iterations (ms)', type: 'number', min: 0, max: 60000, required: true }
              ]
        }
        card.append(configFields(loopSpec, node.config, rerender))
        card.append(el('h4', { text: 'Loop body' }))
        card.append(renderNodeList(node.body, rerender))
        card.append(addNodeControl(node.body, rerender))
      }
      container.append(card)
    })
    return container
  }

  function renderEditor() {
    if (!catalog || !editor) return
    byId('automation-name').value = editor.name
    const trigger = byId('automation-trigger')
    trigger.replaceChildren()
    for (const spec of catalog.triggers) trigger.append(el('option', { value: spec.type, text: spec.label }))
    trigger.value = editor.trigger.type
    const fields = byId('trigger-fields')
    fields.replaceChildren(coverage(triggerSpec(editor.trigger.type)), configFields(triggerSpec(editor.trigger.type), editor.trigger.config, renderEditor))
    const tree = byId('node-tree')
    tree.replaceChildren(renderNodeList(editor.nodes, renderEditor))
    byId('root-add-node').replaceChildren(addNodeControl(editor.nodes, renderEditor))
    byId('delete-automation').hidden = !selectedAutomationId
    byId('automation-dirty').textContent = editorDirty ? 'Unsaved changes' : selectedAutomationId ? 'Saved' : 'New automation'
  }

  function renderLibrary() {
    const list = byId('automation-list')
    list.replaceChildren()
    if (!library.length) {
      list.append(el('p', { class: 'muted small', text: 'No shared automations yet.' }))
      return
    }
    for (const automation of library) {
      const button = el('button', { type: 'button', class: `ghost library-item${automation.id === selectedAutomationId ? ' selected' : ''}` })
      button.append(el('strong', { text: automation.name }), el('span', { class: 'small', text: `${automation.trigger.type} · revision ${automation.revision || 1}` }))
      button.addEventListener('click', () => {
        if (editorDirty && !confirm('Discard unsaved editor changes?')) return
        selectedAutomationId = automation.id
        editor = clone(automation)
        editorDirty = false
        renderLibrary()
        renderEditor()
      })
      list.append(button)
    }
  }

  function currentBot() {
    return automationBots.find((bot) => bot.id === selectedBotId) || null
  }

  function renderBotSelect() {
    const select = byId('automation-bot')
    select.replaceChildren()
    if (!automationBots.length) {
      select.append(el('option', { value: '', text: 'Add a bot first' }))
      selectedBotId = ''
      return
    }
    for (const bot of automationBots) select.append(el('option', { value: bot.id, text: `${bot.name} (${bot.status || 'offline'})` }))
    if (!automationBots.some((bot) => bot.id === selectedBotId)) {
      selectedBotId = automationBots[0].id
      variablesDirty = false
    }
    select.value = selectedBotId
  }

  function renderAttachments() {
    const bot = currentBot()
    const list = byId('attachment-list')
    list.replaceChildren()
    if (!bot) return
    if (!library.length) {
      list.append(el('p', { class: 'muted small', text: 'Create an automation before attaching it.' }))
      return
    }
    for (const automation of library) {
      const attachment = bot.automationAttachments.find((item) => item.automationId === automation.id)
      const row = el('div', { class: 'row item attachment-item' })
      const info = el('div', { class: 'grow' }, [
        el('strong', { text: automation.name }),
        el('div', { class: 'muted small', text: attachment ? `${automation.trigger.type} · ${attachment.enabled ? 'enabled' : 'disabled'}` : automation.trigger.type })
      ])
      row.append(info)
      if (attachment) {
        const enabled = el('input', { type: 'checkbox', 'aria-label': `Enable ${automation.name}` })
        enabled.checked = attachment.enabled
        enabled.addEventListener('change', async () => {
          try {
            await api(`/api/bots/${encodeURIComponent(bot.id)}/automations/${encodeURIComponent(automation.id)}`, { method: 'PATCH', body: JSON.stringify({ enabled: enabled.checked }) })
            await refresh()
          } catch (err) { error(err.message) }
        })
        row.append(el('label', { text: 'Enabled' }), enabled)
        if (attachment.enabled && automation.trigger.type === 'run') {
          const run = el('button', { type: 'button', text: 'Run' })
          run.addEventListener('click', async () => {
            error('')
            try {
              await api(`/api/bots/${encodeURIComponent(bot.id)}/automations/${encodeURIComponent(automation.id)}/run`, { method: 'POST', body: '{}' })
              await loadRuns()
            } catch (err) { error(err.message) }
          })
          row.append(run)
        }
        const detach = el('button', { type: 'button', class: 'danger', text: 'Detach' })
        detach.addEventListener('click', async () => {
          try {
            await api(`/api/bots/${encodeURIComponent(bot.id)}/automations/${encodeURIComponent(automation.id)}`, { method: 'DELETE' })
            await refresh()
          } catch (err) { error(err.message) }
        })
        row.append(detach)
      } else {
        const attach = el('button', { type: 'button', class: 'ghost', text: 'Attach' })
        attach.addEventListener('click', async () => {
          try {
            await api(`/api/bots/${encodeURIComponent(bot.id)}/automations/${encodeURIComponent(automation.id)}`, { method: 'PUT', body: JSON.stringify({ enabled: true }) })
            await refresh()
          } catch (err) { error(err.message) }
        })
        row.append(attach)
      }
      list.append(row)
    }
  }

  function renderVariables() {
    const list = byId('variable-list')
    list.replaceChildren()
    variableRows.forEach((row, index) => {
      const item = el('div', { class: 'row variable-row' })
      const name = el('input', { type: 'text', placeholder: 'name', 'aria-label': 'Variable name' })
      name.value = row.name
      name.addEventListener('input', () => { row.name = name.value; variablesDirty = true })
      const type = el('select', { 'aria-label': 'Variable type' })
      for (const value of ['string', 'number', 'boolean']) type.append(el('option', { value, text: value }))
      type.value = row.type
      type.addEventListener('change', () => {
        row.type = type.value
        row.value = row.type === 'number' ? 0 : row.type === 'boolean' ? false : ''
        variablesDirty = true
        renderVariables()
      })
      let value
      if (row.type === 'boolean') {
        value = el('select', { 'aria-label': 'Variable value' })
        value.append(el('option', { value: 'true', text: 'true' }), el('option', { value: 'false', text: 'false' }))
        value.value = String(row.value)
        value.addEventListener('change', () => { row.value = value.value === 'true'; variablesDirty = true })
      } else {
        value = el('input', { type: row.type === 'number' ? 'number' : 'text', 'aria-label': 'Variable value' })
        value.value = row.value
        value.addEventListener('input', () => { row.value = row.type === 'number' ? Number(value.value) : value.value; variablesDirty = true })
      }
      const remove = el('button', { type: 'button', class: 'danger small-button', text: 'Remove' })
      remove.addEventListener('click', () => { variableRows.splice(index, 1); variablesDirty = true; renderVariables() })
      item.append(name, type, value, remove)
      list.append(item)
    })
  }

  function resetVariables() {
    const bot = currentBot()
    variableRows = bot ? Object.entries(bot.variables || {}).map(([name, value]) => ({ name, type: typeof value, value })) : []
    variablesDirty = false
    renderVariables()
  }

  async function loadRuns() {
    const botId = selectedBotId
    const list = byId('run-list')
    if (!botId) { list.replaceChildren(); return }
    try {
      const data = await api(`/api/bots/${encodeURIComponent(botId)}/automation-runs`)
      if (botId !== selectedBotId) return
      list.replaceChildren()
      if (!data.runs.length) {
        list.append(el('p', { class: 'muted small', text: 'No runs recorded for this bot since agent start.' }))
        return
      }
      for (const run of data.runs) {
        const details = el('details', { class: 'run-record' })
        details.append(el('summary', { text: `${run.automationName} · ${run.origin.kind}:${run.trigger.type} · ${run.status} · ${new Date(run.startedAt).toLocaleString()}` }))
        if (run.error) details.append(el('p', { class: 'error small', text: run.error }))
        details.append(el('pre', { class: 'run-output', text: run.steps.map((step) => `${new Date(step.at).toLocaleTimeString()} ${step.message}`).join('\n') }))
        if (run.status === 'running') {
          const cancel = el('button', { type: 'button', class: 'danger', text: 'Cancel run' })
          cancel.addEventListener('click', async () => {
            try {
              await api(`/api/bots/${encodeURIComponent(botId)}/automation-runs/${encodeURIComponent(run.id)}/cancel`, { method: 'POST', body: '{}' })
              await loadRuns()
            } catch (err) { error(err.message) }
          })
          details.append(cancel)
        }
        list.append(details)
      }
    } catch (err) {
      error(err.message)
    }
  }

  window.renderAutomationState = (state) => {
    library = state.automations || []
    automationBots = state.bots || []
    renderLibrary()
    renderBotSelect()
    renderAttachments()
    if (!variablesDirty) resetVariables()
    if (selectedAutomationId && !editorDirty) {
      const selected = library.find((automation) => automation.id === selectedAutomationId)
      if (selected) editor = clone(selected)
      else {
        selectedAutomationId = null
        if (catalog) editor = blankEditor()
      }
      renderEditor()
    }
  }

  window.automationRunChanged = (data) => {
    if (!data || data.botId !== selectedBotId) return
    clearTimeout(runRefreshTimer)
    runRefreshTimer = setTimeout(loadRuns, 100)
  }

  byId('new-automation').addEventListener('click', () => {
    if (!catalog) return
    if (editorDirty && !confirm('Discard unsaved editor changes?')) return
    selectedAutomationId = null
    editor = blankEditor()
    editorDirty = false
    renderLibrary()
    renderEditor()
  })

  byId('automation-name').addEventListener('input', () => { if (editor) { editor.name = byId('automation-name').value; markDirty() } })
  byId('automation-trigger').addEventListener('change', () => {
    if (!editor) return
    const spec = triggerSpec(byId('automation-trigger').value)
    editor.trigger = { type: spec.type, config: clone(spec.defaults) }
    markDirty()
    renderEditor()
  })

  byId('save-automation').addEventListener('click', async () => {
    if (!editor) return
    error('')
    status('')
    try {
      const body = { name: editor.name, trigger: editor.trigger, nodes: editor.nodes }
      const data = await api(selectedAutomationId ? `/api/automations/${encodeURIComponent(selectedAutomationId)}` : '/api/automations', {
        method: selectedAutomationId ? 'PATCH' : 'POST',
        body: JSON.stringify(body)
      })
      selectedAutomationId = data.automation.id
      editor = clone(data.automation)
      editorDirty = false
      status('Automation saved. New runs use this revision; existing runs keep their snapshot.')
      renderEditor()
      await refresh()
    } catch (err) { error(err.message) }
  })

  byId('delete-automation').addEventListener('click', async () => {
    if (!selectedAutomationId || !confirm('Delete this shared automation? Attached automations must be detached first.')) return
    error('')
    try {
      await api(`/api/automations/${encodeURIComponent(selectedAutomationId)}`, { method: 'DELETE' })
      selectedAutomationId = null
      editor = blankEditor()
      editorDirty = false
      renderEditor()
      await refresh()
    } catch (err) { error(err.message) }
  })

  byId('automation-bot').addEventListener('change', async () => {
    selectedBotId = byId('automation-bot').value
    resetVariables()
    renderAttachments()
    await loadRuns()
  })

  byId('add-variable').addEventListener('click', () => {
    variableRows.push({ name: '', type: 'string', value: '' })
    variablesDirty = true
    renderVariables()
  })

  byId('save-variables').addEventListener('click', async () => {
    const bot = currentBot()
    if (!bot) return
    const variables = {}
    for (const row of variableRows) {
      if (!row.name) { error('Every saved variable needs a name.'); return }
      if (Object.prototype.hasOwnProperty.call(variables, row.name)) { error(`Duplicate variable: ${row.name}`); return }
      variables[row.name] = row.value
    }
    error('')
    try {
      await api(`/api/bots/${encodeURIComponent(bot.id)}/variables`, { method: 'PUT', body: JSON.stringify({ variables }) })
      variablesDirty = false
      status('Saved variables updated.')
      await refresh()
    } catch (err) { error(err.message) }
  })

  byId('dry-run').addEventListener('click', async () => {
    const bot = currentBot()
    if (!bot || !editor) { error('Choose a bot for live-state operands and dry run.'); return }
    error('')
    byId('dry-output').textContent = 'Simulating…'
    try {
      const triggerData = JSON.parse(byId('dry-sample').value || '{}')
      const data = await api(`/api/bots/${encodeURIComponent(bot.id)}/automation-dry-run`, {
        method: 'POST',
        body: JSON.stringify({ automation: { name: editor.name, trigger: editor.trigger, nodes: editor.nodes }, triggerData })
      })
      byId('dry-output').textContent = JSON.stringify({ status: data.run.status, error: data.run.error, steps: data.run.steps }, null, 2)
    } catch (err) {
      byId('dry-output').textContent = ''
      error(err.message)
    }
  })

  byId('refresh-runs').addEventListener('click', loadRuns)

  api('/api/automation-catalog').then((data) => {
    catalog = data
    editor = blankEditor()
    renderEditor()
    renderAttachments()
    loadRuns()
  }).catch((err) => error(err.message))
})()
