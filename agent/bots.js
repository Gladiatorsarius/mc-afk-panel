'use strict'

const mineflayer = require('mineflayer')
const { setTimeout: delay } = require('node:timers/promises')
const loadChatMessage = require('prismarine-chat')
const { installChatComponentNormalization, renderChatText } = require('./chat-components')
const { MATCH_CAP } = require('./script-triggers')
const auth = require('./auth')
const { watchServerMenu } = require('./server-menu')
const versions = require('./versions')
const webhooks = require('./webhooks')
const { watchPlayerInventory } = require('./inventory')

const players = require('./players')

const TRANSIENT_DELAYS = [30, 60, 120, 300]
const JOIN_DELAYS = [60, 120, 300]
const JITTER = 0.2
const CONNECT_TIMEOUT_MS = 75000
const ONLINE_RESET_MS = 120000
const DEFAULT_JOIN_DELAY_MS = 1500
const ANTI_IDLE_LOOK_MS = 30000
const LOG_ENTRY_LIMIT = 100
const LOG_TEXT_LIMIT = 4096
const CONSOLE_CLOSE_SETTLE_MS = 2000

function appendLog(lines, entry) {
  lines.push(entry)
  if (lines.length > LOG_ENTRY_LIMIT) lines.shift()
}

function boundedText(value) {
  return value.length <= LOG_TEXT_LIMIT ? value : `${value.slice(0, LOG_TEXT_LIMIT - 1)}…`
}

const CHAT_SERVICE_TRANSLATIONS = new Set(['chat.type.announcement', 'multiplayer.player.joined', 'multiplayer.player.left'])

function chatSender(sender) {
  if (typeof sender !== 'string') return null
  const uuid = sender.replaceAll('-', '').toLowerCase()
  return /^[0-9a-f]{32}$/.test(uuid) && !/^0+$/.test(uuid) ? uuid : null
}

function triggerChat(client, sender, identity, text) {
  if (identity && identity === (chatSender(client.player?.uuid) ?? chatSender(client._client?.uuid))) return null
  const roster = client.uuidToUsername
  const name = roster && (Object.hasOwn(roster, sender) ? roster[sender] : Object.hasOwn(roster, identity) ? roster[identity] : null)
  const from = typeof name === 'string' && /^[a-z0-9_]{1,16}$/i.test(name) ? name : null
  if (from && from.toLowerCase() === client.username?.toLowerCase()) return null
  return { type: 'chat', sender: from, text }
}

function chatKind(position, sender, component) {
  if (position === 'system' || CHAT_SERVICE_TRANSLATIONS.has(component?.translate)) return 'system'
  return position === 'chat' && sender ? 'player' : 'unknown'
}

// Latest inventory snapshot per live client, filled by watchPlayerInventory.
const inventorySnapshots = new WeakMap()

// Player watch: latest evaluation per bot, refreshed on a timer so a player
// coming near or a watched player joining reaches the webhook with the panel
// closed, and so the panel reads one consistent snapshot.
const playerStates = new Map()
const PLAYER_INTERVAL_MS = 5000

