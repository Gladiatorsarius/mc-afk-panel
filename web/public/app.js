'use strict'

const $ = (id) => document.getElementById(id)

let accounts = []
let servers = []
let bots = []
let settingsDirty = false
let refreshTimer = null
let sse = null
const openLogs = new Set()
const logLines = new Map()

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

// ---- login -----------------------------------------------------------------

async function checkSession() {
  try {
    const data = await api('/api/session')
    if (data.authenticated) {
      $('login-view').hidden = true
      $('app-view').hidden = false
      $('logout').hidden = false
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
  $('login-view').hidden = false
  $('app-view').hidden = true
  $('logout').hidden = true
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

// ---- live events -----------------------------------------------------------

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
    if (!data.code) return
    const account = accounts.find((a) => a.id === data.accountId)
    $('auth-code-label').textContent = `Enter this code for ${account ? account.label : 'the account'} at `
    $('auth-code-link').href = data.uri || 'https://www.microsoft.com/link'
    $('auth-code').textContent = data.code
    $('auth-code-hint').textContent = 'Waiting for approval. This card closes when the account is ready.'
    $('auth-code-card').hidden = false
  })
  sse.addEventListener('log', (event) => {
    if (!openLogs.size) return
    let data = {}
    try { data = JSON.parse(event.data) } catch {}
    if (!openLogs.has(data.botId)) return
    const lines = logLines.get(data.botId) || []
    lines.push(data.line)
    if (lines.length > 100) lines.shift()
    logLines.set(data.botId, lines)
    const output = $('logs-' + data.botId)
    if (output) {
      output.textContent = lines.join('\n')
      output.scrollTop = output.scrollHeight
    }
  })
  sse.addEventListener('error', () => {
    if (sse && sse.readyState === EventSource.CLOSED) {
      sse = null
      setTimeout(startEvents, 3000)
    }
  })
}

// ---- settings --------------------------------------------------------------

function toggleSettingFields() {
  $('join-delay-field').hidden = !$('join-delay-enabled').checked
  $('join-delay-ms').disabled = !$('join-delay-enabled').checked
  $('extra-commands-field').hidden = !$('extra-commands-enabled').checked
  $('extra-commands').disabled = !$('extra-commands-enabled').checked
  $('webhook-field').hidden = !$('webhook-enabled').checked
  $('webhook-url').disabled = !$('webhook-enabled').checked
  $('test-webhook').disabled = !$('webhook-enabled').checked
}

function renderSettings(settings) {
  $('join-delay-enabled').checked = settings.joinDelayMs !== null
  if (settings.joinDelayMs !== null) $('join-delay-ms').value = settings.joinDelayMs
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
$('settings-form').addEventListener('input', () => { settingsDirty = true })

$('settings-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  showError($('settings-error'), '')
  $('settings-saved').textContent = ''
  try {
    const data = await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        joinDelayMs: $('join-delay-enabled').checked ? Number($('join-delay-ms').value) : null,
        extraCommands: $('extra-commands-enabled').checked ? $('extra-commands').value.split(/\r?\n/) : [],
        antiIdle: $('anti-idle').checked,
        detailedLogs: $('detailed-logs').checked,
        webhookUrl: $('webhook-enabled').checked ? $('webhook-url').value.trim() : ''
      })
    })
    settingsDirty = false
    renderSettings(data.settings)
    $('settings-saved').textContent = 'Settings saved.'
  } catch (err) {
    showError($('settings-error'), err.message)
  }
})

