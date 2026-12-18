'use strict'

const mineflayer = require('mineflayer')
const auth = require('./auth')
const versions = require('./versions')
const webhooks = require('./webhooks')
const { watchPlayerInventory } = require('./inventory')

const TRANSIENT_DELAYS = [30, 60, 120, 300]
const JOIN_DELAYS = [60, 120, 300]
const JITTER = 0.2
const CONNECT_TIMEOUT_MS = 75000
const ONLINE_RESET_MS = 120000
const DEFAULT_JOIN_DELAY_MS = 1500
const ANTI_IDLE_LOOK_MS = 30000
const inventorySnapshots = new WeakMap()

class NeedsLoginError extends Error {
  constructor() {
    super('Microsoft sign-in required')
    this.code = 'NEEDS_LOGIN'
  }
}

function reasonText(reason) {
  if (reason == null) return ''
  if (typeof reason === 'string') return reason
  try { return JSON.stringify(reason) } catch { return String(reason) }
}

// Pure so the backoff/classification unit test can check it without a bot.
function classifyFailure({ message = '', kickReason = '', spawned = false }) {
  const text = `${message} ${kickReason}`.toLowerCase()
  if (/(banned|blacklist|whitelist|not white-?listed|duplicate|already (logged|connected|online)|unsupported|not supported|incompatible|outdated)/.test(text)) {
    return { cls: 'fatal' }
  }
  if (/(invalid (credentials|token|session)|failed to obtain profile|authentication (failed|required)|unable to authenticate|\b401\b)/.test(text)) {
    return { cls: 'auth' }
  }
  if ((kickReason && !spawned) || /(wait|slow down|throttle|too fast|queue)/.test(text)) {
    return { cls: 'join' }
  }
  return { cls: 'transient' }
}

function nextDelay(cls, attempt, rng = Math.random) {
  const values = cls === 'join' ? JOIN_DELAYS : TRANSIENT_DELAYS
  const base = values[Math.min(Math.max(0, attempt), values.length - 1)]
  const jittered = Math.round(base * 1000 * (1 - JITTER + rng() * JITTER * 2))
  // Join throttles have a hard floor; transient retries use symmetric jitter.
  return cls === 'join' ? Math.max(base * 1000, jittered) : jittered
}

function sameAddress(a, b) {
  return a.host.toLowerCase() === b.host.toLowerCase() && Number(a.port) === Number(b.port)
}

class BotManager {
  constructor({ state, saveNow, save, changed, log, emit, probes }) {
    this.state = state
    this.saveNow = saveNow
    this.save = save
    this.changed = changed
    this.log = log
    this.emit = emit
    this.probes = probes || null
    this.runtimes = new Map()
    this.shuttingDown = false
    this.scripts = null
  }

  setScripts(manager) {
    this.scripts = manager
  }

  runtime(bot) {
    if (!this.runtimes.has(bot.id)) {
      this.runtimes.set(bot.id, {
        status: 'offline',
        attempt: 0,
        retryAt: 0,
        lastError: null,
        bot: null,
        lines: [],
        needsLogin: false,
        onlineAt: 0,
        lastLook: 0,
        spawnedThisAttempt: false,
        kickReason: '',
        joinTimer: null,
        resetTimer: null,
        connectionGeneration: 0,
        startupGeneration: null,
        windowBinding: null,
        windowToken: 0,
        scriptRun: null,
        scriptReservation: null
      })
    }
    return this.runtimes.get(bot.id)
  }

  describe(bot) {
    const rt = this.runtime(bot)
    return {
      status: rt.status,
      attempt: rt.attempt,
      retryAt: rt.retryAt || null,
      lastError: rt.lastError,
      onlineSeconds: rt.status === 'online' && rt.onlineAt ? Math.round((Date.now() - rt.onlineAt) / 1000) : 0
    }
  }

  inventory(bot) {
    const rt = this.runtime(bot)
    if (rt.bot && rt.status === 'online') return { ...inventorySnapshots.get(rt.bot)(), botStatus: rt.status }
    return { status: rt.status === 'connecting' ? 'loading' : 'offline', botStatus: rt.status }
  }

