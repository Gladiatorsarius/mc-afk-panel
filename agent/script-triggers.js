'use strict'

const { randomBytes } = require('node:crypto')
const { clockConfig, edge, GRACE_MS } = require('./schedules')

const TYPES = ['chat', 'time']
const MATCHES = ['contains', 'exact', 'startsWith', 'endsWith']
const STATUSES = ['consumed', 'queued', 'started', 'succeeded', 'failed', 'canceled', 'offline', 'starting', 'busy', 'missed', 'unavailable']
const ID = /^[a-f0-9]{16}$/
const PLAYER = /^[a-zA-Z0-9_]{1,16}$/
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u
const LIMIT = 6
const BOT_LIMIT = 24
const MATCH_CAP = 512
const COOLDOWN_MS = 5000
const CLOCK_KEYS = ['repeat', 'date', 'time', 'zone']
const dateOk = (value) => Number.isSafeInteger(value) && value >= 0 && value < Date.UTC(2200, 0, 1)
const next = (rule) => edge({ ...rule, action: 'script' }, rule.cursor, 1)?.at ?? null

function problem(status, message) { return Object.assign(new Error(message), { status }) }

function fields(input) {
  if (!input || !TYPES.includes(input.type) || typeof input.enabled !== 'boolean') throw problem(400, 'Choose a trigger type and whether it is enabled.')
  const { type, enabled } = input
  if (type === 'time') {
    try { return { type, enabled, ...clockConfig(input) } } catch (err) { throw problem(400, err.message) }
  }
  const { contains = '', sender = '', match = 'contains' } = input
  if (typeof contains !== 'string' || contains.length > 120 || CONTROL.test(contains)) throw problem(400, 'Enter up to 120 characters of literal text.')
  if (typeof sender !== 'string' || (sender && !PLAYER.test(sender))) throw problem(400, 'Enter a Minecraft username.')
  if (!MATCHES.includes(match)) throw problem(400, 'Choose how to match chat text.')
  return { type, enabled, contains: contains.trim(), sender, match }
}

function matchesText(text, rule) {
  if (!rule.contains) return true
  const needle = rule.contains.toLowerCase()
  if (rule.match === 'exact') return text === needle
  if (rule.match === 'startsWith') return text.startsWith(needle)
  if (rule.match === 'endsWith') return text.endsWith(needle)
  return text.includes(needle)
}

// Read old attachment rows with no trigger settings unchanged. Never dispatch malformed rules.
function readRules(row) {
  const rules = []
  if (!Array.isArray(row.rules)) return rules
  for (const saved of row.rules.slice(0, LIMIT)) {
    try {
      if (!saved || typeof saved.id !== 'string' || !ID.test(saved.id) || rules.some((rule) => rule.id === saved.id)) continue
      const rule = { ...fields(saved), id: saved.id }
      if (rule.type === 'time') {
        if (!dateOk(saved.cursor)) continue
        rule.cursor = saved.cursor
        if (dateOk(saved.last?.at) && STATUSES.includes(saved.last.status)) {
          rule.last = { at: saved.last.at, status: saved.last.status }
          rule.cursor = Math.max(rule.cursor, rule.last.at)
        }
      }
      rules.push(rule)
    } catch { /* Invalid on-disk rules stay inert. */ }
  }
  return rules
}

class ScriptTriggers {
  constructor({ read, write, dispatch, changed, exists, report, monotonic = () => performance.now() }) {
    Object.assign(this, { read, write, dispatch, changed, exists, report, monotonic })
    this.byBot = null
    this.results = new Map()
    this.revisions = new Map()
    this.cooldowns = new Map()
    this.nextChatByBot = new Map()
    this.windowStart = -Infinity
    this.windowCount = 0
    this.wakeAt = 0
  }

  invalidate() { this.byBot = null; this.wakeAt = 0 }

