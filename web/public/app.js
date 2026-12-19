'use strict'

const $ = (id) => document.getElementById(id)

let accounts = []
let servers = []
let bots = []
let activePanel = 'overview'
let selectedBotId = null
let activeBotTab = 'overview'
let botDetailOpen = false
let settingsDirty = false
let settingsEditRevision = 0
let refreshTimer = null
let refreshRevision = 0
let commandView = null
let savingFavorite = false
let sse = null
let authRequestRevision = 0
let activeAuth = null
let displayedAuth = null
let authExpiryTimer = null
const logLines = new Map()
const probeAccountSelections = new Map()

// ---- helpers ---------------------------------------------------------------

function el(tag, props, children) {
  const node = document.createElement(tag)
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (key === 'class') node.className = value
      else if (key === 'text') node.textContent = value
      else node.setAttribute(key, value)
    }
  }
  for (const child of children || []) {
    if (typeof child === 'string') node.append(document.createTextNode(child))
    else if (child) node.append(child)
  }
  return node
}

async function api(path, options) {
  const res = await fetch(path, {
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    ...options
  })
  let data = {}
  try { data = await res.json() } catch {}
  if (!res.ok) {
    const error = new Error(data.error || 'HTTP ' + res.status)
    error.status = res.status
    error.retryAfter = data.retryAfter
    throw error
  }
  return data
}

function formatDuration(seconds) {
  if (seconds < 60) return seconds + 's'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return minutes + 'm ' + (seconds % 60) + 's'
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return hours + 'h ' + (minutes % 60) + 'm'
  return Math.floor(hours / 24) + 'd ' + (hours % 24) + 'h'
}

function showError(node, message) {
  if (node) node.textContent = message || ''
}

function selectedBot() {
  return bots.find((bot) => bot.id === selectedBotId) || null
}

function updateBadge(node, status) {
  node.textContent = status || 'offline'
  node.className = 'badge'
  if (status === 'online') node.classList.add('ok')
  if (status === 'needsLogin' || status === 'fatal' || status === 'scheduled' || status === 'connecting') node.classList.add('warn')
}

// ---- navigation ------------------------------------------------------------

function showPanel(name) {
  activePanel = name
  for (const button of document.querySelectorAll('[data-panel]')) {
    const active = button.dataset.panel === name
    button.classList.toggle('active', active)
    if (active) button.setAttribute('aria-current', 'page')
    else button.removeAttribute('aria-current')
  }
  for (const panel of document.querySelectorAll('.panel')) panel.hidden = panel.id !== 'panel-' + name
  if (name === 'bots' && botDetailOpen && activeBotTab === 'console' && selectedBotId) loadLogs(selectedBotId)
}

for (const button of document.querySelectorAll('[data-panel]')) {
  button.addEventListener('click', () => {
    if (button.dataset.panel === 'bots') {
      botDetailOpen = false
      renderBotNavigation(bots)
    }
    showPanel(button.dataset.panel)
    renderBotDetail()
  })
}

function renderBotTabs() {
  for (const button of document.querySelectorAll('[data-bot-tab]')) {
    const active = button.dataset.botTab === activeBotTab
    button.classList.toggle('active', active)
    button.setAttribute('aria-selected', String(active))
  }
  for (const name of ['overview', 'console', 'settings']) $('bot-tab-' + name).hidden = activeBotTab !== name
}

function selectBotTab(name) {
  activeBotTab = name
  renderBotTabs()
  if (name === 'console' && selectedBotId) loadLogs(selectedBotId)
}

for (const button of document.querySelectorAll('[data-bot-tab]')) {
  button.addEventListener('click', () => selectBotTab(button.dataset.botTab))
}

function selectBot(id) {
  if (id !== selectedBotId && settingsDirty && !confirm('Discard unsaved settings for the current bot?')) return
  if (id !== selectedBotId) {
    settingsDirty = false
    settingsEditRevision += 1
    activeBotTab = 'overview'
    showError($('settings-error'), '')
    $('settings-saved').textContent = ''
  }
  selectedBotId = id
  botDetailOpen = true
  showPanel('bots')
  renderBotNavigation(bots)
  renderBotDetail()
  renderBotTabs()
}

$('back-to-bots').addEventListener('click', () => {
  botDetailOpen = false
  renderBotNavigation(bots)
  renderBotDetail()
})

// ---- login -----------------------------------------------------------------

async function checkSession() {
  try {
    const data = await api('/api/session')
    if (data.authenticated) {
      $('login-view').hidden = true
      $('app-view').hidden = false
      $('logout').hidden = false
      $('logout-everywhere').hidden = false
      startEvents()
      await refresh()
    } else {
      showLogin()
    }
  } catch {
    showLogin()
  }
}