  logBot(bot, line) {
    const rt = this.runtime(bot)
    const text = `${new Date().toISOString()} ${line}`
    rt.lines.push(text)
    if (rt.lines.length > 100) rt.lines.shift()
    this.log(`[bot ${bot.name}] ${line}`)
    this.emit('log', { botId: bot.id, line: text })
  }

  notify(bot, event, detail) {
    const url = bot.settings.webhookUrl
    if (!url) return
    webhooks.send(url, { event, botId: bot.id, botName: bot.name, detail: detail || null, at: Date.now() })
      .catch((err) => this.logBot(bot, `webhook ${event} failed: ${err.message}`))
  }

  account(bot) {
    return this.state.accounts.find((a) => a.id === bot.accountId) || null
  }

  server(bot) {
    return this.state.servers.find((s) => s.id === bot.serverId) || null
  }

  restore() {
    let index = 0
    for (const bot of this.state.bots) {
      const rt = this.runtime(bot)
      const account = this.account(bot)
      if (bot.desiredState !== 'running') {
        rt.status = 'offline'
        continue
      }
      if (!account || account.needsLogin) {
        rt.status = 'needsLogin'
        rt.lastError = 'Microsoft sign-in required'
        continue
      }
      rt.attempt = 0
      rt.status = 'scheduled'
      rt.retryAt = Date.now() + this.staggerDelay(index++)
      this.logBot(bot, `queued after agent start, retry in ${Math.round((rt.retryAt - Date.now()) / 1000)}s`)
    }
    this.changed()
  }

  staggerDelay(index) {
    const base = Number(this.state.settings.staggerMs) || 2000
    const delay = base * (index + 1)
    return Math.round(delay * (1 - JITTER + Math.random() * JITTER * 2))
  }

  start(bot, index = 0) {
    const rt = this.runtime(bot)
    if (this.probes && this.probes.hasConflict(bot.accountId, this.server(bot))) {
      const error = new Error('version check is running for this account and server')
      error.status = 409
      throw error
    }
    bot.desiredState = 'running'
    this.saveNow()
    if (rt.bot || rt.status === 'connecting' || rt.status === 'online') {
      this.changed()
      return
    }
    rt.needsLogin = false
    rt.attempt = 0
    rt.status = 'scheduled'
    rt.retryAt = Date.now() + (index > 0 ? this.staggerDelay(index - 1) : 0)
    this.logBot(bot, 'start requested')
    this.changed()
  }

  stop(bot) {
    const rt = this.runtime(bot)
    bot.desiredState = 'stopped'
    this.saveNow()
    clearTimeout(rt.joinTimer)
    clearTimeout(rt.resetTimer)
    rt.retryAt = 0
    rt.status = 'offline'
    rt.needsLogin = false
    const client = rt.bot
    rt.bot = null
    rt.windowBinding = null
    if (this.scripts) this.scripts.onBotStopped(bot, rt)
    if (client) {
      this.emit('inventory-reset', { botId: bot.id })
      try { client.quit('stopped from panel') } catch { try { client.end() } catch {} }
    }
    this.logBot(bot, 'stopped by user')
    this.changed()
  }

  remove(bot) {
    this.stop(bot)
    this.runtimes.delete(bot.id)
  }

  resumeAccount(accountId) {
    let index = 0
    for (const bot of this.state.bots) {
      if (bot.accountId !== accountId || bot.desiredState !== 'running') continue
      const rt = this.runtime(bot)
      if (rt.status === 'needsLogin' || rt.status === 'fatal') {
        rt.attempt = 0
        rt.status = 'scheduled'
        rt.retryAt = Date.now() + this.staggerDelay(index++)
        this.logBot(bot, 'sign-in completed, queued')
      }
    }
    this.changed()
  }

