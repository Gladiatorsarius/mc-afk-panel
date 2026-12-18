'use strict'

const { AutomationEngine, RunCancelled, ownValue } = require('./automation-engine')
const { CATALOG, LIMITS, validateAutomation, validateVariables } = require('./automation-catalog')
const { validateCustomNode, sampleCustomParams, runCustomGraph, customNodeReferences, assertCustomGraphsAcyclic, MAX_CUSTOM_DEPTH, automationUsesCustomNode } = require('./custom-nodes')
const { attachSession, botOperand, coreAction, position } = require('./mineflayer-automation')
const webhooks = require('./webhooks')

const clone = (value) => JSON.parse(JSON.stringify(value))
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key)
const safeVariable = (name) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) && !['__proto__', 'prototype', 'constructor'].includes(name)
const normalizedItem = (name) => String(name || '').replace(/^minecraft:/, '')
const CUSTOM_TRIGGER_TYPES = new Set(CATALOG.triggers.map((trigger) => trigger.type))

function matchesText(text, operator, expected) {
  if (!expected) return true
  if (operator === 'equals') return text === expected
  if (operator === 'startsWith') return text.startsWith(expected)
  if (operator === 'endsWith') return text.endsWith(expected)
  return text.includes(expected)
}

class AutomationManager {
  constructor({ state, save, saveNow, changed, log, emit, logBot, newId, joinDelay, command, reconnect, stop }) {
    this.state = state
    if (!Array.isArray(this.state.customNodes)) this.state.customNodes = []
    this.save = save
    this.saveNow = saveNow
    this.changed = changed
    this.log = log
    this.emit = emit
    this.logBot = logBot || ((bot, line) => log(`[bot ${bot.name}] ${line}`))
    this.newId = newId
    this.joinDelay = joinDelay
    this.command = command
    this.reconnect = reconnect
    this.stop = stop
    this.engine = new AutomationEngine({ maxSteps: LIMITS.maxSteps })
    this.sessions = new Map()
    this.active = new Map()
    this.history = new Map()
    this.toggles = new Map()
    this.shuttingDown = false
  }

  catalog() {
    return CATALOG
  }

  attach(bot, client) {
    const previous = this.sessions.get(bot.id)
    if (previous) {
      this.cancelBot(bot.id)
      previous.cleanup()
    }
    const session = attachSession(this, bot, client)
    this.sessions.set(bot.id, session)
    return session
  }

  createAutomation(input) {
    const definition = validateAutomation(input, this.state.customNodes || [])
    const now = Date.now()
    const automation = { id: this.newId(), ...definition, revision: 1, createdAt: now, updatedAt: now }
    this.state.automations.push(automation)
    this.saveNow()
    this.changed()
    return automation
  }

  updateAutomation(automation, input) {
    const definition = validateAutomation(input, this.state.customNodes || [])
    Object.assign(automation, definition, { revision: (automation.revision || 0) + 1, updatedAt: Date.now() })
    this.saveNow()
    this.changed()
    return automation
  }

  deleteAutomation(automation) {
    if (this.state.bots.some((bot) => bot.automationAttachments.some((attachment) => attachment.automationId === automation.id))) {
      const err = new Error('automation is attached to one or more bots; detach it first')
      err.code = 'ATTACHED'
      throw err
    }
    this.cancelAutomation(null, automation.id)
    this.state.automations = this.state.automations.filter((item) => item.id !== automation.id)
    this.saveNow()
    this.changed()
  }

  customContext(customNodes = this.state.customNodes) {
    return { validTriggers: CUSTOM_TRIGGER_TYPES, customNodes }
  }

  createCustomNode(input) {
    const definition = validateCustomNode({ ...input, id: 'pending' }, this.customContext())
    assertCustomGraphsAcyclic([...this.state.customNodes, { ...definition, id: 'pending' }])
    const now = Date.now()
    const customNode = { ...definition, id: this.newId(), revision: 1, createdAt: now, updatedAt: now }
    this.state.customNodes.push(customNode)
    this.saveNow()
    this.changed()
    return customNode
  }