  index() {
    if (this.byBot) return this.byBot
    const index = new Map()
    this.ranks = new Map()
    const ids = new Set()
    for (const row of this.read()) {
      if (!this.exists(row.botId)) continue
      const entries = index.get(row.botId) ?? []
      if (!this.ranks.has(row.botId)) this.ranks.set(row.botId, new Map())
      const ranks = this.ranks.get(row.botId)
      ranks.set(row.scriptId, ranks.size + 1)
      for (const rule of readRules(row)) {
        if (ids.has(rule.id) || entries.length >= BOT_LIMIT) continue
        ids.add(rule.id)
        entries.push({ ...rule, scriptId: row.scriptId, priority: ranks.get(row.scriptId), nextAt: rule.type === 'time' && rule.enabled ? next(rule) : null })
      }
      if (entries.length) index.set(row.botId, entries)
    }
    for (const id of this.results.keys()) if (!ids.has(id)) this.results.delete(id)
    for (const id of this.revisions.keys()) if (!ids.has(id)) this.revisions.delete(id)
    for (const id of this.cooldowns.keys()) if (!ids.has(id)) this.cooldowns.delete(id)
    for (const id of this.nextChatByBot.keys()) if (!index.has(id)) this.nextChatByBot.delete(id)
    return (this.byBot = index)
  }

  priority(botId, scriptId) {
    this.index()
    return this.ranks.get(botId)?.get(scriptId)
  }

  launch(botId, rules, generation, event) {
    const { scriptId, priority } = rules[0]
    const revisions = new Map(rules.map((r) => [r.id, this.revisions.get(r.id)]))
    const valid = () => this.index().get(botId)?.some((r) => r.scriptId === scriptId && r.enabled &&
      revisions.has(r.id) && revisions.get(r.id) === this.revisions.get(r.id)) === true
    return this.dispatch(botId, scriptId, generation, event, [...revisions.keys()], priority, valid)
  }

  list(botId, scriptId) {
    return (this.index().get(botId) ?? []).filter((rule) => rule.scriptId === scriptId).map((entry) => {
      const { cursor, last, scriptId, priority, ...rule } = entry
      return { ...rule, last: this.results.get(rule.id) ?? last ?? null }
    })
  }

  edit(botId, scriptId, method, id, input, now = Date.now()) {
    const rows = this.read()
    const row = rows.find((r) => r.botId === botId && r.scriptId === scriptId)
    if (!row || !this.exists(botId)) throw problem(404, 'Script is not attached to this bot.')
    const rules = readRules(row)
    const old = rules.find((r) => r.id === id)
    if (method !== 'POST' && !old) throw problem(404, 'Trigger not found.')
    if (method === 'POST' && (rules.length >= LIMIT || (this.index().get(botId)?.length ?? 0) >= BOT_LIMIT)) {
      throw problem(409, `At most ${LIMIT} automatic rules per script and ${BOT_LIMIT} per bot.`)
    }
    if (method === 'DELETE') row.rules = rules.filter((r) => r !== old)
    else {
      const rule = { ...fields(input), id: old?.id ?? randomBytes(8).toString('hex') }
      if (rule.type === 'time') {
        const sameClock = old?.type === 'time' && CLOCK_KEYS.every((key) => rule[key] === old[key])
        rule.cursor = sameClock && old.enabled === rule.enabled ? old.cursor : Math.max(now, old?.last?.at ?? 0)
        if (sameClock && old.last) rule.last = old.last
        if (rule.enabled && !next(rule) && !(sameClock && old.enabled)) throw problem(400, 'Choose a future schedule occurrence.')
      }
      row.rules = old ? rules.map((r) => r === old ? rule : r) : [...rules, rule]
    }
    this.write(rows)
    if (old) {
      this.results.delete(old.id)
      this.cooldowns.delete(old.id)
      this.revisions.set(old.id, Symbol())
    }
    this.invalidate()
    this.changed(botId)
  }

  wantsChat(botId) {
    return this.index().get(botId)?.some((r) => r.enabled && r.type !== 'time') ?? false
  }