  async connect(bot) {
    const rt = this.runtime(bot)
    if (this.shuttingDown || bot.desiredState !== 'running') return
    if (rt.status === 'connecting' || rt.status === 'online') return

    const account = this.account(bot)
    const server = this.server(bot)
    if (!account || !server) return this.failed(bot, rt, new Error('account or server missing'), { cls: 'fatal' })
    if (account.needsLogin) return this.needsLogin(bot, rt, account, 'Microsoft sign-in required')
    if (this.probes && this.probes.hasConflict(account.id, server)) {
      return this.failed(bot, rt, new Error('version check is running for this account and server'), { cls: 'fatal' })
    }

    const duplicate = this.state.bots.find((other) => other.id !== bot.id &&
      other.desiredState === 'running' && other.accountId === bot.accountId)
    if (duplicate) {
      const otherServer = this.server(duplicate)
      if (otherServer && sameAddress(otherServer, server)) {
        return this.failed(bot, rt, new Error(`duplicate account on ${server.host}:${server.port}`), { cls: 'fatal' })
      }
    }

    rt.status = 'connecting'
    rt.lastError = null
    rt.retryAt = 0
    rt.spawnedThisAttempt = false
    rt.kickReason = ''
    this.saveNow()
    this.changed()

    const pinned = bot.settings.version == null ? null : bot.settings.version
    let version
    if (pinned !== null) {
      if (!versions.isAcceptedVersion(server, pinned)) {
        return this.failed(bot, rt, new Error(`selected version ${pinned} is no longer accepted; choose Auto or re-run the server version check`), { cls: 'fatal' })
      }
      version = versions.probeJoinVersion(pinned)
    } else {
      try {
        const resolved = await versions.ensureServerVersion(server)
        version = resolved.version
        if (!version) throw new Error('no resolved server version')
      } catch (err) {
        if (/version|protocol|older than|no supported release/i.test(err.message)) server.lastPing = 0
        return this.failed(bot, rt, err, classifyFailure({ message: err.message }))
      }
    }

    if (this.shuttingDown || bot.desiredState !== 'running' || rt.status !== 'connecting') return
    this.logBot(bot, `connecting to ${server.host}:${server.port} with version ${version}${pinned ? ` (pin ${pinned})` : ' (auto)'}`)
    try {
      await auth.runExclusive(account.id, () => {
        if (this.shuttingDown || bot.desiredState !== 'running' || rt.status !== 'connecting') return
        return this.connectAs(bot, rt, server, account, version)
      })
    } catch (err) {
      if (err.code === 'NEEDS_LOGIN' || rt.needsLogin) return this.needsLogin(bot, rt, account, 'Microsoft sign-in required')
      if (!pinned && /version|protocol/i.test(err.message)) server.lastPing = 0
      const info = classifyFailure({ message: err.message, kickReason: rt.kickReason, spawned: rt.spawnedThisAttempt })
      return this.failed(bot, rt, err, info)
    }
  }