  updateCustomNode(customNode, input) {
    const definition = validateCustomNode({ ...input, id: customNode.id }, this.customContext())
    const candidates = this.state.customNodes.map((item) => item.id === customNode.id ? definition : item)
    assertCustomGraphsAcyclic(candidates)
    for (const automation of this.state.automations) validateAutomation(automation, candidates)
    Object.assign(customNode, definition, { revision: (customNode.revision || 0) + 1, updatedAt: Date.now() })
    this.saveNow()
    this.changed()
    return customNode
  }

  deleteCustomNode(customNode) {
    if (this.state.automations.some((automation) => automationUsesCustomNode(automation.nodes, customNode.id))) {
      const err = new Error('custom node is used by one or more automations; remove those nodes first')
      err.code = 'ATTACHED'
      throw err
    }
    if (this.state.customNodes.some((item) => item.id !== customNode.id && customNodeReferences(item).includes(customNode.id))) {
      const err = new Error('custom node is used by another custom node; remove those references first')
      err.code = 'ATTACHED'
      throw err
    }
    this.state.customNodes = this.state.customNodes.filter((item) => item.id !== customNode.id)
    this.saveNow()
    this.changed()
  }

  async testCustomNode(bot, input, triggerData, params) {
    const definition = validateCustomNode({ ...input, id: 'test' }, this.customContext())
    const values = sampleCustomParams(definition, params)
    const trigger = triggerData && typeof triggerData === 'object' && !Array.isArray(triggerData) ? triggerData : {}
    const automation = { id: 'custom-test', name: definition.name || 'Custom node test', revision: 0, trigger: { type: 'run', config: {} }, nodes: [] }
    const run = this.makeRun(bot, automation, {
      dryRun: true,
      trigger: { ...trigger, type: trigger.type || 'run' },
      origin: { kind: 'dry-run', channel: trigger.channel || 'panel', sender: trigger.sender || 'panel' },
      locals: {}
    })
    run.customNodes.push(definition)
    let result
    try {
      result = await runCustomGraph(this, definition, {
        run,
        trigger,
        params: values,
        botOperand: (path, item) => {
          const session = this.sessions.get(bot.id)
          if (session && session.client) return botOperand(session.client, path, item)
          if (hasOwn(trigger, path)) return trigger[path]
          return botOperand(null, path, item)
        }
      })
    } catch (err) {
      if (!(err instanceof RunCancelled) && !run.cancelled) throw err
      result = { values: {}, logs: [] }
    }
    return { values: result.values, logs: [...run.steps.map((step) => step.message), ...result.logs] }
  }

  attachAutomation(bot, automation, enabled) {
    if (typeof enabled !== 'boolean') throw new Error('enabled must be boolean')
    const existing = bot.automationAttachments.find((attachment) => attachment.automationId === automation.id)
    if (existing) existing.enabled = enabled
    else bot.automationAttachments.push({ automationId: automation.id, enabled })
    if (!enabled) {
      this.cancelAutomation(bot.id, automation.id)
      this.clearAttachmentState(bot.id, automation.id)
    }
    this.saveNow()
    this.changed()
    return bot.automationAttachments.find((attachment) => attachment.automationId === automation.id)
  }

  detachAutomation(bot, automation) {
    const before = bot.automationAttachments.length
    bot.automationAttachments = bot.automationAttachments.filter((attachment) => attachment.automationId !== automation.id)
    if (bot.automationAttachments.length === before) throw new Error('automation is not attached to this bot')
    this.cancelAutomation(bot.id, automation.id)
    this.clearAttachmentState(bot.id, automation.id)
    this.saveNow()
    this.changed()
  }

  clearAttachmentState(botId, automationId) {
    const session = this.sessions.get(botId)
    if (!session) return
    for (const map of [session.thresholds, session.areas, session.cooldowns, session.intervals]) map.delete(automationId)
  }

  setVariables(bot, input) {
    bot.variables = validateVariables(input)
    this.saveNow()
    this.changed()
    return bot.variables
  }

  enabledAutomations(bot, type) {
    const result = []
    for (const attachment of bot.automationAttachments) {
      if (!attachment.enabled) continue
      const automation = this.state.automations.find((item) => item.id === attachment.automationId)
      if (automation && (!type || automation.trigger.type === type)) result.push(automation)
    }
    return result
  }

