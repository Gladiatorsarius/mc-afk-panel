'use strict'

const http = require('http')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const net = require('net')
const auth = require('./auth')
const versions = require('./versions')
const { BotManager } = require('./bots')
const { ScriptManager } = require('./scripts')
const { Schedules } = require('./schedules')
const { qaAccountGuard } = require('./qa-account')
const { readServerMenu, clickServerMenu, closeServerMenu } = require('./server-menu')
const { createLiveView } = require('./live-view')
const { createControls, MANUAL_IDLE_MS } = require('./live-view-control')
const liveView = createLiveView()
const liveControls = createControls()
const webhooks = require('./webhooks')
const { STATE_VERSION, defaultBotSettings, isNewerState, migrateBotSettings } = require('./bot-settings')

const ROOT = path.join(__dirname, '..')
const DATA_DIR = process.env.PANEL_DATA_DIR || path.join(ROOT, 'data')
const STATE_FILE = path.join(DATA_DIR, 'state.json')
const SOCKET_PATH = process.env.PANEL_SOCKET || path.join(DATA_DIR, 'agent.sock')
const NOTIFY_SOCKET = process.env.NOTIFY_SOCKET

const startedAt = Date.now()
const MAX_FAVORITES = 20

// ---- logging ---------------------------------------------------------------

function redact(value) {
  return String(value)
    .replace(/(accessToken|authorization|token|user_code)("?\s*[:=]\s*"?)[A-Za-z0-9._~+/=-]{8,}/gi, '$1$2[redacted]')
}

function log(message) {
  console.log(`${new Date().toISOString()} ${redact(message)}`)
}

// ---- systemd notify --------------------------------------------------------

// Node's dgram module cannot write to a unix datagram socket, so use the
// systemd client for READY=1 / WATCHDOG=1. It exits immediately.
function notify(text) {
  if (!NOTIFY_SOCKET) return
  require('child_process').execFile('systemd-notify', [text], { timeout: 2000 }, () => {})
}

// ---- state -----------------------------------------------------------------

function emptyState() {
  return {
    version: STATE_VERSION,
    settings: { staggerMs: 2000 },
    accounts: [],
    servers: [],
    bots: []
  }
}

function validState(candidate) {
  return !!candidate && typeof candidate === 'object' &&
    Array.isArray(candidate.accounts) && Array.isArray(candidate.servers) && Array.isArray(candidate.bots) &&
    !!candidate.settings && typeof candidate.settings === 'object'
}

function readStateFile(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!validState(parsed)) throw new Error('state shape is invalid')
  return parsed
}

let recoveredBackup = false

function loadState() {
  try {
    return readStateFile(STATE_FILE)
  } catch (err) {
    if (err.code !== 'ENOENT') log(`state.json unreadable (${err.message}); trying state.json.bak`)
    try {
      const backup = readStateFile(STATE_FILE + '.bak')
      recoveredBackup = true
      log('recovered state from state.json.bak; scheduled command jobs will be paused')
      return backup
    } catch (bakErr) {
      if (bakErr.code !== 'ENOENT') log(`state.json.bak unreadable (${bakErr.message}); starting with empty state`)
      return emptyState()
    }
  }
}

const state = loadState()
migrateBotSettings(state)
if (!isNewerState(state)) {
  for (const server of state.servers) {
    const favorites = Array.isArray(server.favoriteCommands) ? server.favoriteCommands : []
    server.favoriteCommands = [...new Set(favorites.slice(0, MAX_FAVORITES).map(favoriteText).filter(Boolean))]
  }
}
let saveTimer = null
let readOnlyLogged = false

function persist() {
  if (isNewerState(state)) {
    if (!readOnlyLogged) log(`state version ${state.version} is newer than supported version ${STATE_VERSION}; state writes are disabled`)
    readOnlyLogged = true
    return { committed: false, blocked: true }
  }

  const json = JSON.stringify(state, null, 2)
  const tmp = STATE_FILE + '.tmp'
  fs.writeFileSync(tmp, json, { mode: 0o600 })
  if (fs.existsSync(STATE_FILE)) {
    let readable = true
    try {
      JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    } catch {
      readable = false
    }
    if (readable) {
      fs.copyFileSync(STATE_FILE, STATE_FILE + '.bak')
      fs.chmodSync(STATE_FILE + '.bak', 0o600)
    } else {
      try { fs.renameSync(STATE_FILE, STATE_FILE + '.corrupt') } catch {}
      log('moved unreadable state.json aside; kept the existing backup')
    }
  }

  // The rename is the save commit point. Later housekeeping must never roll it back.
  fs.renameSync(tmp, STATE_FILE)
  const housekeepingErrors = []
  try { fs.chmodSync(STATE_FILE, 0o600) } catch (err) { housekeepingErrors.push(err) }
  try {
    if (!fs.existsSync(STATE_FILE + '.bak')) {
      fs.copyFileSync(STATE_FILE, STATE_FILE + '.bak')
      fs.chmodSync(STATE_FILE + '.bak', 0o600)
    }
  } catch (err) { housekeepingErrors.push(err) }
  for (const err of housekeepingErrors) log(`state saved; housekeeping failed: ${err.message}`)
  return { committed: true, blocked: false, housekeepingErrors }
}