  connectAs(bot, rt, server, account, version) {
    return new Promise((resolve, reject) => {
      let settled = false
      let client = null
      let generation = 0
      let connectTimer = null
      let joinTimer = null

      const connectionEnded = () => {
        if (!client) return
        if (rt.windowBinding && rt.windowBinding.generation === generation) rt.windowBinding = null
        if (rt.connectionGeneration === generation && this.scripts) this.scripts.onConnectionEnd(bot, rt, generation)
      }

      const finish = (err) => {
        if (settled) return
        settled = true
        clearTimeout(connectTimer)
        if (err) {
          clearTimeout(joinTimer)
          if (rt.bot === client) rt.bot = null
          connectionEnded()
          try { client.end() } catch {}
          reject(err)
        } else {
          resolve()
        }
      }

      const options = {
        host: server.host,
        port: server.port,
        username: account.id,
        auth: 'microsoft',
        ...auth.authOptions(account.id),
        // Always a concrete string; never false/undefined.
        version,
        physicsEnabled: false,
        viewDistance: 2,
        hideErrors: true,
        logErrors: false,
        onMsaCode: () => {
          if (client && rt.bot !== client) return finish(null)
          // Automatic connect: never show a code, never let it poll visibly.
          rt.needsLogin = true
          account.needsLogin = true
          account.lastError = 'Microsoft sign-in required'
          this.saveNow()
          this.logBot(bot, 'device code needed during automatic connect; marked needsLogin')
          this.changed()
          finish(new NeedsLoginError())
        }
      }

      try {
        client = mineflayer.createBot(options)
      } catch (err) {
        return finish(err)
      }
      generation = ++rt.connectionGeneration
      rt.windowBinding = null
      rt.bot = client
      if (this.scripts) this.scripts.onNewConnection(bot, rt, generation)

      const invalidateWindow = () => {
        if (rt.windowBinding && rt.windowBinding.generation === generation) rt.windowBinding = null
      }
      client.on('windowOpen', (window) => {
        if (rt.bot !== client || rt.connectionGeneration !== generation) return
        if (!window || typeof window !== 'object' || !Number.isInteger(window.id)) {
          invalidateWindow()
          return
        }
        rt.windowBinding = { token: ++rt.windowToken, generation, window, id: window.id }
      })
      client.on('windowClose', invalidateWindow)
      client.on('respawn', invalidateWindow)
      client.on('login', invalidateWindow)
      inventorySnapshots.set(client, watchPlayerInventory(client, () => {
        if (rt.bot === client) this.emit('inventory-reset', { botId: bot.id })
      }))

      // Every bot gets an error handler: one shared event loop means an
      // unhandled 'error' event would take every bot down.
      client.on('error', (err) => {
        if (rt.bot !== client) return
        rt.lastError = String(err && err.message ? err.message : err).slice(0, 300)
        this.logBot(bot, `error: ${rt.lastError}`)
        if (!rt.spawnedThisAttempt) finish(err)
      })

      client.on('kicked', (reason) => {
        if (rt.bot !== client) return
        rt.kickReason = reasonText(reason).slice(0, 300)
        this.logBot(bot, `kicked: ${rt.kickReason}`)
      })

      client.on('chat', (username, message) => {
        if (bot.settings.detailedLogs && username !== client.username) {
          this.logBot(bot, `<${username}> ${message}`)
        }
      })

      client.once('spawn', () => {
        if (settled || rt.bot !== client) {
          try { client.end() } catch {}
          return finish(null)
        }
        rt.spawnedThisAttempt = true
        rt.status = 'online'
        rt.onlineAt = Date.now()
        rt.lastError = null
        rt.lastLook = Date.now()
        clearTimeout(rt.resetTimer)
        rt.resetTimer = setTimeout(() => {
          if (rt.status === 'online') rt.attempt = 0
        }, ONLINE_RESET_MS)
        client.physicsEnabled = !!bot.settings.antiIdle
        this.logBot(bot, `spawned as ${client.username || account.label}`)
        this.notify(bot, 'online', client.username || account.label)
        this.changed()

        const delay = this.joinDelay(bot)
        joinTimer = setTimeout(() => this.runJoin(bot, rt, client), delay)
        rt.joinTimer = joinTimer
        finish(null)
      })

      client.on('end', (reason) => {
        clearTimeout(connectTimer)
        clearTimeout(joinTimer)
        if (rt.connectionGeneration !== generation) return
        if (rt.bot === client) {
          rt.bot = null
          connectionEnded()
          this.emit('inventory-reset', { botId: bot.id })
        }
        if (settled) {
          if (rt.status === 'online' && !this.shuttingDown && bot.desiredState === 'running' && !rt.needsLogin) {
            const detail = rt.kickReason || reasonText(reason) || 'connection ended'
            this.logBot(bot, `disconnected: ${detail.slice(0, 300)}`)
            this.notify(bot, 'offline', detail.slice(0, 300))
            this.failed(bot, rt, new Error(detail), classifyFailure({ kickReason: detail, spawned: true }))
          } else if (rt.status === 'online') {
            rt.status = 'offline'
            this.changed()
          }
          return
        }
        finish(new Error(rt.kickReason || reasonText(reason) || 'connection ended before spawn'))
      })

      connectTimer = setTimeout(() => {
        if (rt.bot !== client) return finish(null)
        this.logBot(bot, 'connect timed out after 75s')
        finish(new Error('connect timed out after 75s'))
      }, CONNECT_TIMEOUT_MS)
    })
  }

  joinDelay(bot) {
    const configured = bot.settings.joinDelayMs
    if (Number.isInteger(configured) && configured >= 0 && configured <= 60000) return configured
    return DEFAULT_JOIN_DELAY_MS
  }

  runJoin(bot, rt, client) {
    if (rt.status !== 'online' || rt.bot !== client) return
    const generation = rt.connectionGeneration
    const commands = [bot.joinCommand, ...bot.settings.extraCommands]
      .map((command) => String(command || '').trim())
      .filter(Boolean)
    for (const command of commands) {
      try {
        client.chat(command)
        if (bot.settings.detailedLogs) this.logBot(bot, `sent on-join command: ${command}`)
      } catch (err) {
        this.logBot(bot, `on-join command failed: ${err.message}`)
      }
    }
    if (rt.bot === client && rt.connectionGeneration === generation && rt.status === 'online') {
      rt.startupGeneration = generation
    }
  }