function showLogin() {
  refreshRevision += 1
  commandView = null
  $('detail-command-text').value = ''
  $('detail-command-favorites').replaceChildren()
  $('login-view').hidden = false
  $('app-view').hidden = true
  $('logout').hidden = true
  $('logout-everywhere').hidden = true
  resetAuth()
  if (sse) { sse.close(); sse = null }
}

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  showError($('login-error'), '')
  try {
    await api('/api/login', { method: 'POST', body: JSON.stringify({ password: $('password').value }) })
    $('password').value = ''
    await checkSession()
  } catch (err) {
    const wait = err.retryAfter ? ` Try again in ${err.retryAfter}s.` : ''
    showError($('login-error'), (err.status === 401 ? 'Wrong password.' : err.message) + wait)
  }
})

$('logout').addEventListener('click', async () => {
  try { await api('/api/logout', { method: 'POST', body: '{}' }) } catch {}
  showLogin()
})

$('logout-everywhere').addEventListener('click', async () => {
  try { await api('/api/logout-everywhere', { method: 'POST', body: '{}' }) } catch {}
  showLogin()
})

// ---- live events -----------------------------------------------------------

function clearAuthCode() {
  clearTimeout(authExpiryTimer)
  authExpiryTimer = null
  displayedAuth = null
  $('auth-code').value = ''
  $('copy-auth-code').disabled = true
  $('copy-auth-code').textContent = 'Copy code'
}

function resetAuth() {
  authRequestRevision += 1
  activeAuth = null
  clearAuthCode()
  $('auth-code-card').hidden = true
}

function showAuthPending(account) {
  clearAuthCode()
  $('auth-code-label').textContent = `Requesting a Microsoft device code for ${account ? account.label : 'the account'}…`
  $('auth-code-hint').textContent = 'This can take a few seconds. Keep this panel open.'
  $('auth-code-card').hidden = false
}

function expireAuthCode(accountId, attemptId) {
  if (!authAttemptMatches(activeAuth, accountId, attemptId)) return
  clearAuthCode()
  activeAuth.expired = true
  const account = accounts.find((item) => item.id === accountId)
  $('auth-code-label').textContent = `The sign-in code for ${account ? account.label : 'the account'} expired.`
  $('auth-code-hint').textContent = 'Sign in again to request a new code.'
  $('auth-code-card').hidden = false
}

function showAuthCode(account, data) {
  if (!data || !data.code || !authAttemptMatches(activeAuth, data.accountId, data.attemptId)) return
  if (authCodeExpired(data)) return expireAuthCode(data.accountId, data.attemptId)
  clearAuthCode()
  activeAuth.expired = false
  displayedAuth = {
    accountId: data.accountId,
    attemptId: data.attemptId,
    code: data.code,
    expiresAt: data.expiresAt
  }
  $('auth-code-label').textContent = `Enter this code for ${account ? account.label : 'the account'} at `
  $('auth-code-link').href = data.uri || 'https://www.microsoft.com/link'
  $('auth-code').value = data.code
  $('copy-auth-code').disabled = false
  $('auth-code-hint').textContent = 'Waiting for approval. This card closes when the account is ready.'
  $('auth-code-card').hidden = false
  authExpiryTimer = setTimeout(() => expireAuthCode(data.accountId, data.attemptId), Math.max(0, data.expiresAt - Date.now()))
}

function startEvents() {
  if (sse) return
  sse = new EventSource('/api/events')
  sse.addEventListener('state', () => {
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(refresh, 500)
  })
  sse.addEventListener('auth-code', (event) => {
    let data = {}
    try { data = JSON.parse(event.data) } catch {}
    showAuthCode(accounts.find((a) => a.id === data.accountId), data)
  })
  sse.addEventListener('log', (event) => {
    if (!botDetailOpen || activePanel !== 'bots' || activeBotTab !== 'console') return
    let data = {}
    try { data = JSON.parse(event.data) } catch {}
    if (data.botId !== selectedBotId) return
    const lines = logLines.get(data.botId) || []
    lines.push(data.line)
    if (lines.length > 100) lines.shift()
    logLines.set(data.botId, lines)
    $('bot-console-output').textContent = lines.join('\n')
    $('bot-console-output').scrollTop = $('bot-console-output').scrollHeight
  })
  sse.addEventListener('error', () => {
    if (sse && sse.readyState === EventSource.CLOSED) {
      sse = null
      setTimeout(startEvents, 3000)
    }
  })
}

$('copy-auth-code').addEventListener('click', async () => {
  const field = $('auth-code')
  const button = $('copy-auth-code')
  const shown = displayedAuth
  if (!shown || !authAttemptMatches(activeAuth, shown.accountId, shown.attemptId)) return
  if (authCodeExpired(shown)) return expireAuthCode(shown.accountId, shown.attemptId)
  let copied = false
  try {
    await navigator.clipboard.writeText(shown.code)
    copied = true
  } catch {
    if (displayedAuth !== shown || authCodeExpired(shown)) return
    field.focus()
    field.select()
    try { copied = document.execCommand('copy') } catch {}
  }
  if (displayedAuth !== shown || authCodeExpired(shown)) return
  button.textContent = copied ? 'Copied!' : 'Press Ctrl+C'
})