function saveNow() {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  try {
    return persist()
  } catch (err) {
    log(`state save failed before commit: ${err.message}`)
    return { committed: false, blocked: false, error: err }
  }
}

function save() {
  if (saveTimer || isNewerState(state)) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    saveNow()
  }, 300)
}

// ---- helpers ---------------------------------------------------------------

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store'
  })
  res.end(payload)
}

function readJson(req, limit = 16384) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) return resolve({})
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new Error('invalid JSON'))
      }
    })
    req.on('error', reject)
  })
}

function newId() {
  return crypto.randomBytes(8).toString('hex')
}

function requestSessionId(req) {
  return String(req.headers['x-panel-session-id'] || '')
}

// ---- server-sent events ----------------------------------------------------

const sseClients = new Set()
const changedBotLogs = { chat: new Set(), debug: new Set() }

function botLogsChanged(botId, view) {
  const changed = changedBotLogs[view]
  if (!changed || !sseClients.size) return
  changed.add(botId)
  // Fall back to refreshing the active view if there is bulk churn.
  if (changed.size > 200) changedBotLogs[view] = null
}

function sseBroadcast(type, data, sessionId) {
  const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`
  for (const client of sseClients) {
    if (sessionId !== undefined && client.sessionId !== sessionId) continue
    client.queue.push(frame)
    if (client.queue.length > 200) client.queue.shift()
  }
}

// Queue frames and flush once per second: SSE stays <= 1 Hz for state churn.
setInterval(() => {
  let logNotice = ''
  for (const view of ['chat', 'debug']) {
    const changed = changedBotLogs[view]
    if (changed?.size === 0) continue
    const data = { view, botIds: changed === null ? null : [...changed] }
    logNotice += `event: bot-logs-changed\ndata: ${JSON.stringify(data)}\n\n`
    changedBotLogs[view] = new Set()
  }
  for (const client of sseClients) {
    if (!client.queue.length && !logNotice) continue
    const payload = client.queue.join('') + logNotice
    client.queue.length = 0
    try {
      client.res.write(payload)
    } catch {
      sseClients.delete(client)
    }
  }
}, 1000)

function openSse(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  })
  res.write('event: hello\ndata: {"ok":true}\n\n')
  const client = { res, queue: [], sessionId: requestSessionId(req) }
  sseClients.add(client)
  req.on('close', () => sseClients.delete(client))
}

function stateChanged() {
  save()
  sseBroadcast('state', { at: Date.now() })
}

const beforeConnect = qaAccountGuard(process.env.PANEL_QA_PRODUCTION_SOCKET)

const botManager = new BotManager({
  state,
  saveNow,
  save,
  changed: stateChanged,
  log,
  logChanged: botLogsChanged,
  inventoryReset: (data) => sseBroadcast('inventory-reset', data),
  redact,
  beforeConnect
})

const scripts = new ScriptManager({
  dir: path.join(DATA_DIR, 'scripts'),
  botManager,
  emit: sseBroadcast,
  log,
  canAutoTrigger: () => !isNewerState(state) && !recoveredBackup
})

const schedules = new Schedules({
  state,
  pauseCommands: recoveredBackup,
  saveNow() {
    const pendingSave = saveTimer !== null
    const saved = saveNow()
    // A failed schedule write rolls its own state back synchronously; keep prior queued work.
    if (pendingSave && !saved.committed) save()
    return saved
  },
  readOnly: () => isNewerState(state),
  changed: () => sseBroadcast('state', { at: Date.now() }),
  completed() {
    // Optional seam for web push. No schedule details or command content leave the agent.
    if (typeof pushAlerts !== 'undefined' && typeof pushAlerts?.publish === 'function') {
      Promise.resolve().then(() => pushAlerts.publish('jobCompleted')).catch(() => log('could not queue job completion notice'))
    }
  },
  log,
  prepare(bot, action, commands) {
    if (action === 'commands') {
      if (botManager.describe(bot).status !== 'online') return { message: 'Skipped: bot was offline' }
      return {
        message: 'Command delivery not confirmed; not retried',
        run() {
          let sent = 0
          for (const command of commands) {
            if (!botManager.command([bot.id], command).length) break
            sent++
          }
          return { message: `Submitted ${sent} of ${commands.length} commands`, completed: sent === commands.length }
        }
      }
    }
    const alreadySaved = { alreadySaved: true }
    return action === 'start' ? {
      message: 'Start requested', desiredState: 'running', run: () => botManager.start(bot, 0, alreadySaved)
    } : {
      message: 'Stop requested', desiredState: 'stopped', run: () => botManager.stop(bot, alreadySaved)
    }
  }
})

// ---- accounts --------------------------------------------------------------

function findAccount(id) {
  return state.accounts.find((a) => a.id === id) || null
}

function publicAuthCode(attempt) {
  if (!attempt || !attempt.authCode) return null
  if (attempt.authCode.expiresAt <= Date.now()) {
    attempt.authCode = null
    return null
  }
  return { attemptId: attempt.id, ...attempt.authCode }
}

function publicAccount(account, sessionId) {
  const attempt = loginAttempts.get(account.id)
  const ownsAttempt = !!attempt && attempt.sessionId === sessionId
  return {
    id: account.id,
    label: account.label,
    name: account.name || null,
    hasCache: auth.hasCache(account.id),
    needsLogin: !!account.needsLogin,
    authPending: !!attempt,
    authAttemptId: ownsAttempt ? attempt.id : null,
    authCode: ownsAttempt ? publicAuthCode(attempt) : null,
    lastError: account.lastError || null,
    createdAt: account.createdAt
  }
}

function publicState(sessionId) {
  return {
    accounts: state.accounts.map((account) => publicAccount(account, sessionId)),
    servers: state.servers.map((server) => ({ ...server })),
    // Every version a bot may be pinned to, oldest first.
    versions: versions.supportedVersions(),
    bots: state.bots.map((bot) => ({
      id: bot.id,
      name: bot.name,
      accountId: bot.accountId,
      serverId: bot.serverId,
      desiredState: bot.desiredState,
      joinCommand: bot.joinCommand || '',
      settings: bot.settings,
      createdAt: bot.createdAt,
      ...botManager.describe(bot)
    }))
  }
}

function cleanLabel(value) {
  return String(value == null ? '' : value).trim().slice(0, 80)
}

async function startLogin(account, sessionId) {
  const existing = loginAttempts.get(account.id)
  if (existing) return existing.sessionId === sessionId ? existing.id : null
  const attempt = { id: newId(), sessionId, authCode: null }
  loginAttempts.set(account.id, attempt)
  account.lastError = null
  auth
    .runExclusive(account.id, () =>
      auth.signIn(account.id, (code) => {
        if (loginAttempts.get(account.id) !== attempt) return
        const issuedAt = Date.now()
        const expiresIn = Number(code.expires_in)
        const ttlSeconds = Number.isFinite(expiresIn) && expiresIn >= 0 ? expiresIn : 900
        const authCode = {
          code: String(code.user_code || ''),
          uri: String(code.verification_uri || 'https://www.microsoft.com/link'),
          issuedAt,
          expiresAt: issuedAt + Math.round(ttlSeconds * 1000)
        }
        if (!authCode.code || authCode.expiresAt <= issuedAt) return
        attempt.authCode = authCode
        sseBroadcast('auth-code', { accountId: account.id, attemptId: attempt.id, ...authCode }, sessionId)
        stateChanged()
        log(`device code issued for account ${account.id}`)
      })
    )
    .then((profile) => {
      if (loginAttempts.get(account.id) !== attempt) return
      account.name = profile.name || account.name || null
      account.needsLogin = false
      account.lastError = null
      saveNow()
      log(`account ${account.id} signed in as ${account.name}`)
      botManager.resumeAccount(account.id)
    })
    .catch((err) => {
      if (loginAttempts.get(account.id) !== attempt) return
      account.needsLogin = true
      account.lastError = redact(err && err.message ? err.message : String(err)).slice(0, 300)
      saveNow()
      log(`sign-in failed for account ${account.id}: ${account.lastError}`)
    })
    .finally(() => {
      if (loginAttempts.get(account.id) === attempt) loginAttempts.delete(account.id)
      stateChanged()
    })
  return attempt.id
}

const loginAttempts = new Map()

function pruneExpiredAuthCodes() {
  let expired = false
  for (const attempt of loginAttempts.values()) {
    if (attempt.authCode && attempt.authCode.expiresAt <= Date.now()) {
      attempt.authCode = null
      expired = true
    }
  }
  if (expired) sseBroadcast('state', { at: Date.now() })
}

// ---- servers ---------------------------------------------------------------

function findServer(id) {
  return state.servers.find((s) => s.id === id) || null
}

function cleanHost(value) {
  const host = String(value == null ? '' : value).trim()
  if (!host || host.length > 255) throw new Error('invalid host')
  if (host.includes(':')) {
    if (net.isIP(host) !== 6) throw new Error('invalid host; enter host and port separately')
  } else if (!/^[A-Za-z0-9._-]+$/.test(host)) {
    throw new Error('invalid host')
  }
  return host
}

function cleanPort(value) {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid port')
  return port
}

function cleanCommand(value, required = false) {
  const command = String(value == null ? '' : value).trim()
  if ((required && !command) || command.length > 256 || /[\r\n]/.test(command)) {
    throw new Error('invalid command')
  }
  return command
}

function favoriteText(value) {
  if (typeof value !== 'string' || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) return ''
  const text = value.trim()
  return text.length <= 256 ? text : ''
}

// ---- HTTP API on the unix socket ------------------------------------------

function health() {
  return {
    ok: true,
    pid: process.pid,
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    accounts: state.accounts.length,
    servers: state.servers.length,
    bots: state.bots.length,
    botsRunning: state.bots.filter((b) => b.desiredState === 'running').length
  }
}

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost')
  const method = req.method
  const parts = url.pathname.split('/').filter(Boolean)

  if (method === 'GET' && url.pathname === '/health') {
    return sendJson(res, 200, health())
  }

  if (method === 'GET' && url.pathname === '/events') {
    return openSse(req, res)
  }

  if (method === 'GET' && url.pathname === '/state') {
    return sendJson(res, 200, publicState(requestSessionId(req)))
  }

  if (parts[0] === 'scripts') {
    try {
      if (method === 'GET' && parts.length === 1) {
        return sendJson(res, 200, { scripts: scripts.list() })
      }
      if (method === 'POST' && parts.length === 1) {
        const body = await readJson(req)
        const script = scripts.create(body.name)
        return sendJson(res, 201, { script })
      }
      const id = parts[1]
      if (method === 'GET' && parts.length === 2) {
        const script = scripts.get(id)
        const draft = scripts.getDraft(id)
        const published = scripts.getPublished(id)
        return sendJson(res, 200, { script, draft, published, revisions: scripts.listRevisions(id) })
      }
      if (method === 'PUT' && parts.length === 3 && parts[2] === 'draft') {
        const body = await readJson(req)
        return sendJson(res, 200, scripts.saveDraft(id, body))
      }
      if (method === 'POST' && parts.length === 3 && parts[2] === 'publish') {
        const body = await readJson(req)
        return sendJson(res, 200, scripts.publish(id, body))
      }
      if (method === 'POST' && parts.length === 3 && parts[2] === 'rollback') {
        const body = await readJson(req)
        return sendJson(res, 200, scripts.rollback(id, body))
      }
      if (method === 'GET' && parts.length === 3 && parts[2] === 'revisions') {
        return sendJson(res, 200, { revisions: scripts.listRevisions(id) })
      }
      if (method === 'GET' && parts.length === 4 && parts[2] === 'revisions') {
        const revision = Number(parts[3])
        return sendJson(res, 200, { revision: scripts.getRevision(id, revision) })
      }
      if (method === 'POST' && parts.length === 3 && parts[2] === 'run') {
        const body = await readJson(req)
        if (typeof body.botId !== 'string' || !body.botId) return sendJson(res, 400, { error: 'botId is required' })
        return sendJson(res, 202, await scripts.requestRun(id, body.botId))
      }
    } catch (err) {
      if (err.status) return sendJson(res, err.status, { error: err.message, ...(err.extra || {}) })
      throw err
    }
  }

  if (parts[0] === 'runs') {
    try {
      if (method === 'GET' && parts.length === 1) {
        return sendJson(res, 200, { runs: scripts.listRuns() })
      }
      if (method === 'GET' && parts.length === 2) {
        return sendJson(res, 200, { run: scripts.getRun(parts[1]) })
      }
      if (method === 'POST' && parts.length === 3 && parts[2] === 'cancel') {
        const run = scripts.cancelRun(parts[1])
        if (!run) return sendJson(res, 404, { error: 'run not found' })
        return sendJson(res, 200, { run: scripts.getRun(run.id) })
      }
    } catch (err) {
      if (err.status) return sendJson(res, err.status, { error: err.message, ...(err.extra || {}) })
      throw err
    }
  }

  if (parts[0] === 'accounts') {
    if (method === 'POST' && parts.length === 1) {
      const body = await readJson(req)
      const label = cleanLabel(body.label) || 'Microsoft account'
      const account = {
        id: newId(),
        label,
        name: null,
        needsLogin: true,
        lastError: null,
        createdAt: Date.now()
      }
      state.accounts.push(account)
      auth.hasCache(account.id)
      saveNow()
      log(`account ${account.id} created (${label})`)
      stateChanged()
      return sendJson(res, 201, { account: publicAccount(account) })
    }

    const account = parts.length >= 2 ? findAccount(parts[1]) : null
    if (parts.length === 2 && account && method === 'DELETE') {
      if (loginAttempts.has(account.id)) return sendJson(res, 409, { error: 'sign-in is in progress' })
      if (state.bots.some((bot) => bot.accountId === account.id)) {
        return sendJson(res, 409, { error: 'account has bots attached' })
      }
      auth.removeCache(account.id)
      state.accounts = state.accounts.filter((a) => a.id !== account.id)
      saveNow()
      log(`account ${account.id} removed`)
      stateChanged()
      return sendJson(res, 200, { ok: true })
    }

    if (parts.length === 3 && parts[2] === 'login' && method === 'POST') {
      if (!account) return sendJson(res, 404, { error: 'account not found' })
      const sessionId = requestSessionId(req)
      if (!sessionId) return sendJson(res, 400, { error: 'verified session required' })
      const attemptId = await startLogin(account, sessionId)
      if (!attemptId) return sendJson(res, 409, { error: 'another session is signing in this account' })
      stateChanged()
      return sendJson(res, 202, { ok: true, attemptId })
    }
  }

  if (parts[0] === 'servers') {
    if (method === 'POST' && parts.length === 1) {
      const body = await readJson(req)
      let host, port
      try {
        host = cleanHost(body.host)
        port = cleanPort(body.port)
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
      const server = {
        id: newId(),
        name: cleanLabel(body.name) || `${host}:${port}`,
        host,
        port,
        version: null,
        protocol: null,
        clamped: false,
        lastPing: null,
        lastError: null,
        favoriteCommands: [],
        createdAt: Date.now()
      }
      state.servers.push(server)
      try {
        const status = await versions.refreshServer(server)
        log(`server ${server.id} resolved ${host}:${port} -> ${server.version} (protocol ${server.protocol})`)
      } catch (err) {
        server.lastError = redact(err.message).slice(0, 300)
        log(`server ${server.id} ping failed: ${server.lastError}`)
      }
      saveNow()
      stateChanged()
      return sendJson(res, 201, { server })
    }

    const server = parts.length >= 2 ? findServer(parts[1]) : null

    if (parts.length === 2 && server && method === 'DELETE') {
      if (state.bots.some((bot) => bot.serverId === server.id)) {
        return sendJson(res, 409, { error: 'server has bots attached' })
      }
      state.servers = state.servers.filter((s) => s.id !== server.id)
      saveNow()
      log(`server ${server.id} removed`)
      stateChanged()
      return sendJson(res, 200, { ok: true })
    }

    if (parts.length === 2 && server && (method === 'PUT' || method === 'PATCH')) {
      const body = await readJson(req)
      let host, port
      try {
        host = cleanHost(body.host === undefined ? server.host : body.host)
        port = cleanPort(body.port === undefined ? server.port : body.port)
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
      const addressChanged = host !== server.host || port !== server.port
      server.name = cleanLabel(body.name === undefined ? server.name : body.name) || `${host}:${port}`
      server.host = host
      server.port = port
      if (addressChanged) {
        server.version = null
        server.protocol = null
        server.clamped = false
        server.lastPing = null
      }
      try {
        await versions.refreshServer(server)
        log(`server ${server.id} re-resolved -> ${server.version} (protocol ${server.protocol})`)
      } catch (err) {
        server.lastError = redact(err.message).slice(0, 300)
        log(`server ${server.id} ping failed: ${server.lastError}`)
      }
      saveNow()
      stateChanged()
      return sendJson(res, 200, { server })
    }

    if (parts.length === 3 && parts[2] === 'favorite-commands' && method === 'PATCH') {
      const body = await readJson(req)
      const server = findServer(parts[1]) // Recheck after awaiting the request body.
      if (!server) return sendJson(res, 404, { error: 'server not found' })
      if (isNewerState(state)) return sendJson(res, 409, { error: 'state uses a newer settings format; writes are disabled' })
      const command = favoriteText(body?.command)
      if (!command || typeof body?.favorite !== 'boolean') {
        return sendJson(res, 400, { error: 'provide a single-line command (1–256 characters) and a favorite flag' })
      }
      const previous = server.favoriteCommands
      const exists = previous.includes(command)
      if (exists === body.favorite) return sendJson(res, 200, { favoriteCommands: previous })
      if (body.favorite && previous.length >= MAX_FAVORITES) {
        return sendJson(res, 409, { error: 'remove a favorite before adding another (maximum 20 per server)' })
      }
      server.favoriteCommands = body.favorite ? [...previous, command] : previous.filter((item) => item !== command)
      if (!saveNow().committed) {
        server.favoriteCommands = previous
        save() // Requeue any unrelated pending state save canceled by saveNow().
        return sendJson(res, 500, { error: 'could not save favorite commands' })
      }
      sseBroadcast('state', { at: Date.now() })
      return sendJson(res, 200, { favoriteCommands: server.favoriteCommands })
    }

    if (parts.length === 3 && parts[2] === 'test' && server && method === 'POST') {
      try {
        const result = await versions.refreshServer(server)
        saveNow()
        log(`server ${server.id} verified ${server.host}:${server.port} -> ${server.version} (protocol ${server.protocol})`)
        stateChanged()
        return sendJson(res, 200, { server, result })
      } catch (err) {
        server.lastError = redact(err.message).slice(0, 300)
        saveNow()
        log(`server ${server.id} test failed: ${server.lastError}`)
        stateChanged()
        return sendJson(res, 502, { error: server.lastError })
      }
    }
  }

  if (parts[0] === 'bots') {
    if (method === 'POST' && parts.length === 1) {
      const body = await readJson(req)
      const name = cleanLabel(body.name)
      const account = findAccount(body.accountId)
      const server = findServer(body.serverId)
      let joinCommand
      try {
        joinCommand = cleanCommand(body.joinCommand)
        if (!name) throw new Error('bot name is required')
        if (!account || !server) throw new Error('account and server are required')
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
      const duplicate = state.bots.some((other) => {
        if (other.accountId !== account.id) return false
        const otherServer = findServer(other.serverId)
        return otherServer && otherServer.host.toLowerCase() === server.host.toLowerCase() && Number(otherServer.port) === server.port
      })
      if (duplicate) return sendJson(res, 409, { error: `duplicate account on ${server.host}:${server.port}` })
      const bot = {
        id: newId(),
        name,
        accountId: account.id,
        serverId: server.id,
        desiredState: 'stopped',
        joinCommand,
        settings: defaultBotSettings(),
        createdAt: Date.now()
      }
      state.bots.push(bot)
      saveNow()
      log(`bot ${bot.id} created (${name})`)
      stateChanged()
      return sendJson(res, 201, { bot: publicState().bots.find((item) => item.id === bot.id) })
    }

    if (method === 'POST' && parts.length === 2 && (parts[1] === 'start' || parts[1] === 'stop')) {
      const body = await readJson(req)
      let selected = state.bots
      if (body.botIds !== undefined) {
        if (!Array.isArray(body.botIds) || body.botIds.some((id) => typeof id !== 'string')) {
          return sendJson(res, 400, { error: 'invalid botIds' })
        }
        selected = state.bots.filter((bot) => body.botIds.includes(bot.id))
        if (selected.length !== new Set(body.botIds).size) return sendJson(res, 404, { error: 'bot not found' })
      }
      if (parts[1] === 'start') {
        selected.forEach((bot, index) => botManager.start(bot, index))
      } else selected.forEach((bot) => botManager.stop(bot))
      return sendJson(res, 200, { ok: true, count: selected.length })
    }

    if (method === 'POST' && parts.length === 2 && parts[1] === 'command') {
      const body = await readJson(req)
      let command
      try {
        command = cleanCommand(body.command, true)
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
      if (body.botId && !state.bots.some((bot) => bot.id === body.botId)) {
        return sendJson(res, 404, { error: 'bot not found' })
      }
      if (body.console === true && !body.botId) return sendJson(res, 400, { error: 'Console commands must target one bot.' })
      const sent = body.console === true
        ? await botManager.consoleCommand(state.bots.find((bot) => bot.id === body.botId), command)
        : botManager.command(body.botId ? [body.botId] : null, command)
      return sendJson(res, 200, { ok: true, sent })
    }

    const bot = parts.length >= 2 ? state.bots.find((item) => item.id === parts[1]) : null
    if (!bot) return sendJson(res, 404, { error: 'bot not found' })

    if (parts[2] === 'script-attachments') {
      try {
        if (method === 'GET' && parts.length === 3) {
          return sendJson(res, 200, { attachments: scripts.listAttachments(bot.id) })
        }
        if (method === 'PUT' && parts.length === 3) {
          const body = await readJson(req)
          scripts.orderAttachments(bot.id, body?.previous, body?.order)
          return sendJson(res, 200, { attachments: scripts.listAttachments(bot.id) })
        }
        const scriptId = parts[3]
        if (parts[4] === 'triggers' && ((parts.length === 5 && method === 'POST') ||
            (parts.length === 6 && ['PUT', 'DELETE'].includes(method)))) {
          if (!scripts.canAutoTrigger()) return sendJson(res, 409, { error: 'Automatic trigger changes are disabled for recovered or newer state.' })
          scripts.triggers.edit(bot.id, scriptId, method, parts[5], method === 'DELETE' ? null : await readJson(req))
        } else if (parts.length === 4 && method === 'PUT') {
          const body = await readJson(req)
          if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { error: 'invalid trigger settings' })
          scripts.saveAttachment(bot.id, scriptId, body)
        } else if (parts.length === 4 && method === 'DELETE') {
          scripts.removeAttachment(bot.id, scriptId)
        } else if (parts.length === 5 && method === 'POST' && parts[4] === 'run') {
          return sendJson(res, 202, await scripts.runAttachment(bot.id, scriptId))
        } else if (parts.length === 5 && method === 'POST' && parts[4] === 'start') {
          scripts.startRepeat(bot.id, scriptId)
        } else if (parts.length === 5 && method === 'POST' && parts[4] === 'stop') {
          scripts.findAttachment(bot.id, scriptId)
          scripts.stopRepeat(bot.id, scriptId)
        } else return sendJson(res, 404, { error: 'script attachment route not found' })
        return sendJson(res, 200, { attachments: scripts.listAttachments(bot.id) })
      } catch (err) {
        if (err.status) return sendJson(res, err.status, { error: err.message, ...(err.extra || {}) })
        throw err
      }
    }

    if (parts[2] === 'schedules') {
      if (parts.length === 3 && method === 'GET') return sendJson(res, 200, { schedules: schedules.list(bot) })
      if ((parts.length === 3 && method === 'POST') ||
        (parts.length === 4 && ['PUT', 'PATCH', 'DELETE'].includes(method))) {
        try {
          const body = method === 'DELETE' ? null : await readJson(req)
          if (!state.bots.includes(bot)) return sendJson(res, 404, { error: 'bot not found' })
          schedules.edit(bot, method, parts[3], body)
          return sendJson(res, method === 'POST' ? 201 : 200, { schedules: schedules.list(bot) })
        } catch (err) {
          return sendJson(res, err.status || 400, { error: err.message })
        }
      }
    }

    if (parts.length === 3 && parts[2] === 'menu' && method === 'GET') {
      return sendJson(res, 200, readServerMenu(botManager.runtime(bot)))
    }

    if (parts.length === 4 && parts[2] === 'menu' && parts[3] === 'click' && method === 'POST') {
      const body = await readJson(req)
      // The body arrives asynchronously, during which this bot could be removed.
      if (!state.bots.includes(bot)) return sendJson(res, 404, { error: 'bot not found' })
      const { status, error } = await clickServerMenu(botManager.runtime(bot), body)
      return sendJson(res, status, error ? { error } : { ok: true })
    }

    if (parts.length === 4 && parts[2] === 'menu' && parts[3] === 'close' && method === 'POST') {
      if (!state.bots.includes(bot)) return sendJson(res, 404, { error: 'bot not found' })
      const { status, error } = await closeServerMenu(botManager.runtime(bot))
      return sendJson(res, status, error ? { error } : { ok: true })
    }

    if (parts.length === 3 && parts[2] === 'live-view' && method === 'GET') {
      if (!requestSessionId(req) || req.headers['x-panel-live-view'] !== '1') {
        return sendJson(res, 403, { error: 'verified panel viewer required' })
      }
      if (!liveView.open(res, () => {
        if (!state.bots.includes(bot)) return null
        const runtime = botManager.runtime(bot)
        return runtime.status === 'online' ? runtime.bot : null
      })) return sendJson(res, 409, { error: 'Another tab is using Live View' })
      return
    }

    if (parts.length === 3 && parts[2] === 'control' && method === 'POST') {
      const body = await readJson(req)
      if (!state.bots.includes(bot)) return sendJson(res, 404, { error: 'bot not found' })
      const runtime = botManager.runtime(bot)
      if (runtime.status !== 'online' || !runtime.bot) return sendJson(res, 409, { error: 'The bot is offline.' })
      const action = body?.action
      if (action === 'take-control') {
        const until = botManager.claimManual(bot.id, MANUAL_IDLE_MS)
        stateChanged()
        return sendJson(res, 200, { ok: true, controlMode: 'manual', manualSecondsLeft: Math.ceil((until - Date.now()) / 1000) })
      }
      if (action === 'return-to-script') {
        botManager.releaseManual(bot.id)
        stateChanged()
        return sendJson(res, 200, { ok: true, controlMode: 'script' })
      }
      const result = liveControls.apply(bot.id, runtime.bot, action, body || {})
      if (result.ok && (action === 'walk' || action === 'jump' || action === 'look')) {
        // Any manual move also takes control, so the panel and the agent agree.
        botManager.claimManual(bot.id, MANUAL_IDLE_MS)
        stateChanged()
      }
      return sendJson(res, result.error ? 400 : 200, result)
    }

    if (parts.length === 3 && parts[2] === 'settings' && method === 'PUT') {
      const body = await readJson(req)
      if (isNewerState(state)) return sendJson(res, 409, { error: 'state uses a newer settings format; writes are disabled' })
      let joinCommand, joinDelayMs, extraCommands, webhookUrl, version
      try {
        joinCommand = cleanCommand(body.joinCommand)
        joinDelayMs = body.joinDelayMs
        version = body.version
        if (version !== null && !versions.isSupportedVersion(version)) {
          throw new Error('version must be Auto or one of the Minecraft versions this panel supports')
        }
        if (joinDelayMs !== null && (!Number.isInteger(joinDelayMs) || joinDelayMs < 0 || joinDelayMs > 60000)) {
          throw new Error('joinDelayMs must be null or an integer from 0 to 60000')
        }
        if (typeof body.antiIdle !== 'boolean') {
          throw new Error('antiIdle must be a boolean')
        }
        if (!Array.isArray(body.extraCommands) || body.extraCommands.length > 20) {
          throw new Error('extraCommands must be an array with at most 20 commands')
        }
        extraCommands = body.extraCommands.map((command) => cleanCommand(command)).filter(Boolean)
        webhookUrl = String(body.webhookUrl == null ? '' : body.webhookUrl).trim()
        if (webhookUrl.length > 2048) throw new Error('webhook URL is too long')
        if (webhookUrl) webhooks.validateUrl(webhookUrl)
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
      const previous = { joinCommand: bot.joinCommand, settings: bot.settings }
      bot.joinCommand = joinCommand
      bot.settings = {
        ...bot.settings,
        joinDelayMs,
        extraCommands,
        antiIdle: body.antiIdle,
        webhookUrl,
        version
      }
      const saved = saveNow()
      if (!saved.committed) {
        bot.joinCommand = previous.joinCommand
        bot.settings = previous.settings
        const status = saved.blocked ? 409 : 500
        const error = saved.blocked ? 'state uses a newer settings format; writes are disabled' : 'settings could not be saved; previous settings kept'
        return sendJson(res, status, { error })
      }
      const applied = botManager.applySettings(bot, previous.settings)
      log(`bot ${bot.id} settings updated${applied.rejoining ? '; rejoining with the new version' : ''}`)
      stateChanged()
      return sendJson(res, 200, { settings: bot.settings, joinCommand: bot.joinCommand, rejoining: applied.rejoining })
    }

    if (parts.length === 3 && parts[2] === 'test-webhook' && method === 'POST') {
      if (!bot.settings.webhookUrl) return sendJson(res, 400, { error: 'webhook URL is not configured' })
      try {
        await webhooks.send(bot.settings.webhookUrl, { event: 'test', botId: bot.id, botName: bot.name, at: Date.now() })
        log(`bot ${bot.id} webhook test delivered`)
        return sendJson(res, 200, { ok: true })
      } catch (err) {
        log(`bot ${bot.id} webhook test failed: ${redact(err.message)}`)
        return sendJson(res, 502, { error: err.message })
      }
    }

    if (parts.length === 2 && method === 'DELETE') {
      botManager.remove(bot)
      state.bots = state.bots.filter((item) => item.id !== bot.id)
      scripts.triggers.invalidate()
      saveNow()
      log(`bot ${bot.id} removed`)
      stateChanged()
      return sendJson(res, 200, { ok: true })
    }

    if (method === 'GET' && url.pathname === `/bots/${bot.id}/inventory`) {
      return sendJson(res, 200, botManager.inventory(bot))
    }

    if (parts.length === 3 && parts[2] === 'logs' && method === 'GET') {
      const view = url.searchParams.get('view') || 'debug'
      if (view !== 'chat' && view !== 'debug') return sendJson(res, 400, { error: 'invalid console view' })
      return sendJson(res, 200, { lines: botManager.botLogs(bot, view) })
    }

    if (parts.length === 3 && parts[2] === 'start' && method === 'POST') {
      botManager.start(bot)
      return sendJson(res, 202, { ok: true })
    }

    if (parts.length === 3 && parts[2] === 'stop' && method === 'POST') {
      botManager.stop(bot)
      return sendJson(res, 200, { ok: true })
    }
  }

  sendJson(res, 404, { error: 'not found' })
}

const server = http.createServer((req, res) => {
  route(req, res).catch((err) => {
    log(`request failed: ${err.stack || err.message}`)
    if (!res.headersSent) sendJson(res, err.status || 500, { error: err.status ? err.message : 'internal error' })
    else res.end()
  })
})

// ---- watchdog --------------------------------------------------------------

function tick() {
  if (NOTIFY_SOCKET) notify('WATCHDOG=1')
}

// ---- startup ---------------------------------------------------------------

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
fs.chmodSync(DATA_DIR, 0o700)
saveNow()

try {
  fs.unlinkSync(SOCKET_PATH)
} catch (err) {
  if (err.code !== 'ENOENT') log(`could not remove stale socket: ${err.message}`)
}

server.listen(SOCKET_PATH, () => {
  fs.chmodSync(SOCKET_PATH, 0o600)
  log(`agent listening on ${SOCKET_PATH}`)
  notify('READY=1')
  notify('STATUS=agent online')
})

const watchdogTimer = setInterval(tick, 15000)
const schedulerTimer = setInterval(() => {
  schedules.tick()
  botManager.tick()
  scripts.tickTriggers()
  pruneExpiredAuthCodes()
}, 1000)
botManager.restore()

let shuttingDown = false
function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  log(`received ${signal}; saving state and exiting`)
  notify('STOPPING=1')
  clearInterval(watchdogTimer)
  clearInterval(schedulerTimer)
  scripts.cancelAll()
  botManager.shutdown()
  saveNow()
  server.close()
  try {
    fs.unlinkSync(SOCKET_PATH)
  } catch {}
  process.exit(0)
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

process.on('uncaughtException', (err) => {
  fs.writeSync(1, `uncaughtException: ${err && err.stack ? err.stack : err}\n`)
  process.exit(1)
})
process.on('unhandledRejection', (err) => {
  fs.writeSync(1, `unhandledRejection: ${err && err.stack ? err.stack : err}\n`)
  process.exit(1)
})

log(`agent started (pid ${process.pid}, node ${process.version})`)