function playerSnapshot(client) {
  const entity = client?.entity
  const position = entity && entity.position ? entity.position : null
  const self = position && [position.x, position.y, position.z].every((value) => Number.isFinite(value))
    ? { x: position.x, y: position.y, z: position.z }
    : null
  const list = []
  for (const [key, player] of Object.entries(client?.players || {})) {
    if (!player) continue
    const name = typeof player.username === 'string' && player.username ? player.username : key
    const at = player.entity && player.entity.position ? player.entity.position : null
    list.push({
      name,
      ping: player.ping,
      x: at ? at.x : undefined,
      y: at ? at.y : undefined,
      z: at ? at.z : undefined
    })
  }
  return { status: entity ? 'ready' : 'loading', selfName: client?.username || null, self, players: list }
}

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
  constructor({ state, saveNow, save, changed, log, logChanged = () => {}, inventoryReset = () => {}, redact = String, beforeConnect }) {
    this.state = state
    this.saveNow = saveNow
    this.save = save
    this.changed = changed
    this.log = log
    this.logChanged = logChanged
    this.inventoryReset = inventoryReset
    this.redact = redact
    this.beforeConnect = beforeConnect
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
        chatLog: [],
        lastChatSource: null,
        debugLog: [],
        needsLogin: false,
        onlineAt: 0,
        lastLook: 0,
        spawnedThisAttempt: false,
        kickReason: '',
        kickDisplay: '',
        joinTimer: null,
        resetTimer: null,
        connectionGeneration: 0,
        startupGeneration: null,
        startupAt: 0,
        windowBinding: null,
        windowToken: 0,
        scriptRun: null,
        scriptReservation: null,
        rejoining: false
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

  players(bot) {
    const rt = this.runtime(bot)
    const radius = Number.isFinite(bot.settings.watchRadius) ? bot.settings.watchRadius : players.DEFAULTS.radius
    const watch = players.normalizeWatch(bot.settings.watchPlayers)
    if (rt.status === 'online' && rt.bot) {
      const state = playerStates.get(bot.id) || players.evaluate(playerSnapshot(rt.bot), { radius, watch })
      return { ...state, botStatus: rt.status }
    }
    return {
      status: rt.status === 'connecting' ? 'loading' : 'offline',
      radius,
      online: [],
      nearby: [],
      nearest: null,
      watched: watch.map((name) => ({ name, online: false, distance: null })),
      botStatus: rt.status
    }
  }

  addLog(bot, type, text, source = null) {
    const rt = this.runtime(bot)
    const view = type === 'activity' || type === 'command' ? 'debug' : 'chat'
    const lines = view === 'chat' ? rt.chatLog : rt.debugLog
    if (view === 'chat') {
      // Unknown senders and possibly truncated text cannot establish identity.
      const key = text.length < LOG_TEXT_LIMIT ? source : null
      const previous = lines.at(-1)
      const stack = key !== null && key === rt.lastChatSource && previous?.type === type && previous.text === text
      rt.lastChatSource = key
      if (stack) {
        previous.count = Math.min(Number.MAX_SAFE_INTEGER, (previous.count ?? 1) + 1)
        this.logChanged(bot.id, view)
        return
      }
    }
    appendLog(lines, { time: new Date().toISOString(), type, text: boundedText(text) })
    this.logChanged(bot.id, view)
  }

  botLogs(bot, view) {
    const rt = this.runtime(bot)
    return view === 'chat' ? rt.chatLog : rt.debugLog
  }

  logBot(bot, line) {
    const safe = boundedText(this.redact(line))
    this.addLog(bot, 'activity', safe)
    this.log(`[bot ${bot.name}] ${safe}`)
  }

  sendCommand(bot, client, command, source) {
    let sent = false
    try {
      client.chat(command)
      sent = true
    } catch {} // A thrown chat error can contain packet contents.
    this.addLog(bot, 'command', `${sent ? 'sent' : 'not sent'} (${source}): command`)
    return sent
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

  start(bot, index = 0, { alreadySaved = false } = {}) {
    const rt = this.runtime(bot)
    bot.desiredState = 'running'
    if (!alreadySaved) this.saveNow()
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

  stop(bot, { alreadySaved = false } = {}) {
    const rt = this.runtime(bot)
    bot.desiredState = 'stopped'
    if (!alreadySaved) this.saveNow()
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
      this.inventoryReset({ botId: bot.id })
      try { client.quit('stopped from panel') } catch { try { client.end() } catch {} }
    }
    this.logBot(bot, alreadySaved ? 'stopped by schedule' : 'stopped by user')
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

    const duplicate = this.state.bots.find((other) => other.id !== bot.id &&
      other.desiredState === 'running' && other.accountId === bot.accountId)
    if (duplicate) {
      const otherServer = this.server(duplicate)
      if (otherServer && sameAddress(otherServer, server)) {
        return this.failed(bot, rt, new Error(`duplicate account on ${server.host}:${server.port}`), { cls: 'fatal' })
      }
    }

    rt.status = 'connecting'
    rt.rejoining = false
    rt.lastError = null
    rt.retryAt = 0
    rt.spawnedThisAttempt = false
    rt.kickReason = ''
    rt.kickDisplay = ''
    this.saveNow()
    this.changed()

    const pinned = bot.settings.version == null ? null : bot.settings.version
    let version
    if (pinned !== null) {
      version = versions.joinVersionFor(pinned)
      if (!version) {
        return this.failed(bot, rt, new Error(`selected version ${pinned} is not supported by this panel; choose another version or Auto`), { cls: 'fatal' })
      }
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
      await auth.runExclusive(account.id, async () => {
        const current = () => !this.shuttingDown && bot.desiredState === 'running' && rt.status === 'connecting'
        if (!current()) return
        if (this.beforeConnect) {
          try { await this.beforeConnect(account.id) } catch (err) {
            if (current()) this.failed(bot, rt, err, { cls: 'fatal' })
            return
          }
        }
        if (current()) return this.connectAs(bot, rt, server, account, version)
      })
    } catch (err) {
      if (err.code === 'NEEDS_LOGIN' || rt.needsLogin) return this.needsLogin(bot, rt, account, 'Microsoft sign-in required')
      if (!pinned && /version|protocol/i.test(err.message)) server.lastPing = 0
      const info = classifyFailure({ message: err.message, kickReason: rt.kickReason, spawned: rt.spawnedThisAttempt })
      return this.failed(bot, rt, err, info, rt.kickDisplay)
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
        if (rt.playerTimer) {
          clearInterval(rt.playerTimer)
          rt.playerTimer = null
        }
        playerStates.delete(bot.id)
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

      let consumeChatPacket
      try {
        client = mineflayer.createBot(options)
        consumeChatPacket = installChatComponentNormalization(client._client, version)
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
        if (rt.bot === client) this.inventoryReset({ botId: bot.id })
      }))

      if (rt.playerTimer) clearInterval(rt.playerTimer)
      rt.playerTimer = setInterval(() => {
        if (rt.bot !== client || rt.status !== 'online') return
        const next = players.evaluate(playerSnapshot(client), {
          radius: bot.settings.watchRadius,
          watch: bot.settings.watchPlayers
        })
        const previous = playerStates.get(bot.id) || null
        playerStates.set(bot.id, next)
        for (const change of players.transitions(previous, next)) this.notify(bot, change.event, change.detail)
      }, PLAYER_INTERVAL_MS)
      rt.playerTimer.unref?.()
      watchServerMenu(client, version)

      // Every bot gets an error handler: one shared event loop means an
      // unhandled 'error' event would take every bot down.
      client.on('error', (err) => {
        if (rt.bot !== client) return
        const message = String(err && err.message ? err.message : err)
        // Authentication failures have no raw error details in bot activity.
        if (classifyFailure({ message }).cls === 'auth') rt.lastError = 'Microsoft sign-in required'
        else rt.lastError = this.redact(message).slice(0, 300)
        this.logBot(bot, `error: ${rt.lastError}`)
        if (!rt.spawnedThisAttempt) finish(err)
      })

      client.on('kicked', (reason) => {
        if (rt.bot !== client) return
        // Keep the raw translation key for reconnect policy. Rendering it can
        // remove words the classifier depends on, such as duplicate_login.
        rt.kickReason = reasonText(reason).slice(0, 300)
        let text = rt.kickReason
        try {
          const ChatMessage = loadChatMessage(client.registry || version)
          text = ChatMessage.fromNotch(reason).toString() || text
        } catch {}
        rt.kickDisplay = this.redact(text).slice(0, 300)
        this.logBot(bot, `${rt.spawnedThisAttempt ? 'kicked' : 'join rejected'}: ${rt.kickDisplay}`)
      })

      const chatServer = `${server.host.toLowerCase()}:${server.port}`
      client.on('message', (message, position, sender) => {
        const packetComplete = consumeChatPacket?.(position) ?? true
        if (rt.bot !== client || rt.connectionGeneration !== generation || position === 'game_info' || position === 'local') return
        // Use the displayed component; even an empty line is an incoming entry.
        const displayed = message?.unsigned ?? message
        const identity = chatSender(sender)
        let source = identity ? `${chatServer}|${position}|${identity}` : position === 'system' && sender == null ? `${chatServer}|system` : null
        let text = ''
        let complete = false
        try {
          const rendered = renderChatText(displayed, client.registry?.language)
          text = rendered.text
          complete = packetComplete && rendered.complete
          if (!complete) source = null
        } catch { source = null }
        if (complete && this.scripts?.wantsTriggerChat(bot.id) && text.length <= MATCH_CAP) {
          let event
          try { event = triggerChat(client, sender, identity, text) } catch {}
          if (event) this.scripts.receiveTrigger(bot, generation, event)
        }
        if (text) this.scripts?.noteChatLine?.(bot, generation, text)
        this.addLog(bot, chatKind(position, identity, displayed), text, source)
      })

      client.once('spawn', () => {
        if (settled || rt.bot !== client) {
          try { client.end() } catch {}
          return finish(null)
        }
        rt.spawnedThisAttempt = true
        rt.status = 'online'
        const expectedVersion = this.expectedJoinVersion(bot, server)
        if (expectedVersion && expectedVersion !== version) {
          // The version was changed while this attempt was connecting; rejoin
          // with the saved version instead of keeping the one we joined with.
          finish(null)
          this.rejoin(bot, 'version changed while connecting; rejoining to apply it')
          return
        }
        rt.onlineAt = Date.now()
        rt.lastError = null
        rt.lastLook = Date.now()
        clearTimeout(rt.resetTimer)
        rt.resetTimer = setTimeout(() => {
          if (rt.bot === client && rt.status === 'online') rt.attempt = 0
        }, ONLINE_RESET_MS)
        client.physicsEnabled = !!bot.settings.antiIdle
        this.logBot(bot, `spawned as ${client.username || account.label}`)
        this.notify(bot, 'online', client.username || account.label)
        this.changed()

        const delay = this.joinDelay(bot)
        joinTimer = setTimeout(() => this.runJoin(bot, rt, client), delay)
        rt.joinTimer = joinTimer
        this.scripts?.onBotOnline(bot, rt, generation)
        finish(null)
      })

      client.on('end', (reason) => {
        clearTimeout(connectTimer)
        clearTimeout(joinTimer)
        if (rt.connectionGeneration !== generation) return
        if (rt.bot === client) {
          rt.bot = null
          connectionEnded()
          this.inventoryReset({ botId: bot.id })
        }
        if (settled) {
          if (rt.status === 'online' && !this.shuttingDown && bot.desiredState === 'running' && !rt.needsLogin) {
            const raw = rt.kickReason || reasonText(reason) || 'connection ended'
            const detail = rt.kickDisplay || this.redact(raw).slice(0, 300)
            this.logBot(bot, `disconnected: ${detail}`)
            this.notify(bot, 'offline', detail)
            this.failed(bot, rt, new Error(detail), classifyFailure({ kickReason: raw, spawned: true }))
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
    for (const command of commands) this.sendCommand(bot, client, command, 'on join')
    if (rt.bot === client && rt.connectionGeneration === generation && rt.status === 'online') {
      rt.startupAt = Date.now()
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

  failed(bot, rt, err, info, display) {
    if (rt.rejoining) {
      // A version change interrupted this attempt; its rejoin is already queued.
      rt.rejoining = false
      rt.status = 'scheduled'
      rt.retryAt = 0
      this.changed()
      return
    }
    const message = info.cls === 'auth' ? 'Microsoft sign-in required' : (display || this.redact(err?.message || err).slice(0, 300))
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

  consoleCommand(bot, command) {
    const rt = this.runtime(bot)
    return this.scripts.withPriority(bot.id, 0, async (valid) => {
      const client = rt.bot
      const fail = (message) => { throw Object.assign(new Error(message), { status: 409 }) }
      if (rt.startupGeneration !== rt.connectionGeneration) fail('Bot is still running startup commands. Command not sent.')
      const deadline = performance.now() + CONSOLE_CLOSE_SETTLE_MS
      for (let attempt = 0; client.currentWindow && attempt < 5; attempt++) {
        if (!valid()) fail('Bot disconnected. Command not sent.')
        // Mineflayer clears currentWindow locally before its close action on
        // older protocols has finished. Keep the bot reserved even if this
        // request times out; only settlement or a new connection releases it.
        if (performance.now() >= deadline) fail('Inventory close could not finish. Command not sent.')
        const close = { client, generation: rt.connectionGeneration }
        rt.consoleClose = close
        const settled = (async () => {
          try { await client.closeWindow(client.currentWindow); return true }
          catch { return false }
          finally { if (rt.consoleClose === close) rt.consoleClose = null }
        })()
        await delay(55)
        if (!valid()) fail('Bot disconnected. Command not sent.')
        const timer = new AbortController()
        let closed
        try {
          closed = await Promise.race([settled, delay(Math.max(0, deadline - performance.now()), false, { signal: timer.signal })])
        } finally { timer.abort() }
        if (!closed) fail('Inventory close could not finish. Command not sent.')
      }
      if (!valid()) fail('Bot disconnected. Command not sent.')
      if (client.currentWindow) fail('Inventory did not close. Command not sent.')
      return this.sendCommand(bot, client, command, 'manual') ? [bot.id] : []
    }, true)
  }

  command(botIds, text) {
    const command = String(text == null ? '' : text).trim()
    if (!command || command.length > 256 || /[\r\n]/.test(command)) {
      throw new Error('invalid command')
    }
    const targets = botIds ? this.state.bots.filter((bot) => botIds.includes(bot.id)) : this.state.bots
    for (const bot of targets) {
      const rt = this.runtime(bot)
      if (rt.scriptRun || rt.scriptReservation || this.scripts?.handoffs.has(bot.id) || this.scripts?.consoleClosePending(rt)) {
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
      if (this.sendCommand(bot, rt.bot, command, 'manual')) sent.push(bot.id)
    }
    return sent
  }

  // The version a bot joins with right now, from its settings and the server's
  // resolved version.
  expectedJoinVersion(bot, server) {
    const pinned = bot.settings.version == null ? null : bot.settings.version
    return pinned === null ? (server && server.version ? server.version : null) : versions.joinVersionFor(pinned)
  }

  applySettings(bot, previous = null) {
    const rt = this.runtime(bot)
    if (rt.status === 'online' && rt.bot) rt.bot.physicsEnabled = !!bot.settings.antiIdle
    const before = previous && previous.version !== undefined ? previous.version : null
    const after = bot.settings.version == null ? null : bot.settings.version
    if (previous && before !== after && bot.desiredState === 'running') {
      return { rejoining: this.rejoin(bot, `version changed to ${after || 'Auto'}; rejoining to apply it`) }
    }
    return { rejoining: false }
  }

  // A version only takes effect on a new connection, so a running bot rejoins
  // at once instead of keeping the old version until it happens to drop.
  rejoin(bot, reason) {
    const rt = this.runtime(bot)
    if (this.shuttingDown || bot.desiredState !== 'running') return false
    clearTimeout(rt.joinTimer)
    clearTimeout(rt.resetTimer)
    const client = rt.bot
    rt.bot = null
    rt.windowBinding = null
    rt.status = 'scheduled'
    rt.retryAt = 0
    rt.attempt = 0
    rt.needsLogin = false
    rt.spawnedThisAttempt = false
    rt.kickReason = ''
    rt.kickDisplay = ''
    rt.rejoining = true
    if (this.scripts) this.scripts.onBotStopped(bot, rt)
    if (client) {
      try { client.quit(reason) } catch { try { client.end() } catch {} }
    }
    this.logBot(bot, reason)
    this.changed()
    return true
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