  needsLogin(bot, rt, account, message) {
    rt.status = 'needsLogin'
    rt.lastError = message
    rt.retryAt = 0
    rt.bot = null
    if (account) {
      account.needsLogin = true
      account.lastError = message
    }
    this.saveNow()
    this.logBot(bot, `stopped: ${message}`)
    this.notify(bot, 'needsLogin', message)
    this.changed()
  }

  failed(bot, rt, err, info) {
    const message = String(err && err.message ? err.message : err).slice(0, 300)
    rt.lastError = message
    rt.bot = null
    if (this.shuttingDown || bot.desiredState !== 'running') {
      rt.status = 'offline'
      rt.retryAt = 0
      this.changed()
      return
    }
    if (info.cls === 'fatal') {
      rt.status = 'fatal'
      bot.desiredState = 'stopped'
      this.saveNow()
      this.logBot(bot, `fatal: ${message}`)
      this.notify(bot, 'fatal', message)
      this.changed()
      return
    }
    if (info.cls === 'auth') {
      return this.needsLogin(bot, rt, this.account(bot), message)
    }
    const delay = nextDelay(info.cls, rt.attempt++)
    rt.status = 'scheduled'
    rt.retryAt = Date.now() + delay
    this.logBot(bot, `retry in ${Math.round(delay / 1000)}s (${info.cls}): ${message}`)
    this.changed()
  }

  command(botIds, text) {
    const command = String(text == null ? '' : text).trim()
    if (!command || command.length > 256 || /[\r\n]/.test(command)) {
      throw new Error('invalid command')
    }
    const targets = botIds ? this.state.bots.filter((bot) => botIds.includes(bot.id)) : this.state.bots
    for (const bot of targets) {
      const rt = this.runtime(bot)
      if (rt.scriptRun || rt.scriptReservation) {
        const err = new Error(`bot ${bot.name} is busy with a script run; wait for it or cancel it first`)
        err.status = 409
        err.code = 'SCRIPT_BUSY'
        throw err
      }
    }
    const sent = []
    for (const bot of targets) {
      const rt = this.runtime(bot)
      if (rt.status !== 'online' || !rt.bot) continue
      try {
        rt.bot.chat(command)
        sent.push(bot.id)
        if (bot.settings.detailedLogs) this.logBot(bot, `sent command: ${command}`)
      } catch (err) {
        this.logBot(bot, `command failed: ${err.message}`)
      }
    }
    return sent
  }

  applySettings(bot) {
    const rt = this.runtime(bot)
    if (rt.status === 'online' && rt.bot) rt.bot.physicsEnabled = !!bot.settings.antiIdle
  }

  tick() {
    const now = Date.now()
    for (const bot of this.state.bots) {
      const rt = this.runtime(bot)
      if (bot.desiredState !== 'running') continue
      if (rt.status === 'scheduled' && now >= rt.retryAt) this.connect(bot)
      if (rt.status === 'online' && rt.bot && bot.settings.antiIdle && !rt.scriptRun && !rt.scriptReservation && now - rt.lastLook >= ANTI_IDLE_LOOK_MS) {
        rt.lastLook = now
        try { rt.bot.look(Math.random() * Math.PI * 2, 0, false) } catch {}
      }
    }
  }

  shutdown() {
    this.shuttingDown = true
    for (const bot of this.state.bots) {
      const rt = this.runtime(bot)
      clearTimeout(rt.joinTimer)
      clearTimeout(rt.resetTimer)
      rt.retryAt = 0
      const client = rt.bot
      rt.bot = null
      rt.windowBinding = null
      if (this.scripts) this.scripts.onBotStopped(bot, rt)
      rt.status = 'offline'
      if (client) {
        try { client.quit('panel shutting down') } catch { try { client.end() } catch {} }
      }
    }
  }
}

module.exports = {
  BotManager,
  NeedsLoginError,
  classifyFailure,
  nextDelay,
  DEFAULT_JOIN_DELAY_MS,
  TRANSIENT_DELAYS,
  JOIN_DELAYS
}
