'use strict'

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const defaultSandbox = require('./script-sandbox')
const { ScriptTriggers } = require('./script-triggers')
const { setTimeout: delay } = require('node:timers/promises')
const { ScriptVariables } = require('./script-variables')

const MAX_SOURCE_BYTES = 8192
const MAX_SOURCE_JSON_BYTES = 12288
const MAX_NAME_CHARS = 60
const MAX_REVISIONS = 20
const MAX_CONCURRENT_RUNS = 2
const MIN_INTERVAL_MS = 100
const MAX_INTERVAL_MS = 86400000
const MAX_ATTACHMENTS_PER_BOT = 32
const MAX_ACTIVE_INTERVALS = 128
const HANDOFF_MS = 2000
const REPEAT_CONNECT_DELAY_MS = 2000
const MAX_STORED_RUNS = 50
const MAX_LOG_LINES = 200
const MAX_LOG_BYTES = 32 * 1024
const MAX_LOG_LINE = 512
const MAX_WAIT_MS = 30000
const MAX_PENDING_WAITS = 32
const MAX_CHAT_CHARS = 256
// A six-row chest has 54 container slots plus 36 player slots.
const MAX_WINDOW_SLOTS = 90
const MAX_QUEUED_ACTIONS = 32
// Mineflayer 4.39.1 delays some clicks for 500ms after digging, before it selects the window.
const CLICK_DIG_COOLDOWN_MS = 500
const MAX_INVENTORY_ITEMS = 46
const MAX_VARIABLE_CALLS_PER_RUN = 256
const VARIABLE_METHODS = new Set(['getVar', 'setVar', 'deleteVar'])
const BOT_METHODS = new Set(['chat', 'snapshot', 'waitForChat', 'waitForWindow', 'clickSlot', 'trigger', 'closeWindow', ...VARIABLE_METHODS])

function httpError(status, message, extra) {
  const err = new Error(message)
  err.status = status
  if (extra) err.extra = extra
  return err
}

function codedError(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

function conflictError(message, extra) {
  return httpError(409, message, extra)
}

function cleanMessage(value, max = 300) {
  return String(value == null ? '' : value).split(/\r?\n/)[0].slice(0, max)
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { fs.chmodSync(dir, 0o700) } catch {}
}

function writeAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch {}
    throw err
  }
}

function readJsonFile(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
  try {
    return JSON.parse(text)
  } catch {
    const err = new Error('stored script data is unreadable')
    err.status = 500
    throw err
  }
}

function validName(value) {
  const name = String(value == null ? '' : value).trim()
  if (!name) throw httpError(400, 'name is required')
  if (name.length > MAX_NAME_CHARS) throw httpError(400, `name must be at most ${MAX_NAME_CHARS} characters`)
  if (/[\u0000-\u001f\u007f]/.test(name)) throw httpError(400, 'name contains control characters')
  return name
}

function validateSource(source) {
  if (typeof source !== 'string') throw httpError(400, 'source must be a string')
  if (Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES) {
    throw httpError(400, `source must be at most ${MAX_SOURCE_BYTES} UTF-8 bytes`)
  }
  if (Buffer.byteLength(JSON.stringify(source), 'utf8') > MAX_SOURCE_JSON_BYTES) {
    throw httpError(400, `source is too large after JSON escaping (maximum ${MAX_SOURCE_JSON_BYTES} bytes)`)
  }
  return source
}

