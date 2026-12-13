'use strict'

const $ = (id) => document.getElementById(id)

let accounts = []
let servers = []
let refreshTimer = null
let sse = null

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
  sse.addEventListener('error', () => {
    if (sse && sse.readyState === EventSource.CLOSED) {
      sse = null
      setTimeout(startEvents, 3000)
    }
  })
}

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
    renderHealth(health)
    renderAccounts(accounts)
    renderServers(servers)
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
    if (account.name) {
      status.textContent = 'ready'
      status.classList.add('ok')
    } else if (account.needsLogin) {
      status.textContent = 'needs sign-in'
      status.classList.add('warn')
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

// ---- boot ------------------------------------------------------------------

checkSession()
setInterval(() => { if (!$('app-view').hidden) refresh() }, 5000)