  dispatch(bot, session, type, metadata = {}, locals = null) {
    for (const automation of this.enabledAutomations(bot, type)) {
      const matched = this.triggerMatches(bot, session, automation, metadata)
      if (matched === false) continue
      this.startRun(bot, automation, {
        session,
        trigger: { ...metadata, type },
        origin: { kind: 'trigger', channel: metadata.channel || null, sender: metadata.sender || null },
        locals: locals || matched || {}
      })
    }
  }

  triggerMatches(bot, session, automation, data) {
    const config = automation.trigger.config
    switch (automation.trigger.type) {
      case 'chat_message': {
        if (config.channel !== 'both' && config.channel !== data.channel) return false
        if (config.senders.length && !config.senders.includes(data.sender)) return false
        if (!matchesText(data.text, config.matchOperator, config.matchText)) return false
        const locals = {}
        if (config.capturePrefix && config.captureVariable && data.text.startsWith(config.capturePrefix)) {
          if (!safeVariable(config.captureVariable)) throw new Error('invalid capture variable name')
          locals[config.captureVariable] = data.text.slice(config.capturePrefix.length)
        }
        return locals
      }
      case 'system_message':
      case 'action_bar':
      case 'title_message': return matchesText(data.text, config.matchOperator, config.matchText) ? {} : false
      case 'player_joined':
      case 'player_left': return !config.player || config.player === data.player ? {} : false
      case 'entity_nearby': {
        if (data.distance === null || data.distance > config.maxDistance) return false
        if (!config.entity) return {}
        const wanted = config.entity.toLowerCase()
        return [data.entityType, data.entityName].some((value) => String(value || '').toLowerCase() === wanted) ? {} : false
      }
      case 'item_collected':
      case 'held_item_changed': return !config.item || normalizedItem(config.item) === normalizedItem(data.item) ? {} : false
      case 'block_changed': {
        if (config.newBlock && normalizedItem(config.newBlock) !== normalizedItem(data.newBlock)) return false
        if (config.usePosition && (!data.position || data.position.x !== config.x || data.position.y !== config.y || data.position.z !== config.z)) return false
        return {}
      }
      case 'container_opened':
        if (config.windowType && config.windowType !== data.windowType) return false
        if (config.title && !data.title.includes(config.title)) return false
        return {}
      case 'sound': {
        if (config.sound !== data.sound && config.sound !== String(data.soundId)) return false
        if (config.category && config.category !== data.category) return false
        if (!(data.distance <= config.maxDistance)) return false
        if (config.volumeMin !== null && data.volume < config.volumeMin) return false
        if (config.volumeMax !== null && data.volume > config.volumeMax) return false
        if (config.pitchMin !== null && data.pitch < config.pitchMin) return false
        if (config.pitchMax !== null && data.pitch > config.pitchMax) return false
        const now = Date.now()
        const previous = session.cooldowns.get(automation.id) || 0
        if (now - previous < config.cooldownMs) return false
        session.cooldowns.set(automation.id, now)
        return {}
      }
      default: return {}
    }
  }

  chatEvent(bot, session, channel, sender, text) {
    if (sender && sender === session.client.username) return
    const data = { channel, sender, text }
    for (const waiter of [...session.waiters]) {
      const config = waiter.config
      if (config.replyChannel !== 'both' && config.replyChannel !== channel) continue
      if (config.replySender && config.replySender !== sender) continue
      if (!matchesText(text, config.replyMatchOperator, config.replyMatchText)) continue
      let stripped = text
      if (config.replyStripPrefix && stripped.startsWith(config.replyStripPrefix)) stripped = stripped.slice(config.replyStripPrefix.length)
      waiter.resolve({ text: stripped.trim(), sender, channel })
    }
    this.dispatch(bot, session, 'chat_message', data)
  }

  soundEvent(bot, session, data) {
    this.dispatch(bot, session, 'sound', data)
  }

