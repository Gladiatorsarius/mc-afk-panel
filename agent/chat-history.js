'use strict'

const fs = require('node:fs')

const RETAINED = 5000
const PAGE_SIZE = 50
const TEXT_LIMIT = 1024
const QUEUE_LIMIT = 8192
const MAX_TIME = 8_640_000_000_000_000

function historyFilter(params) {
  const invalid = (message) => { throw Object.assign(new Error(message), { status: 400 }) }
  const number = (key, min, max) => {
    const raw = params.get(key)
    if (raw === null) return null
    if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) invalid(`invalid ${key}`)
    return Number(raw)
  }
  const q = (params.get('q') || '').trim()
  if (q.length > 150) invalid('search text is too long')
  const from = number('from', 0, MAX_TIME)
  const to = number('to', 0, MAX_TIME)
  if (from !== null && to !== null && from >= to) invalid('Start time must be before end time.')
  return { q: q.toLowerCase(), from, to, before: number('before', 1, Number.MAX_SAFE_INTEGER) }
}

function boundText(text) {
  return text.length <= TEXT_LIMIT ? text : text.slice(0, TEXT_LIMIT - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
}

class ChatHistory {
  constructor(file, activeBotIds, log) {
    this.file = file
    this.activeBotIds = activeBotIds
    this.log = log
    this.pending = []
    this.reconcileNeeded = fs.existsSync(file)
    this.removals = new Set()
    this.incomplete = new Set()
    this.lastError = null
  }

  open() {
    if (this.db) return this.db
    const { DatabaseSync } = require('node:sqlite')
    fs.closeSync(fs.openSync(this.file, 'a', 0o600))
    fs.chmodSync(this.file, 0o600)
    const db = new DatabaseSync(this.file)
    try {
      db.exec(`PRAGMA auto_vacuum = FULL;
        PRAGMA secure_delete = ON;
        CREATE TABLE IF NOT EXISTS chat_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          bot_id TEXT NOT NULL,
          at INTEGER NOT NULL,
          text TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS chat_by_bot ON chat_messages (bot_id, id);`)
      db.function('chat_lower', { deterministic: true }, (text) => text.toLowerCase())
      this.purge = db.prepare('DELETE FROM chat_messages WHERE bot_id = ?')
      this.insert = db.prepare('INSERT INTO chat_messages (bot_id, at, text) VALUES (?, ?, ?)')
      this.trim = db.prepare(`DELETE FROM chat_messages WHERE bot_id = ? AND id <= (
        SELECT id FROM chat_messages WHERE bot_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?
      )`)
      this.db = db
      return db
    } catch (err) {
      db.close()
      throw err
    }
  }

  append(botId, raw, redact = String) {
    if (typeof raw !== 'string' || !raw) return
    if (this.pending.length === QUEUE_LIMIT) {
      this.incomplete.add(botId)
      return
    }
    // Keep both redaction work and the stored record bounded. Do not store NULs:
    // text binding doesn't round-trip them on all Node 22 versions.
    const text = boundText(redact(boundText(raw))).replaceAll('\u0000', '\uFFFD')
    if (!text.trim()) return
    this.pending.push({ botId, at: Date.now(), text })
  }

  remove(botId) {
    this.pending = this.pending.filter((entry) => entry.botId !== botId)
    this.incomplete.delete(botId)
    if (this.db || fs.existsSync(this.file)) this.removals.add(botId)
  }

  flush() {
    if (!this.pending.length && !this.reconcileNeeded && !this.removals.size) return true
    const batch = this.pending
    this.pending = []
    let started = false
    try {
      const db = this.open()
      db.exec('BEGIN')
      started = true
      for (const botId of this.removals) this.purge.run(botId)
      const activeIds = this.reconcileNeeded && this.activeBotIds()
      if (activeIds) {
        const active = new Set(activeIds)
        for (const { bot_id: botId } of db.prepare('SELECT DISTINCT bot_id FROM chat_messages').all()) {
          if (!active.has(botId)) this.purge.run(botId)
        }
      }
      const touched = new Set()
      for (const { botId, at, text } of batch) {
        this.insert.run(botId, at, text)
        touched.add(botId)
      }
      for (const botId of touched) this.trim.run(botId, botId, RETAINED)
      db.exec('COMMIT')
      this.reconcileNeeded = false
      this.removals.clear()
      this.lastError = null
      return true
    } catch (err) {
      if (started) {
        try { this.db.exec('ROLLBACK') } catch {}
      }
      for (const { botId } of batch) this.incomplete.add(botId)
      // Avoid repeating an error each second while the disk is unavailable.
      const code = err.code || 'unknown error'
      if (this.lastError !== code) this.log(`chat history write failed (${code})`)
      this.lastError = code
      return false
    }
  }

  page(botId, { q, from, to, before }) {
    const clauses = ['bot_id = ?']
    const args = [botId]
    for (const [filter, condition] of [[before, 'id < ?'], [from, 'at >= ?'], [to, 'at < ?']]) {
      if (filter !== null) {
        clauses.push(condition)
        args.push(filter)
      }
    }
    if (q) {
      clauses.push('instr(chat_lower(text), ?) > 0')
      args.push(q)
    }
    const entries = this.open().prepare(`SELECT id, at, text FROM chat_messages
      WHERE ${clauses.join(' AND ')} ORDER BY id DESC LIMIT ?`).all(...args, PAGE_SIZE + 1)
    const next = entries.length > PAGE_SIZE
    if (next) entries.pop()
    return { entries, before: next ? entries.at(-1).id : null, incomplete: this.incomplete.has(botId) }
  }

  close() {
    this.flush()
    this.db?.close()
    this.db = null
  }
}

module.exports = { ChatHistory, historyFilter, RETAINED, PAGE_SIZE, TEXT_LIMIT, QUEUE_LIMIT }
