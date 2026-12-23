'use strict'

const crypto = require('crypto')
const mineflayer = require('mineflayer')
const auth = require('./auth')
const versions = require('./versions')

const DEFAULT_TIMEOUT_MS = 30000
const DEFAULT_CLEANUP_TIMEOUT_MS = 5000

function componentText(component) {
  if (component == null) return ''
  if (typeof component === 'string') return component
  if (typeof component !== 'object') return String(component)
  if (component instanceof Error) return component.message
  if (Array.isArray(component)) return component.map(componentText).join('')
  if (component.type === 'compound') return componentText(component.value)
  if (component.type === 'list') return componentText(component.value && component.value.value)
  if (typeof component.type === 'string' && 'value' in component) {
    return component.type === 'string' ? String(component.value) : componentText(component.value)
  }
  let text = ''
  if (component.text != null) text += componentText(component.text)
  if (component.translate != null) text += componentText(component.translate)
  if (component.extra != null) text += componentText(component.extra)
  return text
}

function reasonText(reason) {
  if (reason == null) return ''
  if (typeof reason === 'string') {
    const trimmed = reason.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        const text = componentText(parsed)
        if (text) return text
      } catch {}
    }
    return reason
  }
  const text = componentText(reason)
  if (text) return text
  try { return JSON.stringify(reason) } catch { return String(reason) }
}

function sameAddress(a, b) {
  return a.host.toLowerCase() === b.host.toLowerCase() && Number(a.port) === Number(b.port)
}

const PROTOCOL_TRANSLATIONS = new Set([
  'multiplayer.disconnect.outdated_client',
  'multiplayer.disconnect.outdated_server',
  'multiplayer.disconnect.incompatible'
])

function isPlainProtocolMismatch(text) {
  return /^unsupported protocol version: \S+$/i.test(text) ||
    /^Protocol version \d+ is not supported$/i.test(text) ||
    /^Server version '[^']+' is not supported, no data for version$/.test(text) ||
    /^Server version '[^']+' is not supported\. (?:Latest|Oldest) supported version is '[^']+'\.$/.test(text) ||
    /^This server is version [^,\r\n]+, you are using version [^,\r\n]+, please specify the correct version in the options\.$/i.test(text) ||
    /^(?:Outdated client|Incompatible client)! Please use \S+[.!]?$/i.test(text) ||
    /^Outdated server! I'm still on \S+[.!]?$/i.test(text) ||
    /^(?:Client|Server) version \S+ is not supported[.!]?$/i.test(text)
}

// 1.20.3+ configuration disconnect reasons decode as anonymous NBT compounds.
function nbtTranslateKey(reason) {
  if (!reason || typeof reason !== 'object' || reason.type !== 'compound') return null
  const translate = reason.value && reason.value.translate
  if (!translate || translate.type !== 'string' || typeof translate.value !== 'string') return null
  return translate.value
}

function isProtocolMismatch(reason) {
  if (reason === 'differentVersionError') return true
  if (reason && typeof reason === 'object') {
    if (reason.type === 'compound' && PROTOCOL_TRANSLATIONS.has(nbtTranslateKey(reason))) return true
    if (reason.code === 'differentVersionError' || PROTOCOL_TRANSLATIONS.has(reason.translate)) return true
    if (reason instanceof Error) return isPlainProtocolMismatch(reason.message.trim())
    return isPlainProtocolMismatch(componentText(reason).trim())
  }
  if (typeof reason !== 'string') return false
  const text = reason.trim()
  if (text.startsWith('{') || text.startsWith('[')) {
    try { return isProtocolMismatch(JSON.parse(text)) } catch { return false }
  }
  return isPlainProtocolMismatch(text)
}

function probeError(message, status = 400) {
  const error = new Error(message)
  error.status = status
  return error
}

class VersionProbeManager {
  constructor({ state, saveNow, save, changed, log, redact, timeoutMs, cleanupTimeoutMs, beforeConnect }) {
    this.state = state
    this.saveNow = saveNow
    this.save = save
    this.changed = changed
    this.log = log || (() => {})
    this.redact = redact || ((value) => String(value))
    this.beforeConnect = beforeConnect
    this.timeoutMs = timeoutMs || DEFAULT_TIMEOUT_MS
    this.cleanupTimeoutMs = cleanupTimeoutMs || DEFAULT_CLEANUP_TIMEOUT_MS
    this.active = new Map()
    this.shuttingDown = false
    this.recoverInterrupted()
  }