  thresholdEvent(bot, session, metric, value) {
    for (const automation of this.enabledAutomations(bot, 'threshold')) {
      const config = automation.trigger.config
      if (config.metric !== metric) continue
      const passed = config.comparison === 'below' ? value < config.value : value > config.value
      const previous = session.thresholds.get(automation.id)
      session.thresholds.set(automation.id, passed)
      if (passed && previous !== true) {
        this.startRun(bot, automation, {
          session,
          trigger: { type: 'threshold', metric, value, threshold: config.value, comparison: config.comparison },
          origin: { kind: 'trigger', channel: null, sender: null },
          locals: {}
        })
      }
    }
  }

  areaEvent(bot, session) {
    if (!session.client.entity || !session.client.entity.position) return
    const current = session.client.entity.position
    for (const automation of this.enabledAutomations(bot, 'area')) {
      const config = automation.trigger.config
      const dx = current.x - config.x
      const dy = current.y - config.y
      const dz = current.z - config.z
      const inside = Math.sqrt(dx * dx + dy * dy + dz * dz) <= config.radius
      const previous = session.areas.get(automation.id)
      session.areas.set(automation.id, inside)
      if (previous === undefined || previous === inside) continue
      if ((config.event === 'enter' && inside) || (config.event === 'leave' && !inside)) {
        this.startRun(bot, automation, {
          session,
          trigger: { type: 'area', event: inside ? 'enter' : 'leave', position: position(current), radius: config.radius },
          origin: { kind: 'trigger', channel: null, sender: null },
          locals: {}
        })
      }
    }
  }

  tick(bot, client) {
    const session = this.sessions.get(bot.id)
    if (!session || session.closed || session.client !== client) return
    const now = Date.now()
    const currentTime = client.time && Number.isFinite(client.time.time) ? client.time.time : null
    for (const automation of this.enabledAutomations(bot)) {
      const config = automation.trigger.config
      if (automation.trigger.type === 'interval') {
        const next = session.intervals.get(automation.id)
        if (next === undefined) session.intervals.set(automation.id, now + config.intervalMs)
        else if (now >= next) {
          session.intervals.set(automation.id, now + config.intervalMs)
          this.startRun(bot, automation, {
            session,
            trigger: { type: 'interval', at: now, intervalMs: config.intervalMs },
            origin: { kind: 'trigger', channel: null, sender: null },
            locals: {}
          })
        }
      } else if (automation.trigger.type === 'minecraft_time' && currentTime !== null && session.lastTime !== null && currentTime >= session.lastTime) {
        const target = config.timeOfDay
        if (Math.floor((currentTime - target) / 24000) > Math.floor((session.lastTime - target) / 24000)) {
          this.startRun(bot, automation, {
            session,
            trigger: { type: 'minecraft_time', time: currentTime, timeOfDay: ((currentTime % 24000) + 24000) % 24000 },
            origin: { kind: 'trigger', channel: null, sender: null },
            locals: {}
          })
        }
      }
    }
    if (currentTime !== null) session.lastTime = currentTime
  }

  clientEnded(bot, session, reason) {
    if (this.sessions.get(bot.id) !== session) return
    this.cancelBot(bot.id)
    this.sessions.delete(bot.id)
    session.cleanup()
    if (!this.shuttingDown) this.dispatch(bot, null, 'bot_disconnected', { reason: String(reason || '').slice(0, 2000) })
  }

  removeBot(bot) {
    this.cancelBot(bot.id)
    const session = this.sessions.get(bot.id)
    if (session) session.cleanup()
    this.sessions.delete(bot.id)
    this.history.delete(bot.id)
  }

  shutdown() {
    this.shuttingDown = true
    for (const run of [...this.active.values()]) this.cancelRunObject(run)
    for (const session of this.sessions.values()) session.cleanup()
    this.sessions.clear()
    this.toggles.clear()
  }

  toggleKey(run, node) {
    return `${run.bot.id}:${run.automation.id}:${node.id}`
  }

  toggleEnter(run, node) {
    const key = this.toggleKey(run, node)
    const toggles = run.dryRun ? run.dryToggles : this.toggles
    const existing = toggles.get(key)
    if (existing && existing !== run) {
      if (!run.dryRun) this.cancelRunObject(existing)
      toggles.delete(key)
      return false
    }
    toggles.set(key, run)
    return true
  }

  toggleExit(run, node) {
    const key = this.toggleKey(run, node)
    const toggles = run.dryRun ? run.dryToggles : this.toggles
    if (toggles.get(key) === run) toggles.delete(key)
  }