// ---- bot settings ----------------------------------------------------------

function toggleSettingFields() {
  $('join-delay-field').hidden = !$('join-delay-enabled').checked
  $('join-delay-ms').disabled = !$('join-delay-enabled').checked
  $('extra-commands-field').hidden = !$('extra-commands-enabled').checked
  $('extra-commands').disabled = !$('extra-commands-enabled').checked
  $('webhook-field').hidden = !$('webhook-enabled').checked
  $('webhook-url').disabled = !$('webhook-enabled').checked
  $('test-webhook').disabled = !$('webhook-enabled').checked
}

function renderSettings(bot) {
  const settings = bot.settings
  const server = servers.find((item) => item.id === bot.serverId)
  const choices = versionChoices(server)
  const versionSelect = $('bot-version')
  versionSelect.replaceChildren(el('option', { value: '', text: 'Auto' }))
  for (const version of choices) versionSelect.append(el('option', { value: version, text: version }))
  const pin = settings.version == null ? null : settings.version
  versionSelect.value = versionPinAvailable(pin, server) ? (pin || '') : ''
  $('bot-version-help').textContent = versionPinAvailable(pin, server) ?
    (choices.length ? 'Only versions accepted by the latest completed server check are listed.' : 'Run the server version check to enable explicit version choices.') :
    `Saved version ${pin} is no longer accepted. Choose Auto or an accepted version and save before starting this bot.`
  $('settings-bot-name').textContent = bot.name
  $('bot-join-command').value = bot.joinCommand || ''
  $('join-delay-enabled').checked = settings.joinDelayMs !== null
  $('join-delay-ms').value = settings.joinDelayMs === null ? 1500 : settings.joinDelayMs
  $('extra-commands-enabled').checked = settings.extraCommands.length > 0
  $('extra-commands').value = settings.extraCommands.join('\n')
  $('anti-idle').checked = settings.antiIdle
  $('detailed-logs').checked = settings.detailedLogs
  $('webhook-enabled').checked = !!settings.webhookUrl
  $('webhook-url').value = settings.webhookUrl
  toggleSettingFields()
}

for (const id of ['join-delay-enabled', 'extra-commands-enabled', 'webhook-enabled']) {
  $(id).addEventListener('change', toggleSettingFields)
}
$('settings-form').addEventListener('input', () => {
  settingsDirty = true
  settingsEditRevision += 1
  $('settings-saved').textContent = ''
})

$('settings-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  const bot = selectedBot()
  if (!bot) return
  const save = { botId: bot.id, editRevision: settingsEditRevision }
  showError($('settings-error'), '')
  $('settings-saved').textContent = ''
  try {
    await api('/api/bots/' + encodeURIComponent(bot.id) + '/settings', {
      method: 'PUT',
      body: JSON.stringify({
        joinCommand: $('bot-join-command').value,
        version: $('bot-version').value || null,
        joinDelayMs: $('join-delay-enabled').checked ? Number($('join-delay-ms').value) : null,
        extraCommands: $('extra-commands-enabled').checked ? $('extra-commands').value.split(/\r?\n/) : [],
        antiIdle: $('anti-idle').checked,
        detailedLogs: $('detailed-logs').checked,
        webhookUrl: $('webhook-enabled').checked ? $('webhook-url').value.trim() : ''
      })
    })
    if (!saveReplyMatches(save, selectedBotId, settingsEditRevision)) return
    settingsDirty = false
    $('settings-saved').textContent = `Settings saved for ${bot.name}.`
    await refresh()
  } catch (err) {
    if (!saveReplyMatches(save, selectedBotId, settingsEditRevision)) return
    showError($('settings-error'), err.message)
  }
})

$('test-webhook').addEventListener('click', async () => {
  const bot = selectedBot()
  if (!bot) return
  showError($('settings-error'), '')
  $('settings-saved').textContent = ''
  if (settingsDirty) {
    showError($('settings-error'), 'Save settings before testing the webhook.')
    return
  }
  try {
    await api('/api/bots/' + encodeURIComponent(bot.id) + '/test-webhook', { method: 'POST', body: '{}' })
    $('settings-saved').textContent = `Webhook delivered for ${bot.name}.`
  } catch (err) {
    showError($('settings-error'), err.message)
  }
})

// ---- servers ---------------------------------------------------------------

function formatAge(timestamp) {
  if (!timestamp) return 'never'
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000))
  if (seconds < 60) return seconds + 's ago'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return minutes + 'm ago'
  return Math.floor(minutes / 60) + 'h ago'
}