  recoverInterrupted() {
    for (const server of this.state.servers) {
      const run = server.versionCheck && server.versionCheck.lastRun
      if (!run || run.status !== 'running') continue
      run.status = 'interrupted'
      run.error = 'agent restarted during version check'
      run.currentVersion = null
      run.finishedAt = Date.now()
      this.skipUnattempted(run)
    }
  }

  isServerActive(serverId) {
    return this.active.has(serverId)
  }

  isAccountActive(accountId) {
    for (const run of this.active.values()) {
      if (run.account.id === accountId) return true
    }
    return false
  }

  hasConflict(accountId, server) {
    if (!server) return false
    for (const run of this.active.values()) {
      if (run.account.id === accountId && sameAddress(run.server, server)) return true
    }
    return false
  }

  publicServer(server) {
    const check = server.versionCheck || { acceptedVersions: [], checkedAt: null, candidates: [], lastRun: null }
    const candidates = versions.probeCandidates()
    const stale = !!check.checkedAt && JSON.stringify(check.candidates || []) !== JSON.stringify(candidates)
    return {
      ...server,
      probeActive: this.isServerActive(server.id),
      versionCheck: {
        ...check,
        acceptedVersions: versions.acceptedVersions(server),
        stale
      }
    }
  }

  start(server, account) {
    if (this.shuttingDown) throw probeError('agent is shutting down', 503)
    if (!server || !account) throw probeError('server and account are required')
    if (this.isServerActive(server.id)) throw probeError('version check is already running for this server', 409)
    if (account.needsLogin) throw probeError('Microsoft sign-in required', 409)
    const conflict = this.state.bots.find((bot) => bot.desiredState === 'running' && bot.accountId === account.id &&
      sameAddress(this.state.servers.find((item) => item.id === bot.serverId) || { host: '', port: 0 }, server))
    if (conflict) throw probeError(`stop ${conflict.name} or choose another account before probing this server`, 409)
    const targets = versions.probeTargets()
    const candidates = targets.map((target) => target.version)
    if (!candidates.length) throw probeError('no stable Minecraft versions are supported by the installed dependencies', 500)

    const run = {
      id: crypto.randomBytes(8).toString('hex'),
      status: 'running',
      accountId: account.id,
      startedAt: Date.now(),
      finishedAt: null,
      currentVersion: null,
      candidates,
      joinVersions: Object.fromEntries(targets.map((target) => [target.version, target.joinVersion])),
      results: [],
      error: null
    }
    const previousRun = server.versionCheck.lastRun
    server.versionCheck.lastRun = run
    const saved = this.saveNow()
    if (!saved.committed) {
      server.versionCheck.lastRun = previousRun
      throw probeError('version check could not be saved', saved.blocked ? 409 : 500)
    }
    const active = { id: run.id, server, account, run, client: null }
    this.active.set(server.id, active)
    this.log(`server ${server.id} version check ${run.id} started for ${candidates.length} versions`)
    this.changed()
    this.run(active).catch((err) => this.finish(active, this.cleanError(err)))
    return { runId: run.id }
  }

  async run(active) {
    const { run, account } = active
    for (const version of run.candidates) {
      if (this.shuttingDown || this.active.get(active.server.id) !== active) return
      run.currentVersion = version
      this.changed()
      const joinVersion = run.joinVersions[version]
      const result = await auth.runExclusive(account.id, async () => {
        const current = () => !this.shuttingDown && this.active.get(active.server.id) === active
        if (!current()) return null
        if (this.beforeConnect) await this.beforeConnect(account.id)
        return current() ? this.attempt(active, joinVersion) : null
      })
      if (!result || this.active.get(active.server.id) !== active) return
      run.results.push({ version, joinVersion, ...result })
      run.currentVersion = null
      this.log(`server ${active.server.id} version ${version}${joinVersion !== version ? ` via ${joinVersion}` : ''}: ${result.outcome}${result.error ? ` (${result.error})` : ''}`)
      this.changed()
      if (result.outcome === 'inconclusive' && account.needsLogin) {
        this.finish(active, result.error)
        return
      }
    }
    this.finish(active, null)
  }