  receive(botId, generation, event, now = Date.now()) {
    if (!event || event.type !== 'chat' || (event.sender !== null && (typeof event.sender !== 'string' || !PLAYER.test(event.sender))) ||
        typeof event.text !== 'string' || event.text.length > MATCH_CAP || CONTROL.test(event.text)) return
    const mono = this.monotonic()
    const entries = this.index().get(botId)
    if (!entries || mono < (this.nextChatByBot.get(botId) ?? 0)) return
    const match = new Map()
    const text = event.text.toLowerCase()
    const sender = event.sender?.toLowerCase() ?? null
    for (const rule of entries) {
      if (!rule.enabled || rule.type !== 'chat' || mono < (this.cooldowns.get(rule.id) ?? 0) ||
          (rule.sender && rule.sender.toLowerCase() !== sender) || !matchesText(text, rule)) continue
      if (!match.has(rule.scriptId)) match.set(rule.scriptId, [])
      match.get(rule.scriptId).push(rule)
    }
    if (!match.size) return
    if (mono - this.windowStart >= 1000) { this.windowStart = mono; this.windowCount = 0 }
    if (this.windowCount >= 8) return
    this.nextChatByBot.set(botId, mono + 500)
    const groups = [...match.values()].sort((a, b) => a[0].priority - b[0].priority)
    for (const rules of groups) {
      if (this.windowCount++ >= 8) break
      const ids = rules.map((r) => r.id)
      const { status, later } = this.launch(botId, rules, generation, { ...event, at: now })
      for (const id of ids) {
        this.cooldowns.set(id, mono + COOLDOWN_MS)
        this.results.set(id, { at: now, status })
      }
      this.watchDispatch(botId, rules[0].scriptId, ids, now, later)
    }
    this.changed(botId)
  }

  watchDispatch(botId, scriptId, ids, at, later, clock = false) {
    if (!later) return
    later.then((status) => {
      for (const id of ids) {
        const current = this.results.get(id)
        if (current?.at !== at || current.status !== 'queued') continue
        this.results.set(id, { at, status })
        if (clock) this.record(botId, scriptId, id, at, status)
      }
      this.changed(botId)
    }).catch(() => this.report('Script trigger status could not be saved.'))
  }

  tick(now = Date.now()) {
    if (now < this.wakeAt) return
    this.wakeAt = Infinity
    const due = []
    for (const [botId, entries] of this.index()) for (const r of entries) {
      if (r.nextAt === null) continue
      if (r.nextAt > now) this.wakeAt = Math.min(this.wakeAt, r.nextAt)
      else due.push({ botId, r })
    }
    due.sort((a, b) => a.r.nextAt - b.r.nextAt)
    try {
      const byBot = new Map()
      for (const item of due) {
        if (!byBot.has(item.botId)) byBot.set(item.botId, [])
        byBot.get(item.botId).push(item)
      }
      for (const { botId, r } of [...byBot.values()].flatMap((group) => group.sort((a, b) => a.r.priority - b.r.priority))) {
        const at = edge({ ...r, action: 'script' }, now, -1)?.at ?? r.nextAt
        const missed = now - at > GRACE_MS
        // Persist the occurrence first. Even a process exit during launch must not replay it.
        if (!this.record(botId, r.scriptId, r.id, at, missed ? 'missed' : 'consumed')) continue
        if (!missed) {
          const { status, later } = this.launch(botId, [r], null, { type: 'time', at })
          this.results.set(r.id, { at, status })
          // Waiting only exists in this process. Preserve the consumed mark
          // until the handoff resolves so a restart never shows a stuck wait.
          this.record(botId, r.scriptId, r.id, at, status === 'queued' ? 'consumed' : status)
          this.watchDispatch(botId, r.scriptId, [r.id], at, later, true)
        } else this.results.delete(r.id)
        this.changed(botId)
      }
    } catch {
      this.wakeAt = now + 30000
      this.report('Script trigger schedule could not be saved; an unconsumed occurrence was not started.')
    }
  }

  record(botId, scriptId, id, at, status) {
    const rows = this.read()
    const row = rows.find((r) => r.botId === botId && r.scriptId === scriptId)
    const rules = row && readRules(row)
    const rule = rules?.find((r) => r.id === id && r.type === 'time')
    if (!rule || !rule.enabled || at < rule.cursor || (at === rule.cursor && status === 'consumed')) return false
    row.rules = rules.map((r) => r === rule ? { ...rule, cursor: at, last: { at, status } } : r)
    this.write(rows)
    this.invalidate()
    return true
  }

  finished(botId, scriptId, ids, event, status) {
    if (!['succeeded', 'failed', 'canceled'].includes(status)) return
    for (const id of ids) if (this.results.get(id)?.at === event.at) {
      this.results.set(id, { at: event.at, status })
      if (event.type === 'time') {
        try { this.record(botId, scriptId, id, event.at, status) } catch { this.report('Script trigger completion could not be stored.') }
      }
    }
    this.changed(botId)
  }
}

module.exports = { ScriptTriggers, MATCH_CAP }