function renderServers(list) {
  const container = $('servers-list')
  container.replaceChildren()
  if (!list.length) {
    container.append(el('p', { class: 'muted', text: 'No servers yet.' }))
    return
  }
  const eligibleAccounts = accounts.filter((account) => !account.needsLogin)
  for (const server of list) {
    const check = server.versionCheck || { acceptedVersions: [], candidates: [], lastRun: null }
    const detail = el('div', { class: 'muted small' })
    detail.textContent = server.host + ':' + server.port + ' · ' +
      (server.version ? `${server.version} (protocol ${server.protocol}${server.clamped ? ', clamped' : ''})` : 'version unresolved') +
      ' · ping ' + formatAge(server.lastPing)
    const info = el('div', { class: 'grow' }, [el('strong', { text: server.name }), detail])
    if (check.checkedAt) {
      const accepted = check.acceptedVersions.length ? check.acceptedVersions.join(', ') : 'none'
      info.append(el('div', { class: 'muted small', text: `Accepted: ${accepted} · checked ${formatAge(check.checkedAt)}` }))
    } else {
      info.append(el('div', { class: 'muted small', text: 'Versions not checked' }))
    }
    if (check.stale) info.append(el('div', { class: 'muted small', text: 'Mineflayer support changed; re-run the version check.' }))
    const run = check.lastRun
    if (run) {
      const total = run.candidates ? run.candidates.length : 0
      const progress = run.status === 'running' ? ` · ${run.results.length}/${total}${run.currentVersion ? ' · ' + run.currentVersion : ''}` : ''
      info.append(el('div', { class: 'muted small', text: `Version check: ${run.status}${progress}` }))
      if (run.status !== 'running' && run.results.length) {
        const counts = {}
        for (const result of run.results) counts[result.outcome] = (counts[result.outcome] || 0) + 1
        info.append(el('div', { class: 'muted small', text: Object.entries(counts).map(([name, count]) => `${name}: ${count}`).join(' · ') }))
      }
      if (run.error) info.append(el('div', { class: 'error small', text: run.error }))
      const inconclusive = run.results.filter((result) => result.outcome === 'inconclusive')
      if (inconclusive.length) {
        const details = el('details', { class: 'muted small' })
        details.append(el('summary', { text: `Inconclusive versions (${inconclusive.length})` }))
        for (const result of inconclusive) {
          details.append(el('div', { text: `${result.version}: ${result.error || 'no message'}` }))
        }
        info.append(details)
      }
    }
    if (server.lastError) info.append(el('div', { class: 'error small', text: server.lastError }))

    const accountSelect = el('select', { 'aria-label': `Version-check account for ${server.name}` })
    accountSelect.append(el('option', { value: '', text: eligibleAccounts.length ? 'Choose probe account' : 'No signed-in accounts' }))
    for (const account of eligibleAccounts) {
      accountSelect.append(el('option', { value: account.id, text: account.label + (account.name ? ` (${account.name})` : '') }))
    }
    let selectedAccount = probeAccountSelections.get(server.id)
    if (!selectedAccount && eligibleAccounts.length === 1) selectedAccount = eligibleAccounts[0].id
    if (eligibleAccounts.some((account) => account.id === selectedAccount)) {
      accountSelect.value = selectedAccount
      probeAccountSelections.set(server.id, selectedAccount)
    }
    accountSelect.addEventListener('change', () => probeAccountSelections.set(server.id, accountSelect.value))
    accountSelect.disabled = !!server.probeActive || !eligibleAccounts.length
    const probe = el('button', { type: 'button', class: 'ghost', text: server.probeActive ? 'Checking…' : (check.checkedAt ? 'Re-run versions' : 'Check versions') })
    probe.disabled = !!server.probeActive || !eligibleAccounts.length
    probe.addEventListener('click', () => checkVersions(server, accountSelect.value))
    const test = el('button', { type: 'button', class: 'ghost', text: 'Test' })
    test.addEventListener('click', () => testServer(server))
    const remove = el('button', { type: 'button', class: 'danger', text: 'Remove' })
    remove.addEventListener('click', () => removeServer(server))
    container.append(el('div', { class: 'row item' }, [info, accountSelect, probe, test, remove]))
  }
}

async function checkVersions(server, accountId) {
  showError($('server-error'), '')
  if (!accountId) {
    showError($('server-error'), 'Choose a signed-in account for the real-join version check.')
    return
  }
  try {
    await api('/api/servers/' + encodeURIComponent(server.id) + '/probe-versions', {
      method: 'POST',
      body: JSON.stringify({ accountId })
    })
    await refresh()
  } catch (err) {
    showError($('server-error'), server.name + ': ' + err.message)
    await refresh()
  }
}

async function testServer(server) {
  showError($('server-error'), '')
  try {
    await api('/api/servers/' + encodeURIComponent(server.id) + '/test', { method: 'POST', body: '{}' })
    await refresh()
  } catch (err) {
    showError($('server-error'), server.name + ': ' + err.message)
    await refresh()
  }
}