  async attempt(active, joinVersion) {
    const { server, account } = active
    let client = null
    let settled = false
    let ended = false
    let kickReason = ''
    let timer = null
    const result = await new Promise((resolve) => {
      const finish = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      }
      const failure = (reason) => {
        const displayReason = reason && reason.message ? reason : reasonText(reason)
        const error = this.cleanError(displayReason || 'connection ended before spawn')
        return { outcome: isProtocolMismatch(reason) ? 'rejected' : 'inconclusive', error }
      }
      const options = {
        host: server.host,
        port: server.port,
        username: account.id,
        auth: 'microsoft',
        ...auth.authOptions(account.id),
        version: joinVersion,
        physicsEnabled: false,
        viewDistance: 2,
        hideErrors: true,
        logErrors: false,
        onMsaCode: () => {
          account.needsLogin = true
          account.lastError = 'Microsoft sign-in required'
          this.saveNow()
          this.changed()
          finish({ outcome: 'inconclusive', error: account.lastError })
        }
      }
      try {
        client = mineflayer.createBot(options)
        active.client = client
      } catch (err) {
        finish(failure(err))
        return
      }
      client.on('error', (err) => finish(failure(err)))
      client.on('kicked', (reason) => {
        kickReason = reasonText(reason)
        finish(failure(reason))
      })
      client.once('spawn', () => finish({ outcome: 'accepted', error: null }))
      client.on('end', (reason) => {
        ended = true
        finish(failure(kickReason || reasonText(reason) || 'connection ended before spawn'))
      })
      timer = setTimeout(() => finish({ outcome: 'inconclusive', error: `version check timed out after ${Math.round(this.timeoutMs / 1000)}s` }), this.timeoutMs)
    })
    if (client && !ended) await this.closeClient(client)
    if (active.client === client) active.client = null
    return result
  }

  closeClient(client) {
    return new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        try { if (client._client && client._client.socket) client._client.socket.destroy() } catch {}
        finish()
      }, this.cleanupTimeoutMs)
      client.once('end', finish)
      try { client.end('version check complete') } catch {
        try { if (client._client && client._client.socket) client._client.socket.destroy() } catch {}
        finish()
      }
    })
  }

  cleanError(err) {
    return this.redact(String(err && err.message ? err.message : err)).slice(0, 300)
  }

  skipUnattempted(run) {
    const attempted = new Set(run.results.map((result) => result.version))
    for (const version of run.candidates || []) {
      if (!attempted.has(version)) run.results.push({ version, outcome: 'skipped', error: null })
    }
  }

  finish(active, error) {
    if (!active || this.active.get(active.server.id) !== active) return
    const { server, run } = active
    this.active.delete(server.id)
    this.skipUnattempted(run)
    const complete = !error && run.results.length === run.candidates.length &&
      run.results.every((result) => result.outcome === 'accepted' || result.outcome === 'rejected' || result.outcome === 'inconclusive') &&
      run.results.some((result) => result.outcome === 'accepted' || result.outcome === 'rejected')
    const previous = {
      acceptedVersions: server.versionCheck.acceptedVersions,
      checkedAt: server.versionCheck.checkedAt,
      candidates: server.versionCheck.candidates
    }
    if (complete) {
      server.versionCheck.acceptedVersions = run.results.filter((result) => result.outcome === 'accepted').map((result) => result.version)
      server.versionCheck.checkedAt = Date.now()
      server.versionCheck.candidates = [...run.candidates]
      run.status = 'complete'
      run.error = null
    } else {
      run.status = this.shuttingDown ? 'interrupted' : run.results.some((result) => result.outcome === 'accepted' || result.outcome === 'rejected') ? 'partial' : 'failed'
      run.error = error || (run.results.find((result) => result.outcome === 'inconclusive' && result.error) || {}).error || 'version check was inconclusive'
    }
    run.currentVersion = null
    run.finishedAt = Date.now()
    const saved = this.saveNow()
    if (!saved.committed) {
      server.versionCheck.acceptedVersions = previous.acceptedVersions
      server.versionCheck.checkedAt = previous.checkedAt
      server.versionCheck.candidates = previous.candidates
      run.status = 'failed'
      run.error = 'version check could not be saved; previous accepted versions kept'
    }
    this.log(`server ${server.id} version check ${run.id} ${run.status}${run.error ? `: ${run.error}` : ''}`)
    this.changed()
  }

  shutdown() {
    this.shuttingDown = true
    for (const active of [...this.active.values()]) {
      if (active.client) {
        try { active.client.end('panel shutting down') } catch {}
      }
      this.finish(active, 'agent shutting down')
    }
  }
}

module.exports = { VersionProbeManager, probeError }