  runSnapshot(run) {
    return {
      id: run.id,
      botId: run.bot.id,
      automationId: run.automation.id,
      automationName: run.automation.name,
      revision: run.automation.revision,
      trigger: clone(run.trigger),
      origin: clone(run.origin),
      status: run.status,
      startedAt: run.startedAt,
      endedAt: run.endedAt || null,
      error: run.error || null,
      dryRun: !!run.dryRun,
      steps: clone(run.steps)
    }
  }

  makeRun(bot, automation, options) {
    const dryRun = !!options.dryRun
    const session = options.session || this.sessions.get(bot.id) || null
    return {
      id: dryRun ? `dry-${this.newId()}` : this.newId(),
      bot,
      automation: clone(automation),
      customNodes: clone(this.state.customNodes || []),
      session,
      trigger: clone(options.trigger || { type: automation.trigger.type }),
      origin: Object.freeze(clone(options.origin || { kind: 'trigger', channel: null, sender: null })),
      saved: dryRun ? clone(bot.variables) : bot.variables,
      locals: clone(options.locals || {}),
      steps: [],
      waiters: new Set(),
      cleanup: new Set(),
      dryToggles: dryRun ? new Map() : null,
      dryRun,
      customDepth: 0,
      stepCount: 0,
      elapsed: 0,
      cancelled: false,
      status: 'running',
      startedAt: Date.now(),
      endedAt: null,
      error: null
    }
  }

  effects() {
    return {
      action: (current, node) => this.executeAction(current, node),
      custom: (current, node) => this.executeCustomNode(current, node),
      botOperand: (current, path, item) => botOperand(current.session && current.session.client, path, item),
      toggleEnter: (current, node) => this.toggleEnter(current, node),
      toggleExit: (current, node) => this.toggleExit(current, node)
    }
  }

  startRun(bot, automation, options = {}) {
    const activeForBot = [...this.active.values()].filter((run) => run.bot.id === bot.id).length
    const run = this.makeRun(bot, automation, options)
    if (activeForBot >= LIMITS.maxActiveRuns) {
      run.status = 'failed'
      run.error = `bot already has ${LIMITS.maxActiveRuns} active automation runs`
      run.endedAt = Date.now()
      this.engine.log(run, run.error)
      this.recordRun(run)
      return this.runSnapshot(run)
    }
    this.active.set(run.id, run)
    this.emitRun(run)
    Promise.resolve().then(() => this.engine.execute(run, this.effects())).then(() => {
      run.status = run.cancelled ? 'cancelled' : 'succeeded'
    }).catch((err) => {
      if (err instanceof RunCancelled || run.cancelled) {
        run.status = 'cancelled'
      } else {
        run.status = 'failed'
        run.error = String(err && err.message ? err.message : err).slice(0, 2000)
        this.engine.log(run, `Error: ${run.error}`)
      }
    }).finally(() => this.finishRun(run))
    return this.runSnapshot(run)
  }

  finishRun(run) {
    run.endedAt = Date.now()
    this.active.delete(run.id)
    for (const [key, owner] of this.toggles) if (owner === run) this.toggles.delete(key)
    for (const cancel of [...run.cleanup]) {
      try { cancel() } catch {}
    }
    run.cleanup.clear()
    this.recordRun(run)
  }

  recordRun(run) {
    if (run.dryRun) return
    const history = this.history.get(run.bot.id) || []
    history.push(this.runSnapshot(run))
    if (history.length > LIMITS.maxRunHistory) history.shift()
    this.history.set(run.bot.id, history)
    this.emitRun(run)
  }

  emitRun(run) {
    if (!run.dryRun) this.emit('automation-run', { botId: run.bot.id, run: this.runSnapshot(run) })
  }

  listRuns(bot) {
    const active = [...this.active.values()].filter((run) => run.bot.id === bot.id).map((run) => this.runSnapshot(run))
    return [...active, ...(this.history.get(bot.id) || [])].sort((a, b) => b.startedAt - a.startedAt)
  }