async function removeServer(server) {
  if (!confirm(`Remove server “${server.name}”?`)) return
  showError($('server-error'), '')
  try {
    await api('/api/servers/' + encodeURIComponent(server.id), { method: 'DELETE' })
    await refresh()
  } catch (err) {
    showError($('server-error'), err.message)
  }
}

$('server-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  showError($('server-error'), '')
  const body = {
    name: $('server-name').value,
    host: $('server-host').value,
    port: Number($('server-port').value)
  }
  try {
    await api('/api/servers', { method: 'POST', body: JSON.stringify(body) })
    $('server-name').value = ''
    $('server-host').value = ''
    await refresh()
  } catch (err) {
    showError($('server-error'), err.message)
  }
})

// ---- accounts and shared refresh ------------------------------------------

async function refresh() {
  const revision = ++refreshRevision
  try {
    const [health, state] = await Promise.all([api('/api/health'), api('/api/state')])
    if (revision !== refreshRevision) return
    accounts = state.accounts
    servers = state.servers
    bots = state.bots
    if (selectedBotId && !bots.some((bot) => bot.id === selectedBotId)) {
      selectedBotId = null
      botDetailOpen = false
      settingsDirty = false
      settingsEditRevision += 1
    }
    renderHealth(health)
    renderAccounts(accounts)
    renderServers(servers)
    renderBots(bots)
    renderBotDetail()
  } catch (err) {
    if (revision !== refreshRevision) return
    if (err.status === 401) return showLogin()
    setAgent(false, 'agent offline')
  }
}

function renderHealth(data) {
  setAgent(true, 'agent online')
  $('f-agent').textContent = 'online'
  $('f-pid').textContent = data.pid
  $('f-uptime').textContent = formatDuration(data.uptimeSeconds)
  $('f-accounts').textContent = data.accounts
  $('f-servers').textContent = data.servers
  $('f-bots').textContent = data.bots + ' (' + data.botsRunning + ' running)'
}

function setAgent(online, detail) {
  $('agent-dot').className = 'dot ' + (online ? 'online' : 'offline')
  $('agent-text').textContent = detail
  $('f-agent').textContent = online ? 'online' : 'offline'
}

function renderAccounts(list) {
  const container = $('accounts-list')
  container.replaceChildren()
  if (!list.length) {
    container.append(el('p', { class: 'muted', text: 'No accounts yet.' }))
  }
  for (const account of list) {
    const status = el('span', { class: 'badge' })
    if (account.needsLogin) {
      status.textContent = 'needs sign-in'
      status.classList.add('warn')
    } else if (account.name) {
      status.textContent = 'ready'
      status.classList.add('ok')
    } else {
      status.textContent = 'unknown'
    }
    const info = el('div', { class: 'grow' }, [
      el('strong', { text: account.label }),
      el('div', { class: 'muted small', text: account.name ? 'Microsoft: ' + account.name : 'Microsoft account not signed in' })
    ])
    if (account.lastError) info.append(el('div', { class: 'error small', text: account.lastError }))
    const signIn = el('button', { type: 'button', text: account.name ? 'Re-sign in' : 'Sign in' })
    signIn.addEventListener('click', () => loginAccount(account.id))
    const remove = el('button', { type: 'button', class: 'danger', text: 'Remove' })
    remove.addEventListener('click', () => removeAccount(account))
    container.append(el('div', { class: 'row item' }, [info, status, signIn, remove]))
  }
  const active = activeAuth
  if (!active) {
    $('auth-code-card').hidden = true
    return
  }
  const account = list.find((item) => item.id === active.accountId)
  if (!account || (active.attemptId && account.authAttemptId !== active.attemptId)) {
    activeAuth = null
    clearAuthCode()
    $('auth-code-card').hidden = true
    return
  }
  if (active.expired) {
    $('auth-code-card').hidden = false
    return
  }
  const code = account.authCode
  if (code && authAttemptMatches(active, code.accountId || account.id, code.attemptId)) {
    showAuthCode(account, { ...code, accountId: account.id })
    return
  }
  if (displayedAuth && authAttemptMatches(active, displayedAuth.accountId, displayedAuth.attemptId)) {
    expireAuthCode(displayedAuth.accountId, displayedAuth.attemptId)
    return
  }
  if (active.attemptId) showAuthPending(account)
}

async function loginAccount(id) {
  showError($('account-error'), '')
  showPanel('accounts')
  const request = ++authRequestRevision
  activeAuth = { accountId: id, attemptId: null, expired: false }
  showAuthPending(accounts.find((account) => account.id === id))
  $('auth-code-card').scrollIntoView({ behavior: 'smooth', block: 'center' })
  try {
    const data = await api('/api/accounts/' + encodeURIComponent(id) + '/login', { method: 'POST', body: '{}' })
    if (request !== authRequestRevision || !activeAuth || activeAuth.accountId !== id) return
    activeAuth.attemptId = data.attemptId || null
    await refresh()
  } catch (err) {
    if (request !== authRequestRevision) return
    resetAuth()
    showError($('account-error'), err.message)
  }
}