function safeText(value, max) {
  try {
    if (value == null) return ''
    const text = typeof value === 'string' ? value : (typeof value.toString === 'function' ? value.toString() : String(value))
    return text.replace(/\r?\n/g, ' ').slice(0, max)
  } catch {
    return ''
  }
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function itemJson(item, fallbackSlot) {
  if (!item || typeof item !== 'object') return null
  return {
    slot: Number.isInteger(item.slot) ? item.slot : fallbackSlot,
    name: safeText(item.name, 64),
    count: Number.isFinite(item.count) ? item.count : 1,
    displayName: safeText(item.displayName == null ? item.customName : item.displayName, 128)
  }
}

function slotsJson(slots) {
  if (!Array.isArray(slots)) return []
  return slots.slice(0, MAX_WINDOW_SLOTS).map((item, index) => itemJson(item, index))
}

function inventoryJson(client) {
  try {
    if (!client || !client.inventory || typeof client.inventory.items !== 'function') return []
    const items = client.inventory.items()
    if (!Array.isArray(items)) return []
    return items.slice(0, MAX_INVENTORY_ITEMS).map((item, index) => itemJson(item, Number.isInteger(item && item.slot) ? item.slot : index))
  } catch {
    return []
  }
}

function sandboxErrorPayload(err) {
  if (!err) return { code: 'SCRIPT_FAILED', message: 'script failed' }
  const code = typeof err.code === 'string' && err.code ? err.code : 'SCRIPT_FAILED'
  return { code: code.slice(0, 40), message: cleanMessage(err.message || 'script failed', 300) }
}

function runErrorPayload(error) {
  if (!error || typeof error !== 'object') return { code: 'SCRIPT_ERROR', message: 'script failed' }
  const payload = {
    code: String(error.code || 'SCRIPT_ERROR').slice(0, 40),
    message: cleanMessage(error.message || 'script failed', 300)
  }
  if (error.name) payload.name = String(error.name).slice(0, 40)
  return payload
}

function timeoutMs(value) {
  if (value === undefined || value === null) return MAX_WAIT_MS
  if (!Number.isInteger(value) || value < 0 || value > MAX_WAIT_MS) {
    throw codedError('INVALID_PARAMS', `timeoutMs must be an integer from 0 to ${MAX_WAIT_MS}`)
  }
  return value
}

class ScriptManager {
  constructor({ dir, botManager, emit, log, sandbox, maxConcurrent, canAutoTrigger = () => true }) {
    this.dir = dir
    this.botManager = botManager
    this.emit = typeof emit === 'function' ? emit : () => {}
    this.log = typeof log === 'function' ? log : () => {}
    this.sandbox = sandbox || defaultSandbox.runScript
    this.maxConcurrent = Number.isInteger(maxConcurrent) ? maxConcurrent : MAX_CONCURRENT_RUNS
    this.runs = new Map()
    this.handoffs = new Map()
    this.variables = new ScriptVariables()
    this.repeats = new Map()
    this.pendingRepeatStarts = new Map()
    this.repeatTimer = null
    this.dispatchingRepeats = false
    this.repeatOrder = 0
    this.attachmentFile = path.join(this.dir, 'bot-attachments.json')
    ensureDir(this.dir)
    this.canAutoTrigger = canAutoTrigger
    this.triggers = new ScriptTriggers({
      read: () => this.readAttachments(), write: (rows) => this.writeAttachments(rows),
      exists: (botId) => this.botManager?.state?.bots.some((bot) => bot.id === botId),
      dispatch: (...args) => this.runTrigger(...args),
      changed: (botId) => this.emit('script-attachment', { botId }), report: this.log
    })
    if (botManager && typeof botManager.setScripts === 'function') botManager.setScripts(this)
  }

  dirFor(id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{12}$/.test(id)) throw httpError(404, 'script not found')
    return path.join(this.dir, id)
  }

  readMeta(id) {
    const dir = this.dirFor(id)
    const meta = readJsonFile(path.join(dir, 'meta.json'))
    if (!meta || meta.id !== id || typeof meta.name !== 'string') throw httpError(404, 'script not found')
    return meta
  }

  touchMeta(id, now) {
    const meta = this.readMeta(id)
    meta.updatedAt = now
    writeAtomic(path.join(this.dirFor(id), 'meta.json'), meta)
    return meta
  }

  readDraftRaw(id) {
    const draft = readJsonFile(path.join(this.dirFor(id), 'draft.json'))
    if (!draft) return { version: 0, source: '', updatedAt: 0 }
    if (!Number.isInteger(draft.version) || draft.version < 0 || typeof draft.source !== 'string') {
      throw httpError(500, 'stored script draft is unreadable')
    }
    return { version: draft.version, source: draft.source, updatedAt: draft.updatedAt || 0 }
  }

  readPublishedRaw(id) {
    const published = readJsonFile(path.join(this.dirFor(id), 'published.json'))
    if (!published) return null
    if (!Number.isInteger(published.revision) || published.revision <= 0 || typeof published.source !== 'string') {
      throw httpError(500, 'stored published script is unreadable')
    }
    return { revision: published.revision, source: published.source, publishedAt: published.publishedAt || 0 }
  }

  revisionNumbers(id) {
    let entries
    try {
      entries = fs.readdirSync(path.join(this.dirFor(id), 'revisions'))
    } catch (err) {
      if (err.code === 'ENOENT') return []
      throw err
    }
    return entries
      .map((name) => {
        const match = /^(\d+)\.json$/.exec(name)
        return match ? Number(match[1]) : null
      })
      .filter((n) => Number.isInteger(n) && n > 0)
      .sort((a, b) => a - b)
  }

  readRevisionRaw(id, revision) {
    if (!Number.isInteger(revision) || revision <= 0) return null
    const file = path.join(this.dirFor(id), 'revisions', `${revision}.json`)
    const data = readJsonFile(file)
    if (!data) return null
    if (data.revision !== revision || typeof data.source !== 'string') {
      throw httpError(500, 'stored script revision is unreadable')
    }
    return { revision: data.revision, source: data.source, createdAt: data.createdAt || 0 }
  }

  scriptSummary(id) {
    const meta = this.readMeta(id)
    const draft = this.readDraftRaw(id)
    const published = this.readPublishedRaw(id)
    return {
      id: meta.id,
      name: meta.name,
      createdAt: meta.createdAt || 0,
      updatedAt: meta.updatedAt || 0,
      draftVersion: draft.version,
      publishedRevision: published ? published.revision : null
    }
  }

  list() {
    let entries
    try {
      entries = fs.readdirSync(this.dir)
    } catch (err) {
      if (err.code === 'ENOENT') return []
      throw err
    }
    const scripts = []
    for (const id of entries) {
      if (!/^[a-f0-9]{12}$/.test(id)) continue
      try {
        scripts.push(this.scriptSummary(id))
      } catch (err) {
        this.log(`script ${id} skipped: ${err.message}`)
      }
    }
    scripts.sort((a, b) => b.updatedAt - a.updatedAt)
    return scripts
  }

  get(id) {
    return this.scriptSummary(id)
  }

  create(name) {
    const clean = validName(name)
    let id
    do {
      id = crypto.randomBytes(6).toString('hex')
    } while (fs.existsSync(path.join(this.dir, id)))
    const now = Date.now()
    const dir = this.dirFor(id)
    ensureDir(dir)
    ensureDir(path.join(dir, 'revisions'))
    writeAtomic(path.join(dir, 'meta.json'), { id, name: clean, createdAt: now, updatedAt: now })
    writeAtomic(path.join(dir, 'draft.json'), { version: 1, source: '', updatedAt: now })
    this.log(`script ${id} created`)
    return this.scriptSummary(id)
  }

  getDraft(id) {
    this.readMeta(id)
    const draft = this.readDraftRaw(id)
    return { version: draft.version, source: draft.source, updatedAt: draft.updatedAt }
  }

  getPublished(id) {
    this.readMeta(id)
    const published = this.readPublishedRaw(id)
    if (!published) return null
    return { revision: published.revision, source: published.source, publishedAt: published.publishedAt }
  }

  saveDraft(id, body) {
    this.readMeta(id)
    const source = validateSource(body.source)
    const baseVersion = body.baseVersion
    const current = this.readDraftRaw(id)
    if (!Number.isInteger(baseVersion) || baseVersion !== current.version) {
      throw conflictError('draft changed in another tab', { currentVersion: current.version })
    }
    const now = Date.now()
    const next = current.version + 1
    writeAtomic(path.join(this.dirFor(id), 'draft.json'), { version: next, source, updatedAt: now })
    this.touchMeta(id, now)
    return { version: next, updatedAt: now }
  }

  publish(id, body) {
    this.readMeta(id)
    const draft = this.readDraftRaw(id)
    if (!Number.isInteger(body.draftVersion) || body.draftVersion !== draft.version) {
      throw conflictError('draft changed in another tab', { currentDraftVersion: draft.version })
    }
    const published = this.readPublishedRaw(id)
    const currentPublished = published ? published.revision : 0
    if (!Number.isInteger(body.basePublished) || body.basePublished !== currentPublished) {
      throw conflictError('published revision changed in another tab', { currentPublished })
    }
    const numbers = this.revisionNumbers(id)
    const revision = (numbers.length ? Math.max(...numbers) : 0) + 1
    const now = Date.now()
    const dir = this.dirFor(id)
    ensureDir(path.join(dir, 'revisions'))
    writeAtomic(path.join(dir, 'revisions', `${revision}.json`), { revision, source: draft.source, createdAt: now })
    writeAtomic(path.join(dir, 'published.json'), { revision, source: draft.source, publishedAt: now })
    this.touchMeta(id, now)
    this.pruneRevisions(id, revision)
    this.log(`script ${id} published revision ${revision}`)
    return { revision, publishedRevision: revision }
  }

  listRevisions(id) {
    this.readMeta(id)
    const numbers = this.revisionNumbers(id).sort((a, b) => b - a)
    const revisions = []
    for (const number of numbers) {
      try {
        const rev = this.readRevisionRaw(id, number)
        if (!rev) continue
        revisions.push({ revision: rev.revision, createdAt: rev.createdAt, bytes: Buffer.byteLength(rev.source, 'utf8') })
      } catch {}
    }
    return revisions
  }

  getRevision(id, revision) {
    this.readMeta(id)
    const rev = this.readRevisionRaw(id, revision)
    if (!rev) throw httpError(404, 'revision not found')
    return rev
  }

  rollback(id, body) {
    this.readMeta(id)
    if (!Number.isInteger(body.revision) || body.revision <= 0) throw httpError(400, 'revision must be a positive integer')
    const published = this.readPublishedRaw(id)
    const currentPublished = published ? published.revision : 0
    if (!Number.isInteger(body.basePublished) || body.basePublished !== currentPublished) {
      throw conflictError('published revision changed in another tab', { currentPublished })
    }
    const rev = this.readRevisionRaw(id, body.revision)
    if (!rev) throw httpError(404, 'revision not found')
    const now = Date.now()
    writeAtomic(path.join(this.dirFor(id), 'published.json'), { revision: rev.revision, source: rev.source, publishedAt: now })
    this.touchMeta(id, now)
    this.pruneRevisions(id, rev.revision)
    this.log(`script ${id} rolled back to revision ${rev.revision}`)
    return { publishedRevision: rev.revision }
  }

  pruneRevisions(id, publishedRevision) {
    const numbers = this.revisionNumbers(id).sort((a, b) => b - a)
    const keep = new Set(numbers.slice(0, MAX_REVISIONS))
    if (publishedRevision) keep.add(publishedRevision)
    for (const number of numbers) {
      if (keep.has(number)) continue
      try {
        fs.unlinkSync(path.join(this.dirFor(id), 'revisions', `${number}.json`))
      } catch {}
    }
  }

  // ---- per-bot script attachments ------------------------------------------

  attachmentKey(botId, scriptId) {
    return JSON.stringify([botId, scriptId])
  }

  readAttachments() {
    const rows = readJsonFile(this.attachmentFile)
    if (rows === null) return []
    if (!Array.isArray(rows) || rows.some((row) => !row || typeof row.botId !== 'string' ||
        typeof row.scriptId !== 'string' || !/^[a-f0-9]{12}$/.test(row.scriptId) ||
        !['manual', 'interval'].includes(row.trigger) || !Number.isSafeInteger(row.intervalMs) ||
        (row.restartOnConnect !== undefined && typeof row.restartOnConnect !== 'boolean') ||
        row.intervalMs < MIN_INTERVAL_MS || row.intervalMs > MAX_INTERVAL_MS)) {
      throw httpError(500, 'stored script attachments are unreadable')
    }
    return rows
  }

  writeAttachments(rows) {
    const ids = new Set(this.botManager.state.bots.map((bot) => bot.id))
    writeAtomic(this.attachmentFile, rows.filter((row) => ids.has(row.botId)))
    this.triggers.invalidate()
  }

  listAttachments(botId) {
    const library = new Map(this.list().map((script) => [script.id, script]))
    return this.readAttachments().filter((row) => row.botId === botId).map((row) => {
      const rules = this.triggers.list(botId, row.scriptId)
      return {
        scriptId: row.scriptId,
        name: library.get(row.scriptId)?.name || 'Unavailable script',
        publishedRevision: library.get(row.scriptId)?.publishedRevision || null,
        trigger: row.trigger,
        intervalMs: row.intervalMs,
        restartOnConnect: row.trigger === 'interval' && row.restartOnConnect === true,
        active: this.repeats.has(this.attachmentKey(botId, row.scriptId)),
        ...(rules.length ? { rules } : {})
      }
    })
  }

  priority(botId, scriptId) {
    return this.triggers.priority(botId, scriptId) ?? MAX_ATTACHMENTS_PER_BOT + 1
  }

  // Read-only view for the panel: what each attached script has stored for this bot.
  async variablesForBot(botId) {
    const rows = []
    for (const attachment of this.listAttachments(botId)) {
      const row = { scriptId: attachment.scriptId, name: attachment.name }
      try {
        row.variables = await this.variables.read(this.dirFor(attachment.scriptId), botId)
      } catch (err) {
        row.error = cleanMessage(err && err.message ? err.message : 'could not read saved variables', 120)
      }
      rows.push(row)
    }
    return rows
  }

  orderAttachments(botId, previous, order) {
    if (!Array.isArray(previous) || !Array.isArray(order)) throw httpError(400, 'Invalid script order.')
    const rows = this.readAttachments()
    const own = rows.filter((row) => row.botId === botId)
    if (previous.length !== own.length || own.some((row, index) => row.scriptId !== previous[index])) {
      throw conflictError('Script order changed. Try again with the current list.')
    }
    const byId = new Map(own.map((row) => [row.scriptId, row]))
    if (order.length !== own.length || new Set(order).size !== own.length || order.some((id) => !byId.has(id))) {
      throw httpError(400, 'Order must contain each attached script exactly once.')
    }
    let index = 0
    this.writeAttachments(rows.map((row) => row.botId === botId ? byId.get(order[index++]) : row))
    this.emit('script-attachment', { botId })
  }

  saveAttachment(botId, scriptId, input) {
    if (!this.rtFor(botId)) throw httpError(404, 'bot not found')
    this.readMeta(scriptId)
    const { trigger, intervalMs = 500, restartOnConnect } = input
    if (restartOnConnect !== undefined && typeof restartOnConnect !== 'boolean') {
      throw httpError(400, 'restart on connect must be a boolean')
    }
    if (trigger !== 'manual' && trigger !== 'interval') throw httpError(400, 'choose a manual or interval trigger')
    if (!Number.isSafeInteger(intervalMs) || intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_INTERVAL_MS) {
      throw httpError(400, `interval must be ${MIN_INTERVAL_MS} to ${MAX_INTERVAL_MS} milliseconds`)
    }
    const rows = this.readAttachments()
    const index = rows.findIndex((row) => row.botId === botId && row.scriptId === scriptId)
    if (index < 0 && rows.filter((row) => row.botId === botId).length >= MAX_ATTACHMENTS_PER_BOT) {
      throw httpError(409, 'this bot has too many script attachments')
    }
    const previous = rows[index]
    const autoStart = trigger === 'interval' && (restartOnConnect ?? previous?.restartOnConnect ?? false)
    const sameTrigger = previous?.trigger === trigger && previous.intervalMs === intervalMs
    if (sameTrigger && (previous.restartOnConnect === true) === autoStart) return
    if (!sameTrigger && this.repeats.has(this.attachmentKey(botId, scriptId))) {
      throw conflictError('stop the repeat before editing its trigger or interval')
    }
    const next = { ...previous, botId, scriptId, trigger, intervalMs, restartOnConnect: autoStart }
    if (index < 0) rows.push(next)
    else rows[index] = next
    this.writeAttachments(rows)
    this.emit('script-attachment', { botId })
  }

  findAttachment(botId, scriptId) {
    const entry = this.readAttachments().find((row) => row.botId === botId && row.scriptId === scriptId)
    if (!entry) throw httpError(404, 'script is not attached to this bot')
    return entry
  }

  removeAttachment(botId, scriptId) {
    this.findAttachment(botId, scriptId)
    this.writeAttachments(this.readAttachments().filter((row) => row.botId !== botId || row.scriptId !== scriptId))
    if (!this.stopRepeat(botId, scriptId)) this.emit('script-attachment', { botId })
  }

  runAttachment(botId, scriptId) {
    const row = this.findAttachment(botId, scriptId)
    if (row.trigger !== 'manual') throw conflictError('this attachment uses an interval trigger')
    return this.requestRun(scriptId, botId)
  }

  startRepeat(botId, scriptId) {
    return this.armRepeat(this.findAttachment(botId, scriptId))
  }

  armRepeat(row) {
    const { botId, scriptId } = row
    if (row.trigger !== 'interval') throw conflictError('choose an interval trigger before starting')
    if (!Number.isSafeInteger(row.intervalMs) || row.intervalMs < MIN_INTERVAL_MS || row.intervalMs > MAX_INTERVAL_MS) {
      throw httpError(400, 'saved script interval is invalid')
    }
    if (!this.readPublishedRaw(scriptId)) throw conflictError('publish the script before starting it')
    const key = this.attachmentKey(botId, scriptId)
    if (this.repeats.has(key)) return
    const rt = this.rtFor(botId)
    if (!rt || rt.status !== 'online' || !rt.bot) throw conflictError('bot is not online')
    if (this.repeats.size >= MAX_ACTIVE_INTERVALS) throw httpError(429, 'too many script repeats are active')
    const now = performance.now()
    const intervalMs = row.intervalMs
    this.repeats.set(key, {
      botId, scriptId, intervalMs,
      nextAt: now + intervalMs,
      firstTick: true,
      lastDispatched: 0
    })
    this.scheduleRepeatTick()
    this.emit('script-attachment', { botId })
  }

  scheduleRepeatTick() {
    if (this.dispatchingRepeats) return
    clearTimeout(this.repeatTimer)
    this.repeatTimer = null
    let earliest = Infinity
    for (const repeat of this.repeats.values()) earliest = Math.min(earliest, repeat.nextAt)
    if (!Number.isFinite(earliest)) return
    this.repeatTimer = setTimeout(() => this.dispatchRepeats(), Math.max(1, Math.ceil(earliest - performance.now())))
    this.repeatTimer.unref()
  }

  dispatchRepeats() {
    this.repeatTimer = null
    this.dispatchingRepeats = true
    try {
      const now = performance.now()
      const due = [...this.repeats.values()].filter((repeat) => repeat.nextAt <= now)
      if (!due.length) return
      const lastByBot = new Map()
      for (const { botId, lastDispatched } of this.repeats.values()) {
        lastByBot.set(botId, Math.max(lastByBot.get(botId) ?? 0, lastDispatched))
      }
      due.sort((a, b) => lastByBot.get(a.botId) - lastByBot.get(b.botId) || a.nextAt - b.nextAt)
      let indexed = true
      try { this.triggers.index() } catch { indexed = false; this.warnTriggerSettings() }
      const byBot = new Map()
      for (const repeat of due) {
        if (!byBot.has(repeat.botId)) byBot.set(repeat.botId, [])
        byBot.get(repeat.botId).push(repeat)
      }
      const order = (repeat) => indexed ? this.priority(repeat.botId, repeat.scriptId) : 0
      for (const repeat of [...byBot.values()].flatMap((group) => group.sort((a, b) => order(a) - order(b)))) {
        const { botId, scriptId, intervalMs } = repeat
        if (this.repeats.get(this.attachmentKey(botId, scriptId)) !== repeat) continue
        // Wait one full interval for the first tick. Then converge to a shared
        // phase so equal-rate attachments can compete fairly for runner slots.
        // Never catch up a missed tick, and avoid a short transition interval.
        if (repeat.firstTick) {
          repeat.firstTick = false
          repeat.nextAt = Math.ceil((now + intervalMs) / intervalMs) * intervalMs
        } else {
          repeat.nextAt += (Math.floor((now - repeat.nextAt) / intervalMs) + 1) * intervalMs
        }
        const rt = this.rtFor(botId)
        if (!rt || rt.status !== 'online' || !rt.bot) {
          this.stopRepeat(botId, scriptId)
          continue
        }
        if (!indexed || rt.startupGeneration !== rt.connectionGeneration || rt.manualMenuClick === rt.bot) continue
        const failed = (err) => {
          if (err.status === 409 || err.status === 429) return // Skip busy ticks; never catch up.
          this.stopRepeat(botId, scriptId)
          this.log(`script repeat stopped for bot ${botId}: ${cleanMessage(err.message, 140)}`)
        }
        try {
          const result = this.requestRun(scriptId, botId, repeat, null, order(repeat))
          const dispatched = () => { repeat.lastDispatched = ++this.repeatOrder }
          if (result instanceof Promise) result.then(dispatched, failed)
          else dispatched()
        } catch (err) { failed(err) }
      }
    } finally {
      this.dispatchingRepeats = false
      this.scheduleRepeatTick()
    }
  }

  stopRepeat(botId, scriptId, cancel = true) {
    // Honor Stop during the grace period even if nothing is running yet.
    this.pendingRepeatStarts.get(botId)?.suppressed.add(scriptId)
    const key = this.attachmentKey(botId, scriptId)
    const repeat = this.repeats.get(key)
    if (!repeat) return false
    this.repeats.delete(key)
    this.scheduleRepeatTick()
    const run = cancel ? this.rtFor(botId)?.scriptRun : null
    if (run?.repeat === repeat) this.cancelRun(run.id)
    this.emit('script-attachment', { botId })
    return true
  }

  cancelRepeatOnConnect(botId) {
    clearTimeout(this.pendingRepeatStarts.get(botId)?.timer)
    this.pendingRepeatStarts.delete(botId)
  }

  stopBotRepeats(botId) {
    this.cancelRepeatOnConnect(botId)
    for (const repeat of this.repeats.values()) {
      if (repeat.botId === botId) this.stopRepeat(botId, repeat.scriptId, false)
    }
  }

  wantsTriggerChat(botId) {
    if (!this.canAutoTrigger()) return false
    try { return this.triggers.wantsChat(botId) } catch { this.warnTriggerSettings(); return false }
  }

  receiveTrigger(bot, generation, event) {
    if (!this.canAutoTrigger()) return
    try { this.triggers.receive(bot.id, generation, event) } catch { this.warnTriggerSettings() }
  }

  // Mineflayer's 'chat' event carries the un-nested text, which a server that
  // wraps its lines in extra components renders empty. Hand the rendered text
  // of the line being emitted to the run that is waiting for chat.
  noteChatLine(bot, generation, text) {
    const run = this.rtFor(bot.id)?.scriptRun
    if (!run || !run.session || run.generation !== generation) return
    run.session.noteChatLine(text)
  }

  tickTriggers() {
    if (!this.canAutoTrigger()) return
    try { this.triggers.tick() } catch { this.warnTriggerSettings() }
  }

  warnTriggerSettings() {
    const now = Date.now()
    if (now - (this.lastTriggerWarning ?? 0) < 30000) return
    this.lastTriggerWarning = now
    this.log('Automatic script trigger could not read its settings.')
  }

  runTrigger(botId, scriptId, generation, event, ids, priority, valid) {
    const rt = this.rtFor(botId)
    if (!rt || rt.status !== 'online' || !rt.bot || (generation != null && generation !== rt.connectionGeneration)) return { status: 'offline' }
    if (event.type === 'time' && event.at < rt.onlineAt) return { status: 'offline' }
    if (rt.startupGeneration !== rt.connectionGeneration || (event.type === 'time' && event.at < rt.startupAt)) return { status: 'starting' }
    const status = ({ run }) => run.status === 'running' ? 'started' : run.status
    const failed = (err) => err.status === 409 || err.status === 429 ? 'busy' : 'unavailable'
    try {
      const result = this.requestRun(scriptId, botId, null, { ids, event }, priority, valid)
      return result instanceof Promise ? { status: 'queued', later: result.then(status, failed) } : { status: status(result) }
    } catch (err) { return { status: failed(err) } }
  }

  consoleClosePending(rt) {
    return !!rt.consoleClose && rt.consoleClose.client === rt.bot && rt.consoleClose.generation === rt.connectionGeneration
  }

  // A single claim per bot during preemption. This is not a run queue: a
  // higher-priority request may replace it, and lower/equal requests are dropped.
  withPriority(botId, priority, start, manual = false) {
    const rt = this.rtFor(botId)
    if (!rt || rt.status !== 'online' || !rt.bot) throw conflictError('bot is not online')
    if (this.consoleClosePending(rt)) throw conflictError('bot is waiting for a Console inventory close')
    const handoff = this.handoffs.get(botId)
    const run = rt.scriptRun
    if (handoff && priority >= handoff.priority) throw conflictError('bot has higher or equal priority work')
    if (run && !manual && priority >= this.priority(botId, run.scriptId)) {
      throw conflictError('bot has higher or equal priority work')
    }
    const settling = rt.scriptReservation || this.hasUnfinishedRun(botId)
    if (!manual && !run && !handoff) {
      if (settling) throw conflictError('bot is waiting for the previous script run to finish')
      return start()
    }
    const client = rt.bot
    const generation = rt.connectionGeneration
    const claim = { priority, manual }
    const valid = () => this.handoffs.get(botId) === claim && this.rtFor(botId) === rt &&
      rt.status === 'online' && rt.bot === client && rt.connectionGeneration === generation
    this.handoffs.set(botId, claim)
    return (async () => {
      try {
        if (run) this.cancelRun(run.id, { keepRepeat: true, reason: manual ? 'preempted by a Console command' : 'preempted by a higher-priority script' })
        const deadline = performance.now() + HANDOFF_MS
        while (valid() && (rt.scriptReservation || this.hasUnfinishedRun(botId)) && performance.now() < deadline) await delay(15)
        if (!valid()) throw conflictError('bot disconnected or higher-priority work took over')
        if (rt.scriptReservation || this.hasUnfinishedRun(botId)) throw conflictError('previous script did not stop in time')
        return await start(valid, claim)
      } finally {
        if (this.handoffs.get(botId) === claim) this.handoffs.delete(botId)
      }
    })()
  }

  requestRun(scriptId, botId, repeat = null, trigger = null, priority = this.priority(botId, scriptId), validTrigger) {
    const rt = this.rtFor(botId)
    if (!rt || rt.startupGeneration !== rt.connectionGeneration) throw conflictError('bot is still running startup commands')
    if (!this.readPublishedRaw(scriptId)) throw conflictError('publish the script before running it')
    return this.withPriority(botId, priority, (_, claim) => {
      if (repeat && this.repeats.get(this.attachmentKey(botId, scriptId)) !== repeat) throw conflictError('repeat stopped')
      if (trigger || (claim && priority <= MAX_ATTACHMENTS_PER_BOT)) this.findAttachment(botId, scriptId)
      if (claim && validTrigger && (!this.canAutoTrigger() || !validTrigger())) throw conflictError('trigger changed while waiting')
      return this.startRun(scriptId, botId, repeat, trigger, claim)
    })
  }

  // ---- runs ----------------------------------------------------------------

  rtFor(botId) {
    if (!this.botManager || !this.botManager.state) return null
    const bot = this.botManager.state.bots.find((item) => item.id === botId)
    if (!bot) return null
    return this.botManager.runtime(bot)
  }

  isReserved(run) {
    const rt = this.rtFor(run.botId)
    return !!(rt && rt.scriptReservation && rt.scriptReservation.runId === run.id)
  }

  runMeta(run) {
    return {
      id: run.id,
      scriptId: run.scriptId,
      revision: run.revision,
      botId: run.botId,
      status: run.status,
      error: run.error || null,
      startedAt: run.startedAt,
      endedAt: run.endedAt || null,
      reserved: this.isReserved(run),
      logLines: run.logs.length
    }
  }

  emitRun(run) {
    this.emit('script-run', this.runMeta(run))
  }

  listRuns() {
    return [...this.runs.values()]
      .map((run) => this.runMeta(run))
      .sort((a, b) => b.startedAt - a.startedAt)
  }

  getRun(runId) {
    const run = this.runs.get(runId)
    if (!run) throw httpError(404, 'run not found')
    return { ...this.runMeta(run), logs: [...run.logs] }
  }

  activeRunCount() {
    let count = 0
    for (const run of this.runs.values()) if (!run.finished) count++
    return count
  }

  hasUnfinishedRun(botId) {
    for (const run of this.runs.values()) if (run.botId === botId && !run.finished) return true
    return false
  }

  runnerSlotsTaken(claim) {
    let count = this.activeRunCount()
    for (const [botId, pending] of this.handoffs) {
      // A pending script inherits the slot of the run it displaced. Do not
      // count it twice while its predecessor is still shutting down.
      if (!pending.manual && pending !== claim && !this.hasUnfinishedRun(botId)) count++
    }
    return count
  }

  startRun(scriptId, botId, repeat = null, trigger = null, claim) {
    if (this.handoffs.get(botId) !== claim) throw conflictError('bot has higher priority work')
    const meta = this.readMeta(scriptId)
    const published = this.readPublishedRaw(scriptId)
    if (!published) throw conflictError('publish the script before running it')
    if (!this.botManager || !this.botManager.state) throw httpError(500, 'bot manager unavailable')
    const bot = this.botManager.state.bots.find((item) => item.id === botId)
    if (!bot) throw httpError(404, 'bot not found')
    const rt = this.botManager.runtime(bot)
    if (this.consoleClosePending(rt)) throw conflictError('bot is waiting for a Console inventory close')
    if (rt.scriptRun) throw conflictError('this bot already has a script run', { runId: rt.scriptRun.id })
    if (rt.scriptReservation) {
      throw conflictError('this bot is waiting for a cancelled script action to settle', { runId: rt.scriptReservation.runId })
    }
    if (this.hasUnfinishedRun(botId)) {
      throw conflictError('this bot is waiting for the previous script run to finish')
    }
    if (rt.status !== 'online' || !rt.bot) throw conflictError('bot is not online')
    if (rt.manualMenuClick === rt.bot) throw conflictError('this bot is waiting for a manual menu click to finish')
    if (rt.startupGeneration !== rt.connectionGeneration) throw conflictError('bot is still running startup commands')
    if (this.runnerSlotsTaken(claim) >= this.maxConcurrent) throw httpError(429, 'too many script runs are active')

    const run = {
      id: crypto.randomBytes(8).toString('hex'),
      scriptId,
      scriptName: meta.name,
      revision: published.revision,
      botId,
      repeat,
      trigger,
      generation: rt.connectionGeneration,
      status: 'running',
      error: null,
      startedAt: Date.now(),
      endedAt: null,
      logs: [],
      logBytes: 0,
      logBudget: 2000,
      pending: new Set(),
      session: null,
      kill: null,
      finished: false
    }
    rt.scriptRun = run
    this.runs.set(run.id, run)

    const client = rt.bot
    const session = new ScriptSession(this, run, bot, rt, client, run.generation)
    run.session = session

    let handle
    try {
      handle = this.sandbox({
        source: published.source,
        call: (method, params) => session.call(method, params),
        onLog: (line) => this.addLog(run, line)
      })
    } catch (err) {
      this.finishRun(run, { ok: false, error: sandboxErrorPayload(err) })
      this.emitRun(run)
      this.log(`script run ${run.id} could not start (${run.error.code})`)
      return { runId: run.id, run: this.runMeta(run) }
    }
    run.kill = () => handle.kill()
    handle.promise.then(
      (result) => this.finishRun(run, result),
      (err) => this.finishRun(run, { ok: false, error: sandboxErrorPayload(err) })
    )
    this.emitRun(run)
    this.log(`script run ${run.id} started on bot ${bot.id} revision ${published.revision}`)
    return { runId: run.id, run: this.runMeta(run) }
  }

  connectionActive(rt, run) {
    return !!(rt && rt.bot && rt.connectionGeneration === run.generation)
  }

  finishRun(run, result) {
    if (run.finished) return
    run.finished = true
    if (run.status !== 'canceled') {
      run.endedAt = Date.now()
      if (result && result.ok) {
        run.status = 'succeeded'
        run.error = null
      } else {
        run.status = 'failed'
        run.error = runErrorPayload(result && result.error)
      }
    }
    const rt = this.rtFor(run.botId)
    if (rt && rt.scriptRun === run) rt.scriptRun = null
    if (run.session) run.session.close()
    if (rt) {
      if (run.pending.size > 0 && this.connectionActive(rt, run)) {
        rt.scriptReservation = { runId: run.id, since: Date.now(), generation: run.generation }
      } else if (rt.scriptReservation && rt.scriptReservation.runId === run.id) {
        rt.scriptReservation = null
      }
    }
    this.emitRun(run)
    if (run.status === 'failed' && run.repeat && this.repeats.get(this.attachmentKey(run.botId, run.scriptId)) === run.repeat) {
      this.stopRepeat(run.botId, run.scriptId, false)
    }
    if (run.trigger) {
      const { event, ids } = run.trigger
      run.trigger = null
      this.triggers.finished(run.botId, run.scriptId, ids, event, run.status)
    }
    this.log(`script run ${run.id} ${run.status}${run.error ? ` (${run.error.code})` : ''}`)
    this.trimRuns()
  }

  cancelRun(runId, { keepRepeat = false, reason = 'run cancelled' } = {}) {
    const run = this.runs.get(runId)
    if (!run) return null
    if (run.status !== 'running') return run
    if (!keepRepeat && run.repeat && this.repeats.get(this.attachmentKey(run.botId, run.scriptId)) === run.repeat) {
      this.stopRepeat(run.botId, run.scriptId, false)
    }
    run.status = 'canceled'
    run.error = { code: 'CANCELLED', message: reason }
    run.endedAt = Date.now()
    if (run.session) run.session.close()
    const rt = this.rtFor(run.botId)
    if (run.kill) run.kill()
    if (rt && rt.scriptRun === run) rt.scriptRun = null
    if (rt) {
      if (run.pending.size > 0 && this.connectionActive(rt, run)) {
        rt.scriptReservation = { runId: run.id, since: Date.now(), generation: run.generation }
      } else if (rt.scriptReservation && rt.scriptReservation.runId === run.id) {
        rt.scriptReservation = null
      }
    }
    this.emitRun(run)
    this.log(`script run ${run.id} canceled`)
    return run
  }

  cancelForBot(runId, message = 'run cancelled') {
    const run = this.runs.get(runId)
    if (!run) return
    if (run.status === 'running') {
      run.status = 'canceled'
      run.error = { code: 'CANCELLED', message }
      run.endedAt = Date.now()
    }
    if (run.session) run.session.close()
    if (run.kill) run.kill()
    const rt = this.rtFor(run.botId)
    if (rt && rt.scriptRun === run) rt.scriptRun = null
    this.emitRun(run)
  }

  onNewConnection(bot, rt, generation) {
    const stale = rt.scriptRun
    if (stale && stale.generation !== generation) this.cancelForBot(stale.id, 'bot reconnected')
    if (rt.scriptReservation && rt.scriptReservation.generation !== generation) {
      const run = this.runs.get(rt.scriptReservation.runId)
      rt.scriptReservation = null
      if (run) this.emitRun(run)
    }
  }

  onBotOnline(bot, rt, generation) {
    this.cancelRepeatOnConnect(bot.id)
    const pending = { suppressed: new Set(), timer: null }
    pending.timer = setTimeout(() => {
      if (this.pendingRepeatStarts.get(bot.id) !== pending) return
      this.pendingRepeatStarts.delete(bot.id)
      if (rt.connectionGeneration !== generation || rt.status !== 'online' || !rt.bot || this.rtFor(bot.id) !== rt) return
      let attachments
      try {
        attachments = this.readAttachments()
      } catch (err) {
        this.log(`could not read repeats for bot ${bot.id}: ${cleanMessage(err.message, 140)}`)
        return
      }
      for (const row of attachments) {
        const { botId, scriptId, trigger, restartOnConnect } = row
        if (botId !== bot.id || trigger !== 'interval' || restartOnConnect !== true ||
            pending.suppressed.has(scriptId) || this.repeats.has(this.attachmentKey(botId, scriptId))) continue
        try {
          this.armRepeat(row)
        } catch (err) {
          this.log(`could not start repeat ${scriptId} on connect for bot ${botId}: ${cleanMessage(err.message, 140)}`)
        }
      }
    }, REPEAT_CONNECT_DELAY_MS)
    pending.timer.unref()
    this.pendingRepeatStarts.set(bot.id, pending)
  }

  onConnectionEnd(bot, rt, generation) {
    this.stopBotRepeats(bot.id)
    const run = rt.scriptRun
    if (run && run.generation === generation) this.cancelForBot(run.id, 'bot disconnected')
    if (rt.scriptReservation && rt.scriptReservation.generation === generation) {
      const reserved = this.runs.get(rt.scriptReservation.runId)
      rt.scriptReservation = null
      if (reserved) this.emitRun(reserved)
    }
    rt.windowBinding = null
  }

  onBotStopped(bot, rt) {
    this.stopBotRepeats(bot.id)
    const run = rt.scriptRun
    if (run) this.cancelForBot(run.id, 'bot stopped')
    if (rt.scriptReservation) {
      const reserved = this.runs.get(rt.scriptReservation.runId)
      rt.scriptReservation = null
      if (reserved) this.emitRun(reserved)
    }
    rt.windowBinding = null
  }

  cancelAll(message = 'panel shutting down') {
    this.handoffs.clear()
    for (const botId of this.pendingRepeatStarts.keys()) this.cancelRepeatOnConnect(botId)
    for (const repeat of this.repeats.values()) this.stopRepeat(repeat.botId, repeat.scriptId, false)
    for (const run of this.runs.values()) {
      if (run.status === 'running') this.cancelForBot(run.id, message)
      if (run.session) run.session.close()
      if (run.kill) run.kill()
    }
    for (const rt of this.botManager ? this.botManager.runtimes.values() : []) {
      rt.scriptRun = null
      rt.scriptReservation = null
      rt.windowBinding = null
    }
  }

  maybeReleaseReservation(run) {
    const rt = this.rtFor(run.botId)
    if (!rt) return
    if (rt.scriptReservation && rt.scriptReservation.runId === run.id && run.pending.size === 0) {
      rt.scriptReservation = null
      this.emitRun(run)
      this.trimRuns()
    }
  }

  addLog(run, line) {
    if (run.status !== 'running' || run.logBudget <= 0) return
    run.logBudget--
    const text = String(line == null ? '' : line).replace(/\r/g, '').slice(0, MAX_LOG_LINE)
    if (!text) return
    run.logs.push(text)
    run.logBytes += Buffer.byteLength(text, 'utf8') + 1
    while (run.logs.length > MAX_LOG_LINES || run.logBytes > MAX_LOG_BYTES) {
      const removed = run.logs.shift()
      run.logBytes -= Buffer.byteLength(removed, 'utf8') + 1
    }
    this.emit('script-log', { runId: run.id, line: text, at: Date.now() })
  }

  trimRuns() {
    if (this.runs.size <= MAX_STORED_RUNS) return
    for (const [id, run] of this.runs) {
      if (this.runs.size <= MAX_STORED_RUNS) break
      if (!run.finished || this.isReserved(run)) continue
      this.runs.delete(id)
    }
  }
}