  cancelRunObject(run) {
    if (!run || run.status !== 'running' || run.cancelled) return
    run.cancelled = true
    for (const cancel of [...run.waiters, ...run.cleanup]) {
      try { cancel() } catch {}
    }
    run.waiters.clear()
    run.cleanup.clear()
  }

  cancelRun(bot, runId) {
    const run = this.active.get(runId)
    if (!run || run.bot.id !== bot.id) throw new Error('active run not found')
    this.cancelRunObject(run)
  }

  cancelAutomation(botId, automationId) {
    for (const run of this.active.values()) {
      if (run.automation.id === automationId && (!botId || run.bot.id === botId)) this.cancelRunObject(run)
    }
    for (const [key, run] of this.toggles) {
      if (run.automation.id === automationId && (!botId || run.bot.id === botId)) this.toggles.delete(key)
    }
  }

  cancelBot(botId) {
    for (const run of this.active.values()) if (run.bot.id === botId) this.cancelRunObject(run)
    for (const [key, run] of this.toggles) if (run.bot.id === botId) this.toggles.delete(key)
  }

  manualRun(bot, automation) {
    if (automation.trigger.type !== 'run') throw new Error('automation does not have a Run trigger')
    const attachment = bot.automationAttachments.find((item) => item.automationId === automation.id && item.enabled)
    if (!attachment) throw new Error('automation is not attached and enabled for this bot')
    return this.startRun(bot, automation, {
      trigger: { type: 'run', channel: 'panel', sender: 'panel' },
      origin: { kind: 'manual', channel: 'panel', sender: 'panel' },
      locals: {}
    })
  }

  async dryRun(bot, input, triggerData = {}) {
    const definition = validateAutomation(input, this.state.customNodes || [])
    const automation = { id: 'dry-run', revision: 0, createdAt: Date.now(), updatedAt: Date.now(), ...definition }
    const trigger = { ...(triggerData && typeof triggerData === 'object' && !Array.isArray(triggerData) ? triggerData : {}), type: automation.trigger.type }
    const run = this.makeRun(bot, automation, {
      dryRun: true,
      trigger,
      origin: { kind: 'dry-run', channel: trigger.channel || 'panel', sender: trigger.sender || 'panel' },
      locals: {}
    })
    try {
      await this.engine.execute(run, this.effects())
      run.status = run.cancelled ? 'cancelled' : 'succeeded'
    } catch (err) {
      run.status = err instanceof RunCancelled || run.cancelled ? 'cancelled' : 'failed'
      run.error = err instanceof RunCancelled ? null : String(err.message || err)
      if (run.error) this.engine.log(run, `Error: ${run.error}`)
    }
    run.endedAt = Date.now()
    return this.runSnapshot(run)
  }

  validateChat(text) {
    if (!text.trim() || text.length > 256 || /[\r\n]/.test(text)) throw new Error('chat/command must be non-empty, at most 256 characters, and contain no newlines')
  }