async function removeAccount(account) {
  if (!confirm(`Remove account “${account.label}”? Its cached token is deleted.`)) return
  showError($('account-error'), '')
  try {
    await api('/api/accounts/' + encodeURIComponent(account.id), { method: 'DELETE' })
    await refresh()
  } catch (err) {
    showError($('account-error'), err.message)
  }
}

$('account-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  showError($('account-error'), '')
  try {
    await api('/api/accounts', { method: 'POST', body: JSON.stringify({ label: $('account-label').value }) })
    $('account-label').value = ''
    await refresh()
  } catch (err) {
    showError($('account-error'), err.message)
  }
})

// ---- bots ------------------------------------------------------------------

function fillBotSelect(select, items, placeholder, label) {
  const selected = select.value
  select.replaceChildren(el('option', { value: '', text: placeholder }))
  for (const item of items) select.append(el('option', { value: item.id, text: label(item) }))
  if (items.some((item) => item.id === selected)) select.value = selected
}

function renderBotNavigation(list) {
  $('nav-bot-count').textContent = list.length
  $('nav-account-count').textContent = accounts.length
  $('nav-server-count').textContent = servers.length
  const online = list.filter((bot) => bot.status === 'online').length
  $('sidebar-summary').textContent = list.length ? `${online} of ${list.length} bots online` : 'No bots yet'
  const container = $('bot-nav-list')
  const focusedBotId = container.contains(document.activeElement) ? document.activeElement.dataset.botId : null
  container.replaceChildren()
  if (!list.length) {
    container.append(el('p', { class: 'bot-nav-empty', text: 'No bots yet.' }))
    return
  }
  for (const bot of list) {
    const button = el('button', {
      type: 'button',
      class: 'bot-nav-item' + (botDetailOpen && bot.id === selectedBotId ? ' selected' : ''),
      'data-bot-id': bot.id,
      'aria-label': 'Open ' + bot.name
    }, [
      el('span', { class: 'status-dot ' + (bot.status || 'offline'), 'aria-hidden': 'true' }),
      el('span', { text: bot.name })
    ])
    button.addEventListener('click', () => selectBot(bot.id))
    container.append(button)
  }
  if (focusedBotId) {
    const button = [...container.querySelectorAll('[data-bot-id]')].find((item) => item.dataset.botId === focusedBotId)
    if (button) button.focus({ preventScroll: true })
  }
}

function renderBots(list) {
  renderBotNavigation(list)
  const commandTarget = $('command-target')
  const selectedTarget = commandTarget.value
  commandTarget.replaceChildren(el('option', { value: '', text: 'All online bots' }))
  for (const bot of list) commandTarget.append(el('option', { value: bot.id, text: bot.name }))
  if (list.some((bot) => bot.id === selectedTarget)) commandTarget.value = selectedTarget

  fillBotSelect($('bot-account'), accounts, accounts.length ? 'Choose account' : 'Add an account first',
    (account) => account.label + (account.name ? ' (' + account.name + ')' : ''))
  fillBotSelect($('bot-server'), servers, servers.length ? 'Choose server' : 'Add a server first',
    (server) => server.name + ' — ' + server.host + ':' + server.port)

  const container = $('bots-list')
  container.replaceChildren()
  if (!list.length) {
    container.append(el('p', { class: 'muted', text: 'No bots yet.' }))
    return
  }
  for (const bot of list) {
    const account = accounts.find((item) => item.id === bot.accountId)
    const server = servers.find((item) => item.id === bot.serverId)
    const status = el('span', { class: 'badge' })
    updateBadge(status, bot.status)
    let detail = (account ? account.label : 'missing account') + ' → ' +
      (server ? server.name + ' (' + server.host + ':' + server.port + ')' : 'missing server')
    if (bot.status === 'online') detail += ' · online ' + formatDuration(bot.onlineSeconds || 0)
    if (bot.retryAt) detail += ' · retry in ' + Math.max(0, Math.ceil((bot.retryAt - Date.now()) / 1000)) + 's'
    const info = el('button', { type: 'button', class: 'bot-open', 'aria-label': 'Open ' + bot.name }, [
      el('strong', { text: bot.name }),
      el('div', { class: 'muted small', text: detail })
    ])
    info.addEventListener('click', () => selectBot(bot.id))
    const row = el('div', { class: 'row item' }, [info, status])
    if (bot.lastError) info.append(el('div', { class: 'error small', text: bot.lastError }))
    if (bot.status === 'needsLogin' && account) {
      const signIn = el('button', { type: 'button', class: 'ghost', text: 'Sign in' })
      signIn.addEventListener('click', () => loginAccount(account.id))
      row.append(signIn)
    }
    const toggle = el('button', { type: 'button', text: bot.desiredState === 'running' ? 'Stop' : 'Start' })
    toggle.addEventListener('click', () => botAction(bot, bot.desiredState === 'running' ? 'stop' : 'start'))
    row.append(toggle)
    container.append(row)
  }
}

