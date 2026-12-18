'use strict'

;(() => {
  const A = window.MCAutomation
  const { byId, makeEl, clone } = A
  let latestState = null
  let runRefreshTimer = null
  let pickerTarget = null
  let pickerActiveKey = null
  let catalogReady = null
  let shownAutomationId

  function confirmDiscard(dirty) {
    return !dirty || confirm('Discard unsaved changes?')
  }

  A.selectAutomation = (id) => {
    if (id !== A.selectedAutomationId && !confirmDiscard(A.editorDirty)) return
    A.selectedAutomationId = id
    const automation = A.automationById(id)
    A.editor = automation ? clone(automation) : A.blankAutomation()
    A.editorDirty = false
    A.selectedNodeId = 'trigger'
    A.restoreAutomationView(A.editor)
    A.error(''); A.status('')
    A.renderAutomationEditor()
    renderNavigation()
  }

  A.selectCustomNode = (id) => {
    if (id !== A.selectedCustomId && !confirmDiscard(A.customDirty)) return
    A.selectedCustomId = id
    const definition = A.customById(id)
    A.customEditor = definition ? clone(definition) : A.blankCustom()
    A.customDirty = false
    A.selectedCustomNodeId = 'input'
    A.customError(''); A.customStatus('')
    A.renderCustomEditor()
    renderNavigation()
  }

  function renderNavigation() {
    const automations = byId('automation-nav-list')
    automations.replaceChildren()
    for (const automation of A.library) {
      const button = makeEl('button', { class: `sub-nav-item${automation.id === A.selectedAutomationId ? ' active' : ''}`, type: 'button', 'data-automation-id': automation.id })
      button.append(makeEl('span', { class: 'status-dot scheduled' }), makeEl('span', { text: automation.name }), makeEl('span', { class: 'small', text: `r${automation.revision || 1}` }))
      button.addEventListener('click', () => { A.selectAutomation(automation.id); showPanel('automations') })
      automations.append(button)
    }
    const customs = byId('custom-nav-list')
    customs.replaceChildren()
    for (const definition of A.customLibrary) {
      const button = makeEl('button', { class: `sub-nav-item${definition.id === A.selectedCustomId ? ' active' : ''}`, type: 'button', 'data-custom-id': definition.id })
      button.append(makeEl('span', { class: 'status-dot scheduled' }), makeEl('span', { text: definition.name }), makeEl('span', { class: 'small', text: String(definition.returns.length) }))
      button.addEventListener('click', () => { A.selectCustomNode(definition.id); showPanel('custom'); A.fitCustomView() })
      customs.append(button)
    }
    byId('nav-automation-count').textContent = String(A.library.length)
    byId('nav-custom-count').textContent = String(A.customLibrary.length)
  }

  function fillTestBots() {
    for (const [id, selected] of [['automation-test-bot', A.testBotId], ['custom-test-bot', A.customTestBotId]]) {
      const select = byId(id)
      const previous = selected || select.value
      select.replaceChildren()
      if (!A.bots.length) select.append(makeEl('option', { value: '', text: 'Add a bot first' }))
      for (const bot of A.bots) select.append(makeEl('option', { value: bot.id, text: `${bot.name} (${bot.status || 'offline'})` }))
      const valid = A.bots.some((bot) => bot.id === previous) ? previous : A.bots[0] ? A.bots[0].id : ''
      select.value = valid
      if (id === 'automation-test-bot') A.testBotId = valid
      else A.customTestBotId = valid
    }
  }

  window.renderAutomationState = (state) => {
    latestState = state
    if (!A.catalog) loadCatalog()
    A.library = state.automations || []
    A.customLibrary = state.customNodes || []
    A.bots = state.bots || []
    if (A.selectedAutomationId && !A.automationById(A.selectedAutomationId)) {
      A.selectedAutomationId = null
      A.editorDirty = false
    }
    if (A.selectedCustomId && !A.customById(A.selectedCustomId)) {
      A.selectedCustomId = null
      A.customDirty = false
    }
    if (!A.selectedAutomationId && !A.editorDirty && A.library.length) A.selectedAutomationId = A.library[0].id
    if (!A.selectedCustomId && !A.customDirty && A.customLibrary.length) A.selectedCustomId = A.customLibrary[0].id
    if (A.catalog) {
      if (!A.editorDirty) {
        const selected = A.automationById(A.selectedAutomationId)
        A.editor = selected ? clone(selected) : A.blankAutomation()
      }
      if (shownAutomationId !== A.selectedAutomationId) {
        shownAutomationId = A.selectedAutomationId
        A.restoreAutomationView(A.editor)
      }
      if (!A.customDirty) {
        const selected = A.customById(A.selectedCustomId)
        A.customEditor = selected ? clone(selected) : A.blankCustom()
      }
    }
    renderNavigation()
    fillTestBots()
    if (!A.variablesDirty) resetVariables()
    if (A.catalog) {
      A.renderAutomationEditor()
      A.renderCustomEditor()
    }
    const bot = typeof selectedBot === 'function' ? selectedBot() : null
    if (bot) renderBotAutomations(bot)
  }

  window.automationPanelChanged = (name) => {
    if (name === 'automations') {
      A.renderAutomationEditor()
      loadRuns()
    }
    if (name === 'custom') { A.renderCustomEditor(); A.fitCustomView() }
  }

  byId('new-automation').addEventListener('click', () => {
    if (!A.catalog || !confirmDiscard(A.editorDirty)) return
    A.selectedAutomationId = null
    A.editor = A.blankAutomation()
    A.editorDirty = false
    A.selectedNodeId = 'trigger'
    shownAutomationId = null
    A.restoreAutomationView(A.editor)
    showPanel('automations')
    A.renderAutomationEditor()
    renderNavigation()
  })
  byId('new-custom-node').addEventListener('click', () => {
    if (A.catalog && confirmDiscard(A.customDirty)) A.openCustomSettings(null, true)
  })
  byId('automation-name').addEventListener('input', () => { A.editor.name = byId('automation-name').value; A.markDirty() })
  byId('custom-node-name').addEventListener('input', () => { A.customEditor.name = byId('custom-node-name').value; A.markCustomDirty() })
  byId('automation-test-bot').addEventListener('change', () => { A.testBotId = byId('automation-test-bot').value; resetVariables(); loadRuns() })
  byId('custom-test-bot').addEventListener('change', () => { A.customTestBotId = byId('custom-test-bot').value })

  byId('automation-save').addEventListener('click', async () => {
    if (!A.editor) return
    A.error(''); A.status('')
    try {
      const body = { name: A.editor.name, trigger: A.editor.trigger, nodes: A.editor.nodes, layout: A.editor.layout }
      const data = await api(A.selectedAutomationId ? `/api/automations/${encodeURIComponent(A.selectedAutomationId)}` : '/api/automations', {
        method: A.selectedAutomationId ? 'PATCH' : 'POST', body: JSON.stringify(body)
      })
      A.selectedAutomationId = data.automation.id
      A.editor = clone(data.automation)
      A.editorDirty = false
      await refresh()
      A.status('Automation saved. New runs use this revision; existing runs keep their snapshot.')
    } catch (err) { A.error(err.message) }
  })
  byId('automation-export').addEventListener('click', () => {
    if (!A.editor) return
    const exported = {
      format: 'mc-panel-automation',
      version: 1,
      name: A.editor.name,
      trigger: A.editor.trigger,
      nodes: A.editor.nodes,
      layout: { ...(A.editor.layout || {}), viewport: { ...A.automationView } }
    }
    const blob = new Blob([JSON.stringify(exported, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const slug = (A.editor.name || 'automation').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'automation'
    const anchor = makeEl('a', { href: url, download: `${slug}.automation.json` })
    document.body.append(anchor)
    anchor.click()
    anchor.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    A.status(`Exported ${anchor.download}`)
  })
  byId('automation-delete').addEventListener('click', async () => {
    if (!A.selectedAutomationId || !confirm('Delete this shared automation? Detach it from every bot first.')) return
    A.error('')
    try {
      await api(`/api/automations/${encodeURIComponent(A.selectedAutomationId)}`, { method: 'DELETE' })
      A.selectedAutomationId = null
      A.editorDirty = false
      A.editor = A.blankAutomation()
      await refresh()
    } catch (err) { A.error(err.message) }
  })

  byId('custom-node-settings').addEventListener('click', () => A.openCustomSettings(A.selectedCustomId))
  byId('custom-node-save').addEventListener('click', async () => {
    if (!A.customEditor) return
    A.customError(''); A.customStatus('')
    try {
      const body = clone(A.customEditor)
      delete body.revision; delete body.createdAt; delete body.updatedAt
      const data = await api(A.selectedCustomId ? `/api/custom-nodes/${encodeURIComponent(A.selectedCustomId)}` : '/api/custom-nodes', {
        method: A.selectedCustomId ? 'PATCH' : 'POST', body: JSON.stringify(body)
      })
      A.selectedCustomId = data.customNode.id
      A.customEditor = clone(data.customNode)
      A.customDirty = false
      await refresh()
      A.customStatus('Custom node saved with its inner graph and typed interface.')
    } catch (err) { A.customError(err.message) }
  })
  byId('custom-node-delete').addEventListener('click', async () => {
    if (!A.selectedCustomId || !confirm('Delete this custom node? Remove it from every automation first.')) return
    A.customError('')
    try {
      await api(`/api/custom-nodes/${encodeURIComponent(A.selectedCustomId)}`, { method: 'DELETE' })
      A.selectedCustomId = null
      A.customDirty = false
      A.customEditor = A.blankCustom()
      await refresh()
    } catch (err) { A.customError(err.message) }
  })

  // ---- shared node/block picker --------------------------------------------
  function pickerEntries(query) {
    const term = query.trim().toLowerCase()
    const entries = []
    const matches = (text) => !term || text.toLowerCase().includes(term)
    const add = (group, order, key, label, description, icon, tone, badge) => {
      if (matches(`${label} ${description} ${key} ${group}`)) entries.push({ group, order, key, label, description, icon, tone, badge })
    }
    const addControlsAndActions = () => {
      for (const spec of A.catalog.controls) {
        const visual = A.controlVisual(spec.kind)
        const group = spec.kind === 'if' ? 'Logic · Branching' : 'Logic · Loops'
        const description = spec.kind === 'if' ? 'Branch flow with True/False outputs and one Boolean condition.' : 'Bounded loop · minimum 250 ms between iterations.'
        add(group, spec.kind === 'if' ? 10 : 12, spec.kind, spec.label, description, visual.icon, visual.tone, spec.coverage || 'Panel')
      }
      const actionGroups = ['Mouse', 'Movement', 'Inventory']
      for (const type of A.catalog.playerActionTypes) {
        const spec = A.actionSpec(type)
        const info = A.playerActionInfo(type)
        add(`Actions · ${spec.group || 'Player'}`, 20 + Math.max(0, actionGroups.indexOf(spec.group || 'Mouse')), `action:${spec.type}`, spec.label, info.description || spec.label, info.icon, info.tone, spec.coverage || 'Core')
      }
      for (const [type, group, order] of [['command', 'Actions · Chat', 23], ['transfer_step', 'Actions · Inventory', 22], ['window_click_item', 'Actions · GUI', 24]]) {
        const spec = A.actionSpec(type)
        const visual = A.actionVisual(type)
        add(group, order, `action:${type}`, spec.label, visual.description, visual.icon, visual.tone, spec.coverage || 'Core')
      }
      for (const type of A.catalog.logicActionTypes) {
        const spec = A.actionSpec(type)
        const visual = A.actionVisual(type)
        const fields = (spec.fields || []).map((field) => field.label).join(', ') || 'run control'
        add('Logic · Variables & run control', 11, `action:${spec.type}`, spec.label, `Panel action · ${fields}`, visual.icon, visual.tone, spec.coverage || 'Panel')
      }
    }
    const addCustomLibrary = (customGraph) => {
      const selfId = customGraph ? A.selectedCustomId : null
      for (const definition of A.customLibrary) {
        if (definition.id === selfId) continue
        if (!customGraph) {
          const accepted = !definition.acceptedTriggers.length || definition.acceptedTriggers.includes(A.editor.trigger.type)
          if (!accepted) continue
        }
        add('Custom Nodes', 30, `custom:${definition.id}`, definition.name, definition.description || 'Custom inner graph', 'puzzle', 'violet', 'Custom')
      }
    }
    if (pickerTarget && pickerTarget.customGraph) {
      for (const [kind, label] of [['input', 'Input'], ['output', 'Output'], ['constant', 'Constant'], ['bot', 'Read bot values'], ['add', 'Add (+)'], ['subtract', 'Subtract (−)'], ['compare', 'Compare'], ['concat', 'Concat text']]) {
        const visual = A.customVisual(kind)
        add('Custom graph blocks', 0, kind, label, 'Typed inner-graph block', visual.icon, visual.tone, visual.kind)
      }
      addControlsAndActions()
      addCustomLibrary(true)
      return entries.sort((a, b) => a.order - b.order)
    }
    addControlsAndActions()
    addCustomLibrary(false)
    return entries.sort((a, b) => a.order - b.order)
  }

  function pickerButton(key) {
    return byId('node-picker-results').querySelector(`[data-picker-key="${CSS.escape(key)}"]`)
  }

  function renderPicker() {
    const host = byId('node-picker-results')
    host.replaceChildren()
    const entries = pickerEntries(byId('node-picker-search').value)
    if (!entries.length) {
      host.append(makeEl('div', { class: 'picker-empty' }, [makeEl('strong', { text: 'No matching nodes' }), makeEl('span', { text: 'Try “loop”, “inventory”, “left click”, or clear the search.' })]))
      byId('node-picker-hint').textContent = 'No nodes match your search'
      pickerActiveKey = null
      return
    }
    const groups = new Map()
    for (const entry of entries) {
      if (!groups.has(entry.group)) groups.set(entry.group, [])
      groups.get(entry.group).push(entry)
    }
    for (const [group, items] of groups) {
      const wrap = makeEl('div', { class: 'picker-group' })
      wrap.append(makeEl('div', { class: 'picker-group-title' }, [makeEl('span', { text: group }), document.createTextNode(` · ${items.length} node${items.length === 1 ? '' : 's'}`)]))
      const grid = makeEl('div', { class: 'picker-grid' })
      for (const entry of items) {
        const button = makeEl('button', { class: `picker-item${entry.key === pickerActiveKey ? ' active' : ''}`, type: 'button', 'data-picker-key': entry.key })
        button.append(A.iconSpan(entry.icon, `node-icon tone-${entry.tone}`))
        const copy = makeEl('div', { class: 'picker-item-copy' })
        const top = makeEl('div', { class: 'picker-item-top' })
        top.append(makeEl('strong', { text: entry.label }))
        if (entry.badge) top.append(makeEl('span', { class: 'picker-badges' }, [makeEl('span', { class: 'coverage', text: entry.badge })]))
        copy.append(top, makeEl('p', { text: entry.description }))
        button.append(copy)
        button.addEventListener('click', () => choosePickerEntry(entry.key))
        grid.append(button)
      }
      wrap.append(grid)
      host.append(wrap)
    }
    if (!entries.some((entry) => entry.key === pickerActiveKey)) pickerActiveKey = entries[0].key
    for (const entry of entries) pickerButton(entry.key).classList.toggle('active', entry.key === pickerActiveKey)
    byId('node-picker-hint').textContent = `${entries.length} ${pickerTarget && pickerTarget.customGraph ? 'blocks' : 'nodes'} · Enter adds the highlighted ${pickerTarget && pickerTarget.customGraph ? 'block' : 'node'}`
    const active = pickerButton(pickerActiveKey)
    if (active) active.scrollIntoView({ block: 'nearest' })
  }

  function movePickerActive(delta) {
    const buttons = [...byId('node-picker-results').querySelectorAll('.picker-item')]
    if (!buttons.length) return
    const index = Math.max(0, buttons.findIndex((button) => button.dataset.pickerKey === pickerActiveKey))
    pickerActiveKey = buttons[(index + delta + buttons.length) % buttons.length].dataset.pickerKey
    for (const button of buttons) button.classList.toggle('active', button.dataset.pickerKey === pickerActiveKey)
    const active = pickerButton(pickerActiveKey)
    if (active) active.scrollIntoView({ block: 'nearest' })
  }

  function closePicker() {
    byId('node-picker').hidden = true
    pickerTarget = null
  }

  function choosePickerEntry(key) {
    const target = pickerTarget
    closePicker()
    if (target.customGraph) { A.addCustomBlock(key); return }
    const node = A.makeAutomationNode(key)
    target.list.splice(target.index, 0, node)
    A.selectedNodeId = node.id
    A.markDirty()
    A.renderAutomationEditor()
    A.revealAutomationNode(node.id)
  }

  A.openNodePicker = (target) => {
    pickerTarget = target
    pickerActiveKey = null
    byId('node-picker-title').textContent = target.customGraph ? 'Add an inner-graph block' : 'Add a node'
    byId('node-picker-search').value = ''
    renderPicker()
    byId('node-picker').hidden = false
    byId('node-picker-search').focus()
  }
  byId('node-picker-search-icon').innerHTML = A.iconSvg('search')
  byId('node-picker-close').innerHTML = A.iconSvg('close')
  byId('automation-zoom-out').innerHTML = A.iconSvg('minus')
  byId('automation-zoom-in').innerHTML = A.iconSvg('plus')
  byId('automation-fit').innerHTML = A.iconSvg('fit')
  byId('automation-fit').setAttribute('aria-label', 'Fit workflow to view')
  byId('automation-run-close').innerHTML = A.iconSvg('close')
  byId('automation-run-close').addEventListener('click', () => { byId('automation-run-panel').hidden = true })
  byId('custom-run-close').innerHTML = A.iconSvg('close')
  byId('custom-run-close').addEventListener('click', () => { byId('custom-run-panel').hidden = true })
  byId('automation-add-node').addEventListener('click', () => A.openNodePicker({ list: A.editor.nodes, index: A.editor.nodes.length }))
  byId('custom-node-add-block').addEventListener('click', () => A.openNodePicker({ customGraph: true }))
  byId('node-picker-search').addEventListener('input', renderPicker)
  byId('node-picker-close').addEventListener('click', closePicker)
  byId('node-picker').addEventListener('pointerdown', (event) => { if (event.target === byId('node-picker')) closePicker() })
  document.addEventListener('keydown', (event) => {
    if (!byId('node-picker').hidden) {
      if (event.key === 'Escape') { closePicker(); return }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); movePickerActive(event.key === 'ArrowDown' ? 1 : -1); return }
      if (event.key === 'Enter' && pickerActiveKey) { event.preventDefault(); choosePickerEntry(pickerActiveKey); return }
    }
    if (event.key !== 'Escape') return
    if (!byId('custom-settings-modal').hidden) A.closeCustomSettings()
  })

  // ---- dry runs, variables, and run history --------------------------------
  function renderRunOverlay(panelId, statusId, logId, status, lines) {
    const panel = byId(panelId)
    if (!panel) return
    panel.hidden = false
    byId(statusId).textContent = status
    const log = byId(logId)
    log.replaceChildren()
    const items = lines.length ? lines : ['No steps recorded.']
    for (const line of items) {
      const text = typeof line === 'string' ? line : line.text
      const tone = typeof line === 'string' ? (/^(Error|Connection rejected)|failed/i.test(line) ? 'err' : '') : line.tone
      log.append(makeEl('div', { class: `run-line${tone ? ` ${tone}` : ''}`.trim(), text: String(text) }))
    }
  }

  async function dryRun() {
    const bot = A.currentTestBot()
    if (!bot) { A.error('Add and select a bot for the dry run.'); return }
    A.error('')
    byId('automation-test-output').textContent = 'Simulating on the agent…'
    renderRunOverlay('automation-run-panel', 'automation-run-status', 'automation-run-log', 'Running…', ['Simulating on the agent…'])
    showPanel('automations')
    try {
      const data = await api(`/api/bots/${encodeURIComponent(bot.id)}/automation-dry-run`, {
        method: 'POST',
        body: JSON.stringify({ automation: { name: A.editor.name, trigger: A.editor.trigger, nodes: A.editor.nodes }, triggerData: A.parseJson('automation-test-sample') })
      })
      byId('automation-test-output').textContent = JSON.stringify({ status: data.run.status, error: data.run.error, steps: data.run.steps }, null, 2)
      const lines = (data.run.steps || []).map((step) => step.message)
      if (data.run.error) lines.push({ text: `Error: ${data.run.error}`, tone: 'err' })
      renderRunOverlay('automation-run-panel', 'automation-run-status', 'automation-run-log', data.run.status === 'failed' ? 'Failed' : data.run.status.charAt(0).toUpperCase() + data.run.status.slice(1), lines)
    } catch (err) {
      byId('automation-test-output').textContent = ''
      renderRunOverlay('automation-run-panel', 'automation-run-status', 'automation-run-log', 'Failed', [{ text: err.message, tone: 'err' }])
      A.error(err.message)
    }
  }
  byId('automation-test').addEventListener('click', dryRun)
  byId('automation-dry-run').addEventListener('click', dryRun)

  function resetVariables() {
    const bot = A.currentTestBot()
    A.variableRows = bot ? Object.entries(bot.variables || {}).map(([name, value]) => ({ name, type: typeof value, value })) : []
    A.variablesDirty = false
    renderVariables()
  }

  function renderVariables() {
    const host = byId('automation-variable-list')
    host.replaceChildren()
    A.variableRows.forEach((row, index) => {
      const item = makeEl('div', { class: 'row variable-row' })
      const name = makeEl('input', { placeholder: 'name', 'aria-label': 'Variable name' })
      name.value = row.name
      name.addEventListener('input', () => { row.name = name.value; A.variablesDirty = true })
      const type = makeEl('select', { 'aria-label': 'Variable type' })
      for (const value of ['string', 'number', 'boolean']) type.append(makeEl('option', { value, text: value }))
      type.value = row.type
      type.addEventListener('change', () => { row.type = type.value; row.value = row.type === 'number' ? 0 : row.type === 'boolean' ? false : ''; A.variablesDirty = true; renderVariables() })
      let value
      if (row.type === 'boolean') {
        value = makeEl('select', { 'aria-label': 'Variable value' })
        value.append(makeEl('option', { value: 'true', text: 'true' }), makeEl('option', { value: 'false', text: 'false' }))
        value.value = String(row.value)
        value.addEventListener('change', () => { row.value = value.value === 'true'; A.variablesDirty = true })
      } else {
        value = makeEl('input', { type: row.type === 'number' ? 'number' : 'text', 'aria-label': 'Variable value' })
        value.value = row.value
        value.addEventListener('input', () => { row.value = row.type === 'number' ? Number(value.value) : value.value; A.variablesDirty = true })
      }
      const remove = makeEl('button', { class: 'danger small-button', type: 'button', text: 'Remove' })
      remove.addEventListener('click', () => { A.variableRows.splice(index, 1); A.variablesDirty = true; renderVariables() })
      item.append(name, type, value, remove)
      host.append(item)
    })
  }
  byId('automation-add-variable').addEventListener('click', () => { A.variableRows.push({ name: '', type: 'string', value: '' }); A.variablesDirty = true; renderVariables() })
  byId('automation-save-variables').addEventListener('click', async () => {
    const bot = A.currentTestBot()
    if (!bot) return
    const variables = {}
    for (const row of A.variableRows) {
      if (!row.name) { A.error('Every saved variable needs a name.'); return }
      if (Object.prototype.hasOwnProperty.call(variables, row.name)) { A.error(`Duplicate variable: ${row.name}`); return }
      variables[row.name] = row.value
    }
    try {
      await api(`/api/bots/${encodeURIComponent(bot.id)}/variables`, { method: 'PUT', body: JSON.stringify({ variables }) })
      A.variablesDirty = false
      A.status('Saved variables updated.')
      await refresh()
    } catch (err) { A.error(err.message) }
  })

  async function loadRuns() {
    const botId = A.testBotId
    const host = byId('automation-run-list')
    if (!botId) { host.replaceChildren(); return }
    try {
      const data = await api(`/api/bots/${encodeURIComponent(botId)}/automation-runs`)
      if (botId !== A.testBotId) return
      host.replaceChildren()
      if (!data.runs.length) { host.append(makeEl('p', { class: 'muted small', text: 'No runs recorded for this bot since agent start.' })); return }
      for (const run of data.runs) {
        const details = makeEl('details', { class: 'run-record' })
        details.append(makeEl('summary', { text: `${run.automationName} · ${run.origin.kind}:${run.trigger.type} · ${run.status} · ${new Date(run.startedAt).toLocaleString()}` }))
        if (run.error) details.append(makeEl('p', { class: 'error small', text: run.error }))
        details.append(makeEl('pre', { class: 'run-output', text: run.steps.map((step) => `${new Date(step.at).toLocaleTimeString()} ${step.message}`).join('\n') }))
        if (run.status === 'running') {
          const cancel = makeEl('button', { class: 'danger', type: 'button', text: 'Cancel run' })
          cancel.addEventListener('click', async () => {
            await api(`/api/bots/${encodeURIComponent(botId)}/automation-runs/${encodeURIComponent(run.id)}/cancel`, { method: 'POST', body: '{}' })
            await loadRuns()
          })
          details.append(cancel)
        }
        host.append(details)
      }
    } catch (err) { A.error(err.message) }
  }
  byId('automation-refresh-runs').addEventListener('click', loadRuns)
  window.automationRunChanged = (data) => {
    if (!data || data.botId !== A.testBotId) return
    clearTimeout(runRefreshTimer)
    runRefreshTimer = setTimeout(loadRuns, 100)
  }

  // ---- real bot attachments -------------------------------------------------
  async function renderBotAutomations(bot) {
    const host = byId('bot-automations-content')
    host.replaceChildren()
    const card = makeEl('section', { class: 'card bot-assignment', 'data-bot-card': bot.id })
    card.append(makeEl('div', { class: 'bot-assignment-head' }, [makeEl('div', { class: 'grow' }, [makeEl('h3', { text: `Automations for ${bot.name}` }), makeEl('p', { class: 'muted small', text: 'Attach existing shared automations. Enabled attachments react to their triggers on this bot.' })])]))
    const attached = new Map((bot.automationAttachments || []).map((item) => [item.automationId, item]))
    const available = A.library.filter((automation) => !attached.has(automation.id))
    const attachRow = makeEl('div', { class: 'row' })
    const select = makeEl('select', { 'aria-label': `Automation to attach to ${bot.name}` })
    if (!available.length) select.append(makeEl('option', { value: '', text: A.library.length ? 'All automations are attached' : 'Create an automation first' }))
    for (const automation of available) select.append(makeEl('option', { value: automation.id, text: automation.name }))
    const attach = makeEl('button', { type: 'button', text: 'Attach' })
    attach.disabled = !available.length
    attach.addEventListener('click', async () => {
      if (!select.value) return
      try {
        await api(`/api/bots/${encodeURIComponent(bot.id)}/automations/${encodeURIComponent(select.value)}`, { method: 'PUT', body: JSON.stringify({ enabled: true }) })
        await refresh()
      } catch (err) { showError(byId('bot-error'), err.message) }
    })
    attachRow.append(select, attach)
    card.append(attachRow)
    const list = makeEl('div', { class: 'attachment-list' })
    if (!attached.size) list.append(makeEl('p', { class: 'muted small', text: 'No automations assigned to this bot.' }))
    for (const automation of A.library) {
      const attachment = attached.get(automation.id)
      if (!attachment) continue
      const row = makeEl('div', { class: 'row item', 'data-assigned-automation': automation.id })
      row.append(makeEl('div', { class: 'grow' }, [makeEl('strong', { text: automation.name }), makeEl('div', { class: 'muted small', text: `${automation.trigger.type} · rev ${automation.revision || 1}` })]))
      const enabledLabel = makeEl('label', { text: 'Enabled' })
      const enabled = makeEl('input', { type: 'checkbox', 'aria-label': `Enable ${automation.name}` })
      enabled.checked = attachment.enabled
      enabled.addEventListener('change', async () => {
        try {
          await api(`/api/bots/${encodeURIComponent(bot.id)}/automations/${encodeURIComponent(automation.id)}`, { method: 'PATCH', body: JSON.stringify({ enabled: enabled.checked }) })
          await refresh()
        } catch (err) { showError(byId('bot-error'), err.message) }
      })
      row.append(enabledLabel, enabled)
      if (attachment.enabled && automation.trigger.type === 'run') {
        const run = makeEl('button', { class: 'ghost', type: 'button', text: 'Run' })
        run.addEventListener('click', async () => {
          try {
            await api(`/api/bots/${encodeURIComponent(bot.id)}/automations/${encodeURIComponent(automation.id)}/run`, { method: 'POST', body: '{}' })
            A.testBotId = bot.id
            byId('automation-test-bot').value = bot.id
            await loadRuns()
          } catch (err) { showError(byId('bot-error'), err.message) }
        })
        row.append(run)
      }
      const remove = makeEl('button', { class: 'danger', type: 'button', text: 'Remove' })
      remove.addEventListener('click', async () => {
        try {
          await api(`/api/bots/${encodeURIComponent(bot.id)}/automations/${encodeURIComponent(automation.id)}`, { method: 'DELETE' })
          await refresh()
        } catch (err) { showError(byId('bot-error'), err.message) }
      })
      row.append(remove)
      list.append(row)
    }
    card.append(list)
    host.append(card)
  }

  window.renderBotAutomations = renderBotAutomations

  byId('custom-node-test').addEventListener('click', async () => {
    const bot = A.bots.find((item) => item.id === A.customTestBotId)
    if (!bot) { A.customError('Add and select a bot for the custom node test.'); return }
    A.customError(''); A.customStatus('')
    byId('custom-test-output').textContent = 'Evaluating inner graph on the agent…'
    renderRunOverlay('custom-run-panel', 'custom-run-status', 'custom-run-log', 'Running…', ['Evaluating inner graph on the agent…'])
    try {
      const data = await api('/api/custom-nodes/test', {
        method: 'POST',
        body: JSON.stringify({ botId: bot.id, customNode: A.customEditor, triggerData: A.parseJson('custom-test-sample'), params: A.parseJson('custom-test-params') })
      })
      byId('custom-test-output').textContent = [...data.logs, '', JSON.stringify(data.values, null, 2)].join('\n')
      renderRunOverlay('custom-run-panel', 'custom-run-status', 'custom-run-log', 'Completed', data.logs)
      A.customStatus('Values computed from the inner graph by the agent, not placeholders.')
    } catch (err) {
      byId('custom-test-output').textContent = ''
      renderRunOverlay('custom-run-panel', 'custom-run-status', 'custom-run-log', 'Failed', [{ text: err.message, tone: 'err' }])
      A.customError(err.message)
    }
  })

  function loadCatalog() {
    if (catalogReady || A.catalog) return catalogReady
    catalogReady = api('/api/automation-catalog').then((catalog) => {
      A.catalog = catalog
      if (!A.editor) A.editor = A.blankAutomation()
      if (!A.customEditor) A.customEditor = A.blankCustom()
      if (latestState) renderAutomationState(latestState)
      A.renderAutomationEditor()
      A.renderCustomEditor()
    }).catch((err) => {
      catalogReady = null
      A.error(err.message)
      A.customError(err.message)
    })
    return catalogReady
  }
  if (!byId('app-view').hidden) loadCatalog()
})()