  authorizeCommand(run, config, rawCommand, resolvedCommand) {
    const dynamic = /\{[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*\}/.test(rawCommand)
    if (dynamic && !config.allowedCommands.includes(resolvedCommand) && !config.allowedPrefixes.some((prefix) => resolvedCommand.startsWith(prefix))) {
      throw new Error('dynamic command denied: resolved command is not explicitly allowed')
    }
    if (run.origin.channel === 'whisper' && (!run.origin.sender || !config.approvedSenders.includes(run.origin.sender))) {
      throw new Error('DM-driven command denied: original sender is not approved by the command action')
    }
  }

  prepareReplyWaiter(run, session, config) {
    let settled = false
    let timer
    let waiter
    let cancel
    const promise = new Promise((resolve, reject) => {
      const finish = (callback, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        session.waiters.delete(waiter)
        run.cleanup.delete(cancel)
        callback(value)
      }
      waiter = { config, resolve: (reply) => finish(resolve, reply) }
      cancel = () => finish(reject, new RunCancelled())
      session.waiters.add(waiter)
      run.cleanup.add(cancel)
      timer = setTimeout(() => finish(resolve, null), config.replyTimeoutMs)
    })
    return { promise, cancel }
  }

  async commandAction(run, node, session) {
    const config = node.config
    const resolved = this.engine.resolveTemplate(run, config.command).trim()
    this.validateChat(resolved)
    if (!resolved.startsWith('/')) throw new Error('command action must resolve to a command beginning with /')
    this.authorizeCommand(run, config, config.command, resolved)
    if (run.dryRun) {
      this.engine.log(run, `Would send command: ${resolved}`, { nodeId: node.id })
      if (config.waitForReply) {
        run.locals[config.replyResultVariable] = 'timeout'
        run.locals[config.replyTextVariable] = ''
        run.locals[config.replySenderVariable] = ''
        this.engine.log(run, `Would wait up to ${config.replyTimeoutMs} ms for a reply; simulated timeout`, { nodeId: node.id })
        run.elapsed += config.replyTimeoutMs
      }
      return
    }
    if (!session || session.closed) throw new Error('command requires an online bot')
    const waiter = config.waitForReply ? this.prepareReplyWaiter(run, session, config) : null
    try {
      const sent = this.command(run.bot, resolved)
      if (!sent || !sent.includes(run.bot.id)) throw new Error('bot is not online; command was not sent')
    } catch (err) {
      if (waiter) {
        waiter.cancel()
        await waiter.promise.catch(() => {})
      }
      if (config.waitForReply) run.locals[config.replyResultVariable] = 'failed'
      throw err
    }
    this.engine.log(run, `Sent command: ${resolved}`, { nodeId: node.id })
    if (!waiter) return
    const reply = await waiter.promise
    run.locals[config.replyResultVariable] = reply ? 'matched' : 'timeout'
    run.locals[config.replyTextVariable] = reply ? reply.text : ''
    run.locals[config.replySenderVariable] = reply ? reply.sender : ''
    this.engine.log(run, reply ? `Matched reply from ${reply.sender}` : 'Reply wait timed out', { nodeId: node.id })
  }

  optionalPlugin(name, client) {
    let plugin
    try { plugin = require(name) } catch (err) {
      if (err.code === 'MODULE_NOT_FOUND') throw new Error(`${name} is not installed`)
      throw err
    }
    if (client && typeof client.loadPlugin === 'function') {
      const loaded = name === 'mineflayer-pathfinder' ? client.pathfinder : client.collectblock
      if (!loaded) client.loadPlugin(plugin.pathfinder || plugin.plugin || plugin.default || plugin)
    }
    return plugin
  }

  async executeCustomNode(run, node) {
    const definition = (run.customNodes || []).find((item) => item.id === node.customId)
    if (!definition) throw new Error(`custom node not found: ${node.customId}`)
    if (definition.acceptedTriggers.length && !definition.acceptedTriggers.includes(run.trigger && run.trigger.type)) {
      throw new Error(`custom node ${definition.name} does not accept trigger ${run.trigger && run.trigger.type}`)
    }
    const depth = (run.customDepth || 0) + 1
    if (depth > MAX_CUSTOM_DEPTH) throw new Error(`custom node nesting exceeds ${MAX_CUSTOM_DEPTH} levels`)
    run.customDepth = depth
    try {
      const params = {}
      for (const param of definition.params) {
        let value = node.config.params[param.name]
        if (typeof value === 'string') value = this.engine.resolveTemplate(run, value)
        if (param.type === 'number') {
          value = Number(value)
          if (!Number.isFinite(value)) throw new Error(`custom parameter ${param.name} must resolve to a finite number`)
        } else if (param.type === 'boolean') {
          if (value !== true && value !== false && value !== 'true' && value !== 'false') throw new Error(`custom parameter ${param.name} must resolve to true or false`)
          value = value === true || value === 'true'
        } else if (param.type === 'string') {
          value = String(value)
        }
        params[param.name] = value
      }
      const result = await runCustomGraph(this, definition, {
        run,
        trigger: run.trigger,
        params,
        botOperand: (path, item) => botOperand(run.session && run.session.client, path, item)
      })
      this.engine.log(run, `${run.dryRun ? 'Would run' : 'Ran'} custom node: ${definition.name}`, { nodeId: node.id })
      for (const returned of definition.returns) {
        const variable = `${node.config.variablePrefix}_${returned.name}`
        if (!safeVariable(variable)) throw new Error(`invalid custom result variable: ${variable}`)
        run.locals[variable] = result.values[returned.name]
        this.engine.log(run, `${variable} = ${JSON.stringify(result.values[returned.name])}`, { nodeId: node.id })
      }
    } finally {
      run.customDepth = depth - 1
    }
  }

  async executeAction(run, node) {
    const { action, config } = node
    const target = config.scope === 'run' ? run.locals : run.saved
    const persist = () => { if (!run.dryRun && config.scope === 'saved') this.changed() }
    if (action === 'set_variable') {
      if (!safeVariable(config.name)) throw new Error('invalid variable name')
      const raw = this.engine.resolveTemplate(run, config.value)
      let value = raw
      if (config.valueType === 'number') {
        value = Number(raw)
        if (!Number.isFinite(value)) throw new Error(`variable ${config.name} is not a finite number`)
      } else if (config.valueType === 'boolean') {
        if (raw !== 'true' && raw !== 'false') throw new Error(`variable ${config.name} must resolve to true or false`)
        value = raw === 'true'
      }
      target[config.name] = value
      persist()
      this.engine.log(run, `${run.dryRun ? 'Would set' : 'Set'} ${config.scope} variable ${config.name}`, { nodeId: node.id, value })
      return
    }
    if (action === 'increment_variable') {
      if (!safeVariable(config.name)) throw new Error('invalid variable name')
      const current = ownValue(target, config.name, config.scope === 'run' ? 'run-local' : 'saved')
      if (typeof current !== 'number' || !Number.isFinite(current) || !Number.isFinite(current + config.amount)) throw new Error(`variable ${config.name} must be a finite number`)
      target[config.name] = current + config.amount
      persist()
      this.engine.log(run, `${run.dryRun ? 'Would increment' : 'Incremented'} ${config.scope} variable ${config.name}`, { nodeId: node.id, value: target[config.name] })
      return
    }
    if (action === 'clear_variable') {
      if (!safeVariable(config.name)) throw new Error('invalid variable name')
      delete target[config.name]
      persist()
      this.engine.log(run, `${run.dryRun ? 'Would clear' : 'Cleared'} ${config.scope} variable ${config.name}`, { nodeId: node.id })
      return
    }
    if (action === 'log') {
      const text = this.engine.resolveTemplate(run, config.text)
      this.engine.log(run, `${run.dryRun ? 'Would log' : 'Log'}: ${text}`, { nodeId: node.id })
      if (!run.dryRun) this.logBot(run.bot, `[${run.automation.name}] ${text}`)
      return
    }
    if (action === 'cancel_run') {
      this.engine.log(run, `${run.dryRun ? 'Would cancel' : 'Cancelling'} this run`, { nodeId: node.id })
      run.cancelled = true
      throw new RunCancelled()
    }
    if (action === 'webhook' || action === 'discord_webhook') {
      const url = this.engine.resolveTemplate(run, config.url)
      const text = this.engine.resolveTemplate(run, config.text)
      webhooks.validateUrl(url)
      if (run.dryRun) {
        this.engine.log(run, `Would send ${action === 'discord_webhook' ? 'Discord' : 'generic'} webhook: ${text}`, { nodeId: node.id })
        return
      }
      const payload = action === 'discord_webhook'
        ? { content: text, ...(config.username ? { username: this.engine.resolveTemplate(run, config.username) } : {}) }
        : { event: 'automation', botId: run.bot.id, botName: run.bot.name, automationId: run.automation.id, automation: run.automation.name, text, at: Date.now() }
      await webhooks.send(url, payload)
      this.engine.log(run, 'Webhook delivered', { nodeId: node.id })
      return
    }
    if (action === 'reconnect' || action === 'stop_offline') {
      this.engine.log(run, `${run.dryRun ? 'Would' : 'Will'} ${action === 'reconnect' ? 'disconnect and reconnect the bot' : 'stop the bot and keep it offline'}`, { nodeId: node.id })
      if (!run.dryRun) {
        if (action === 'reconnect') this.reconnect(run.bot)
        else this.stop(run.bot)
      }
      return
    }
    const handled = await coreAction(this, run, node, run.session)
    if (handled === false) throw new Error(`no executor for action: ${action}`)
  }
}

module.exports = { AutomationManager, matchesText }