function renderBotDetail() {
  $('bots-fleet-view').hidden = botDetailOpen
  $('bot-detail-view').hidden = !botDetailOpen
  const bot = selectedBot()
  if (!botDetailOpen || !bot) {
    if (!bot) commandView = null
    return
  }

  const account = accounts.find((item) => item.id === bot.accountId)
  const server = servers.find((item) => item.id === bot.serverId)
  const accountName = account ? account.label : 'missing account'
  const serverName = server ? `${server.name} (${server.host}:${server.port})` : 'missing server'
  $('detail-bot-name').textContent = bot.name
  $('detail-bot-meta').textContent = `${accountName} → ${serverName}`
  updateBadge($('detail-bot-status'), bot.status)
  $('detail-account').textContent = accountName
  $('detail-server').textContent = serverName
  $('detail-status').textContent = bot.status || 'offline'
  $('detail-uptime').textContent = bot.status === 'online' ? formatDuration(bot.onlineSeconds || 0) : '—'
  $('detail-join').textContent = bot.joinCommand || 'No primary command'
  $('detail-last-error').textContent = bot.lastError || ''
  $('detail-toggle').textContent = bot.desiredState === 'running' ? 'Stop bot' : 'Start bot'
  $('detail-sign-in').hidden = bot.status !== 'needsLogin' || !account
  $('bot-console-output').textContent = (logLines.get(bot.id) || []).join('\n')
  renderCommandComposer(bot, server)
  if (!settingsDirty) renderSettings(bot)
  renderBotTabs()
}

$('detail-toggle').addEventListener('click', () => {
  const bot = selectedBot()
  if (bot) botAction(bot, bot.desiredState === 'running' ? 'stop' : 'start')
})

$('detail-remove').addEventListener('click', () => {
  const bot = selectedBot()
  if (bot) removeBot(bot)
})

$('detail-sign-in').addEventListener('click', () => {
  const bot = selectedBot()
  if (bot) loginAccount(bot.accountId)
})

async function loadLogs(id) {
  try {
    const data = await api('/api/bots/' + encodeURIComponent(id) + '/logs')
    logLines.set(id, data.lines || [])
    if (selectedBotId === id) {
      $('bot-console-output').textContent = (data.lines || []).join('\n')
      $('bot-console-output').scrollTop = $('bot-console-output').scrollHeight
    }
  } catch (err) {
    showError($('bot-error'), err.message)
  }
}

async function bulkAction(action) {
  showError($('bot-error'), '')
  try {
    await api('/api/bots/' + action, { method: 'POST', body: '{}' })
    await refresh()
  } catch (err) {
    showError($('bot-error'), err.message)
  }
}

$('start-all').addEventListener('click', () => bulkAction('start'))
$('stop-all').addEventListener('click', () => bulkAction('stop'))

$('command-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  showError($('bot-error'), '')
  try {
    await api('/api/bots/command', {
      method: 'POST',
      body: JSON.stringify({ botId: $('command-target').value || undefined, command: $('command-text').value })
    })
    $('command-text').value = ''
  } catch (err) {
    showError($('bot-error'), err.message)
  }
})

function favoriteList(server) {
  return Array.isArray(server?.favoriteCommands) ? server.favoriteCommands : []
}

function validCommandText(value) {
  const length = value.trim().length
  return length > 0 && length <= 256 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
}

function renderCommandComposer(bot, server) {
  const picker = $('detail-command-favorites')
  const input = $('detail-command-text')
  if (commandView?.botId !== bot.id || commandView?.serverId !== server?.id) {
    commandView = { botId: bot.id, serverId: server?.id, edit: 0, sending: false }
    input.value = ''
    showError($('detail-command-error'), '')
    $('detail-command-status').textContent = ''
  }
  const favorites = favoriteList(server)
  if (favorites.length + 1 !== picker.options.length ||
      favorites.some((value, i) => value !== picker.options[i + 1].value)) {
    picker.replaceChildren(el('option', { value: '', text: favorites.length ? 'Choose a favorite' : 'No favorites yet' }))
    for (const favorite of favorites) picker.append(el('option', { value: favorite, text: favorite }))
  }
  $('favorite-server').textContent = server ? `for ${server.name}` : ''
  const online = bot.status === 'online'
  $('command-bot-name').textContent = online ? bot.name : `${bot.name} (offline)`
  $('detail-command-send').disabled = !online || commandView.sending
  picker.disabled = favorites.length === 0
  const toggle = $('favorite-toggle')
  toggle.textContent = favorites.includes(input.value.trim()) ? 'Remove favorite' : 'Add favorite'
  toggle.disabled = !server || savingFavorite || !validCommandText(input.value)
}