class ScriptSession {
  constructor(manager, run, bot, rt, client, generation) {
    this.manager = manager
    this.run = run
    this.bot = bot
    this.rt = rt
    this.client = client
    this.generation = generation
    this.closed = false
    this.waiters = new Set()
    this.actionTail = Promise.resolve()
    this.actionCount = 0
    this.variableCallsLeft = MAX_VARIABLE_CALLS_PER_RUN
    this.pendingChatText = null
    this.onChat = (username, message) => this.handleChat(username, message)
    this.onWindowOpen = () => this.handleWindow()
    client.on('chat', this.onChat)
    client.on('windowOpen', this.onWindowOpen)
  }

  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.client.removeListener('chat', this.onChat)
      this.client.removeListener('windowOpen', this.onWindowOpen)
    } catch {}
    for (const waiter of [...this.waiters]) {
      this.rejectWaiter(waiter, 'CANCELLED', 'script session ended')
    }
  }

  validConnection() {
    return !this.closed &&
      this.rt.connectionGeneration === this.generation &&
      this.rt.bot === this.client
  }

  rejectWaiter(waiter, code, message) {
    if (!this.waiters.has(waiter)) return
    this.waiters.delete(waiter)
    clearTimeout(waiter.timer)
    waiter.reject(codedError(code, message))
  }

  addWaiter(kind, ms) {
    if (this.waiters.size >= MAX_PENDING_WAITS) throw codedError('BUSY', 'too many pending bot waits')
    return new Promise((resolve, reject) => {
      const waiter = { kind, resolve, reject, timer: null }
      waiter.timer = setTimeout(() => {
        this.rejectWaiter(waiter, 'WAIT_TIMEOUT', 'timed out waiting for the bot')
      }, ms)
      this.waiters.add(waiter)
    })
  }

  // Mineflayer emits 'message' and then, from the same packet, 'messagestr'
  // and its parsed 'chat'. The rendered text therefore arrives just before
  // the 'chat' event and belongs to it; drop it again if no chat follows.
  noteChatLine(text) {
    if (!text) return
    this.pendingChatText = text
    queueMicrotask(() => {
      if (this.pendingChatText === text) this.pendingChatText = null
    })
  }

  handleChat(username, message) {
    const rendered = this.pendingChatText
    this.pendingChatText = null
    const text = rendered || message
    for (const waiter of [...this.waiters]) {
      if (waiter.kind !== 'chat') continue
      this.waiters.delete(waiter)
      clearTimeout(waiter.timer)
      waiter.resolve({
        username: safeText(username, 64),
        message: safeText(text, MAX_LOG_LINE),
        at: Date.now()
      })
    }
  }

  handleWindow() {
    const window = this.windowSnapshot()
    if (!window) return
    for (const waiter of [...this.waiters]) {
      if (waiter.kind !== 'window') continue
      this.waiters.delete(waiter)
      clearTimeout(waiter.timer)
      waiter.resolve(window)
    }
  }

  windowSnapshot() {
    if (!this.validConnection()) return null
    const binding = this.rt.windowBinding
    if (!binding || binding.generation !== this.generation) return null
    if (this.client.currentWindow !== binding.window || binding.window.id !== binding.id) return null
    return {
      token: binding.token,
      id: binding.id,
      title: safeText(binding.window.title, 128),
      slots: slotsJson(binding.window.slots)
    }
  }

  snapshotData() {
    const client = this.client
    const entity = client.entity
    const position = entity && entity.position
      ? { x: finiteNumber(entity.position.x), y: finiteNumber(entity.position.y), z: finiteNumber(entity.position.z) }
      : null
    return {
      username: safeText(client.username, 64),
      position,
      health: finiteNumber(client.health),
      food: finiteNumber(client.food),
      inventory: inventoryJson(client),
      window: this.windowSnapshot()
    }
  }

  queueAction(fn) {
    if (this.actionCount >= MAX_QUEUED_ACTIONS) throw codedError('BUSY', 'too many pending bot actions')
    this.actionCount++
    const queued = this.actionTail.then(() => {
      if (this.closed || this.run.status !== 'running' || this.rt.scriptRun !== this.run) {
        throw codedError('CANCELLED', 'run is no longer active')
      }
      if (!this.validConnection() || this.rt.status !== 'online') {
        throw codedError('DISCONNECTED', 'bot is not connected')
      }
      return fn()
    }).finally(() => { this.actionCount-- })
    this.actionTail = queued.catch(() => {})
    return queued
  }

  async trackAction(fn) {
    let promise
    try {
      promise = Promise.resolve(fn())
    } catch (err) {
      throw codedError('BOT_ERROR', cleanMessage(err && err.message ? err.message : err, 300))
    }
    this.run.pending.add(promise)
    const tracked = promise.finally(() => {
      this.run.pending.delete(promise)
      this.manager.maybeReleaseReservation(this.run)
    })
    tracked.catch(() => {})
    try {
      return await tracked
    } catch (err) {
      const failure = codedError(typeof err.code === 'string' && err.code ? err.code.slice(0, 40) : 'BOT_ERROR', cleanMessage(err && err.message ? err.message : err, 300))
      throw failure
    }
  }

  async call(method, params) {
    if (this.closed || this.run.status !== 'running') throw codedError('CANCELLED', 'run is no longer active')
    if (!BOT_METHODS.has(method)) throw codedError('UNKNOWN_METHOD', 'method not allowed')
    if (!this.validConnection()) throw codedError('DISCONNECTED', 'bot is not connected')

    if (method === 'chat') {
      if (typeof params.text !== 'string') throw codedError('INVALID_PARAMS', 'text must be a string')
      const text = params.text.trim()
      if (!text || text.length > MAX_CHAT_CHARS || /[\r\n]/.test(params.text)) {
        throw codedError('INVALID_PARAMS', 'invalid chat text')
      }
      return this.queueAction(() => this.trackAction(() => this.client.chat(text))).then(() => null)
    }

    if (VARIABLE_METHODS.has(method)) {
      if (this.variableCallsLeft === 0) throw codedError('STORAGE_LIMIT', 'a run can make at most 256 variable calls')
      this.variableCallsLeft--
      const { scriptId, botId } = this.run
      return this.manager.variables.call(this.manager.dirFor(scriptId), botId, method, params, () => {
        if (this.closed || this.run.status !== 'running' || this.rt.scriptRun !== this.run) {
          throw codedError('CANCELLED', 'run is no longer active')
        }
        if (!this.validConnection()) throw codedError('DISCONNECTED', 'bot is not connected')
      }, { bot: this.bot && this.bot.name, script: this.run.scriptName })
    }

    if (method === 'trigger') return this.run.trigger?.event ?? null

    if (method === 'snapshot') {
      return this.snapshotData()
    }

    if (method === 'waitForChat') {
      const ms = timeoutMs(params.timeoutMs)
      return this.addWaiter('chat', ms)
    }

    if (method === 'waitForWindow') {
      const ms = timeoutMs(params.timeoutMs)
      const current = this.windowSnapshot()
      if (current) return current
      return this.addWaiter('window', ms)
    }

    if (method === 'closeWindow') {
      const { token } = params
      if (!Number.isSafeInteger(token) || token < 1) throw codedError('INVALID_PARAMS', 'closeWindow requires a window token')
      return this.queueAction(() => {
        const binding = this.rt.windowBinding
        if (!binding || binding.token !== token || binding.generation !== this.generation ||
            this.client.currentWindow !== binding.window || binding.window.id !== binding.id) {
          throw codedError('STALE_WINDOW', 'window changed; take a fresh snapshot before closing')
        }
        return this.trackAction(async () => {
          // A local windowClose is not proof that Mineflayer's action has settled.
          await this.client.closeWindow(binding.window)
          await delay(55)
          if (!this.validConnection()) throw codedError('DISCONNECTED', 'script no longer owns this connection')
          if (this.client.currentWindow) throw codedError('WINDOW_OPEN', 'an inventory is still open after close')
          return null
        })
      })
    }

    if (method === 'clickSlot') {
      const { token, slot, button, mode } = params
      if (!Number.isInteger(token) || !Number.isInteger(slot) || !Number.isInteger(button) || !Number.isInteger(mode)) {
        throw codedError('INVALID_PARAMS', 'clickSlot requires integer token, slot, button and mode')
      }
      if (slot < 0 || slot >= MAX_WINDOW_SLOTS || button < 0 || button > 2 || mode < 0 || mode > 6) {
        throw codedError('INVALID_PARAMS', 'clickSlot arguments are out of range')
      }
      return this.queueAction(() => {
        const binding = this.rt.windowBinding
        if (!binding || binding.token !== token || binding.generation !== this.generation ||
            this.client.currentWindow !== binding.window || binding.window.id !== binding.id) {
          throw codedError('STALE_WINDOW', 'window changed; take a fresh snapshot before clicking')
        }
        if (!Array.isArray(binding.window.slots) || slot >= binding.window.slots.length) {
          throw codedError('INVALID_PARAMS', 'slot is out of range for the open window')
        }
        // Reject before entering Mineflayer's asynchronous delay, which could select a different window.
        if (slot >= this.client.QUICK_BAR_START && this.client.lastDigTime != null &&
            Date.now() - this.client.lastDigTime < CLICK_DIG_COOLDOWN_MS) {
          throw codedError('BUSY', 'wait for the post-dig click cooldown and take a fresh snapshot')
        }
        return this.trackAction(() => this.client.clickWindow(slot, button, mode))
      }).then(() => null)
    }

    throw codedError('UNKNOWN_METHOD', 'method not allowed')
  }
}

module.exports = {
  ScriptManager,
  MAX_SOURCE_BYTES,
  MAX_SOURCE_JSON_BYTES,
  MAX_REVISIONS,
  MAX_CONCURRENT_RUNS,
  MAX_LOG_LINES,
  MAX_LOG_BYTES,
  BOT_METHODS
}