$('test-webhook').addEventListener('click', async () => {
  showError($('settings-error'), '')
  $('settings-saved').textContent = ''
  if (settingsDirty) {
    showError($('settings-error'), 'Save settings before testing the webhook.')
    return
  }
  try {
    await api('/api/settings/test-webhook', { method: 'POST', body: '{}' })
    $('settings-saved').textContent = 'Webhook delivered.'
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
  for (const server of list) {
    const detail = el('div', { class: 'muted small' })
    detail.textContent = server.host + ':' + server.port + ' · ' +
      (server.version ? `${server.version} (protocol ${server.protocol}${server.clamped ? ', clamped' : ''})` : 'version unresolved') +
      ' · ping ' + formatAge(server.lastPing)
    const info = el('div', { class: 'grow' }, [el('strong', { text: server.name }), detail])
    if (server.lastError) info.append(el('div', { class: 'error small', text: server.lastError }))
    const test = el('button', { type: 'button', class: 'ghost', text: 'Test' })
    test.addEventListener('click', () => testServer(server))
    const remove = el('button', { type: 'button', class: 'danger', text: 'Remove' })
    remove.addEventListener('click', () => removeServer(server))
    container.append(el('div', { class: 'row item' }, [info, test, remove]))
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

// ---- accounts --------------------------------------------------------------

async function refresh() {
  try {
    const [health, state] = await Promise.all([api('/api/health'), api('/api/state')])
    accounts = state.accounts
    servers = state.servers
    bots = state.bots
    if (!settingsDirty) renderSettings(state.settings)
    renderHealth(health)
    renderAccounts(accounts)
    renderServers(servers)
    renderBots(bots)
  } catch (err) {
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
    return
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
    if (account.lastError) {
      info.append(el('div', { class: 'error small', text: account.lastError }))
    }
    const signIn = el('button', { type: 'button', text: account.name ? 'Re-sign in' : 'Sign in' })
    signIn.addEventListener('click', () => loginAccount(account.id))
    const remove = el('button', { type: 'button', class: 'danger', text: 'Remove' })
    remove.addEventListener('click', () => removeAccount(account))
    container.append(el('div', { class: 'row item' }, [info, status, signIn, remove]))
  }
  const waiting = list.some((a) => a.needsLogin && !a.lastError)
  if (!waiting) $('auth-code-card').hidden = true
}

async function loginAccount(id) {
  showError($('account-error'), '')
  try {
    await api('/api/accounts/' + encodeURIComponent(id) + '/login', { method: 'POST', body: '{}' })
  } catch (err) {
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

function renderBots(list) {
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
    const status = el('span', { class: 'badge', text: bot.status || 'offline' })
    if (bot.status === 'online') status.classList.add('ok')
    if (bot.status === 'needsLogin' || bot.status === 'fatal') status.classList.add('warn')
    let detail = (account ? account.label : 'missing account') + ' → ' +
      (server ? server.name + ' (' + server.host + ':' + server.port + ')' : 'missing server')
    if (bot.status === 'online') detail += ' · online ' + formatDuration(bot.onlineSeconds || 0)
    if (bot.retryAt) detail += ' · retry in ' + Math.max(0, Math.ceil((bot.retryAt - Date.now()) / 1000)) + 's'
    const info = el('div', { class: 'grow' }, [el('strong', { text: bot.name }), el('div', { class: 'muted small', text: detail })])
    if (bot.joinCommand) info.append(el('div', { class: 'muted small', text: 'On join: ' + bot.joinCommand }))
    if (bot.lastError) info.append(el('div', { class: 'error small', text: bot.lastError }))

    const toggle = el('button', {
      type: 'button',
      text: bot.desiredState === 'running' ? 'Stop' : 'Start'
    })
    toggle.addEventListener('click', () => botAction(bot, bot.desiredState === 'running' ? 'stop' : 'start'))
    const remove = el('button', { type: 'button', class: 'danger', text: 'Remove' })
    remove.addEventListener('click', () => removeBot(bot))

    const details = el('details', { class: 'logs' }, [el('summary', { text: 'Logs' })])
    const output = el('pre', { id: 'logs-' + bot.id, text: (logLines.get(bot.id) || []).join('\n') })
    details.append(output)
    details.open = openLogs.has(bot.id)
    details.addEventListener('toggle', async () => {
      if (details.open) {
        openLogs.add(bot.id)
        await loadLogs(bot.id)
      } else {
        openLogs.delete(bot.id)
      }
    })

    const row = el('div', { class: 'row item bot-item' }, [info, status])
    if (bot.status === 'needsLogin' && account) {
      const signIn = el('button', { type: 'button', text: 'Sign in' })
      signIn.addEventListener('click', () => loginAccount(account.id))
      row.append(signIn)
    }
    row.append(toggle, remove, details)
    container.append(row)
  }
}

async function loadLogs(id) {
  try {
    const data = await api('/api/bots/' + encodeURIComponent(id) + '/logs')
    logLines.set(id, data.lines || [])
    const output = $('logs-' + id)
    if (output) {
      output.textContent = (data.lines || []).join('\n')
      output.scrollTop = output.scrollHeight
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
    openLogs.delete(bot.id)
    logLines.delete(bot.id)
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

checkSession()
setInterval(() => { if (!$('app-view').hidden) refresh() }, 5000)