function updateCommandComposer() {
  const bot = selectedBot()
  if (bot && botDetailOpen && !$('app-view').hidden) renderCommandComposer(bot, servers.find((server) => server.id === bot.serverId))
}

const commandInput = $('detail-command-text')
commandInput.addEventListener('input', () => {
  if (!commandView) return
  commandView.edit += 1
  showError($('detail-command-error'), '')
  $('detail-command-status').textContent = ''
  updateCommandComposer()
})

$('detail-command-favorites').addEventListener('change', (event) => {
  const picker = event.target
  if (picker.value) {
    commandInput.value = picker.value
    commandInput.dispatchEvent(new Event('input'))
  }
  picker.value = ''
})

$('favorite-toggle').addEventListener('click', async () => {
  const view = commandView
  const bot = selectedBot()
  const server = servers.find((item) => item.id === bot?.serverId)
  if (!botDetailOpen || !view || !server || view.serverId !== server.id || savingFavorite || !validCommandText(commandInput.value)) return
  const command = commandInput.value.trim()
  const favorite = !favoriteList(server).includes(command)
  const edit = view.edit
  const isCurrent = () => commandView === view && view.edit === edit
  savingFavorite = true
  showError($('detail-command-error'), '')
  $('detail-command-status').textContent = ''
  updateCommandComposer()
  try {
    await api('/api/servers/' + encodeURIComponent(server.id) + '/favorite-commands', {
      method: 'PATCH', body: JSON.stringify({ command, favorite }), signal: AbortSignal.timeout(8000)
    })
    // Another session may have made a newer change while this reply was in flight.
    if (!$('app-view').hidden) refresh()
    if (isCurrent()) $('detail-command-status').textContent = favorite ? 'Favorite saved.' : 'Favorite removed.'
  } catch (err) {
    if (isCurrent()) showError($('detail-command-error'), err.name === 'TimeoutError' ? 'Save not confirmed. Check the list before trying again.' : err.message)
  } finally {
    savingFavorite = false
    updateCommandComposer()
  }
})

$('detail-command-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  const bot = selectedBot()
  const view = commandView
  if (!botDetailOpen || !bot || bot.id !== view?.botId || view.sending) return
  const status = $('detail-command-status')
  const error = $('detail-command-error')
  status.textContent = ''
  showError(error, '')
  if (bot.status !== 'online') return showError(error, 'This bot is offline.')
  if (!validCommandText(commandInput.value)) return showError(error, 'Enter one line, up to 256 characters.')
  const edit = view.edit
  const isCurrent = () => commandView === view && view.edit === edit
  view.sending = true
  updateCommandComposer()
  try {
    const result = await api('/api/bots/command', {
      method: 'POST',
      body: JSON.stringify({ botId: bot.id, command: commandInput.value.trim() }),
      signal: AbortSignal.timeout(8000)
    })
    if (!isCurrent()) return
    if (!result.sent.includes(bot.id)) return showError(error, `Command not sent by ${bot.name}. Check the bot's status.`)
    commandInput.value = ''
    view.edit += 1
    status.textContent = `Sent by ${bot.name}.`
  } catch (err) {
    if (isCurrent()) showError(error, err.name === 'TimeoutError' ? 'Send not confirmed. Check the server before trying again.' : err.message)
  } finally {
    view.sending = false
    updateCommandComposer()
  }
})

async function botAction(bot, action) {
  showError($('bot-error'), '')
  try {
    await api('/api/bots/' + encodeURIComponent(bot.id) + '/' + action, { method: 'POST', body: '{}' })
    await refresh()
  } catch (err) {
    showError($('bot-error'), err.message)
  }
}

async function removeBot(bot) {
  if (!confirm(`Remove bot “${bot.name}”?`)) return
  showError($('bot-error'), '')
  try {
    await api('/api/bots/' + encodeURIComponent(bot.id), { method: 'DELETE' })
    logLines.delete(bot.id)
    if (selectedBotId === bot.id) {
      selectedBotId = null
      botDetailOpen = false
      settingsDirty = false
      settingsEditRevision += 1
    }
    await refresh()
  } catch (err) {
    showError($('bot-error'), err.message)
  }
}

$('bot-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  showError($('bot-error'), '')
  try {
    await api('/api/bots', {
      method: 'POST',
      body: JSON.stringify({
        name: $('bot-name').value,
        accountId: $('bot-account').value,
        serverId: $('bot-server').value,
        joinCommand: $('bot-command').value
      })
    })
    $('bot-name').value = ''
    $('bot-command').value = ''
    await refresh()
  } catch (err) {
    showError($('bot-error'), err.message)
  }
})

// ---- boot ------------------------------------------------------------------

showPanel(activePanel)
checkSession()
setInterval(() => { if (!$('app-view').hidden) refresh() }, 5000)
