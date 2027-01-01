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
let sseRetryTimer = null
let sseRevision = 0
let authRequestRevision = 0
let activeAuth = null
let displayedAuth = null
let authExpiryTimer = null
let consoleView = 'chat'
let consoleContext = null
const CONSOLE_READ_TIMEOUT_MS = 4000
const CONSOLE_RETRY_LIMIT = 2
let supportedVersions = []
let inventoryView = null
let wasInInventory = false
const logLines = new Map()
const probeAccountSelections = new Map()
let scriptSummaries = []
let selectedScriptId = null
let scriptDetail = null
let scriptEditorBaseVersion = 0
let scriptDraftDirty = false
let scriptLogPaintPending = false
let scriptDetailLoadRevision = 0
let scriptRuns = []
let selectedRunId = null
let selectedRun = null
let selectedRunLogs = []
let scriptRunLoadRevision = 0
let botAttachments = []
let attachmentBotId = null
let attachmentLoadRevision = 0
let botScriptCatalogRevision = 0
const attachmentDrafts = new Map()
const attachmentPending = new Set()
const priorityPending = new Set()
let attachmentDrag = null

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

const schedulesView = createSchedulesView({ $, el, api, showError })
const scriptTriggerView = createScriptTriggerView({ el, api, attachmentURL, showError, refresh: () => loadBotScripts({ attachmentsOnly: true }) })
const setServerMenuBot = createServerMenuPanel(api)

function syncServerMenu() {
  const visible = activePanel === 'bots' && botDetailOpen && activeBotTab === 'menu' &&
    !$('app-view').hidden && !document.hidden
  setServerMenuBot(visible ? selectedBotId : null)
}

document.addEventListener('visibilitychange', syncServerMenu)

// ---- navigation ------------------------------------------------------------

function showPanel(name) {
  if (activePanel === 'settings' && name !== 'settings') resetPasswordForm()
  activePanel = name
  for (const button of document.querySelectorAll('[data-panel]')) {
    const active = button.dataset.panel === name
    button.classList.toggle('active', active)
    if (active) button.setAttribute('aria-current', 'page')
    else button.removeAttribute('aria-current')
  }
  for (const panel of document.querySelectorAll('.panel')) panel.hidden = panel.id !== 'panel-' + name
  if (name === 'schedules') schedulesView.refresh(bots)
  syncConsole()
  syncServerMenu()
  if (name === 'scripts') loadScriptsPanel()
  if (botScriptsVisible()) { renderAttachments(); loadBotScripts() }
  syncInventoryView()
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
  for (const name of ['overview', 'scripts', 'console', 'inventory', 'menu', 'settings']) $('bot-tab-' + name).hidden = activeBotTab !== name
  syncServerMenu()
}

function selectBotTab(name) {
  activeBotTab = name
  renderBotTabs()
  syncConsole()
  if (name === 'scripts' && selectedBotId) {
    showError($('bot-scripts-error'), '')
    renderAttachments()
    loadBotScripts()
  }
  syncInventoryView()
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
    attachmentBotId = null
    attachmentLoadRevision += 1
    botScriptCatalogRevision += 1
    selectedRunId = null
    selectedRun = null
    selectedRunLogs = []
    scriptRunLoadRevision += 1
    $('bot-scripts-status').textContent = ''
    consoleView = 'chat'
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

// ---- inventory -------------------------------------------------------------

// Minecraft 1.21.8 window 0 indices, arranged the way the vanilla player
// inventory screen arranges them: armor column and the player, the offhand
// slot, the 2x2 crafting grid with its result, then the main grid and hotbar.
const inventoryLayout = {
  armor: [5, 6, 7, 8],
  armorLabels: ['Helmet', 'Chestplate', 'Leggings', 'Boots'],
  crafting: [1, 2, 3, 4],
  result: 0,
  offhand: 45,
  main: Array.from({ length: 27 }, (_, i) => i + 9),
  hotbar: Array.from({ length: 9 }, (_, i) => i + 36)
}

// Enchantment ids are sent by the agent; the readable name is what Minecraft
// shows in a tooltip.
function enchantmentName(id) {
  return id.split('_').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
}

function itemTooltip(item) {
  const lines = []
  const name = item.customName || item.name
  lines.push({ text: name, class: item.customName ? 'tooltip-name tooltip-renamed' : 'tooltip-name' })
  for (const enchantment of item.enchants || []) {
    lines.push({ text: `${enchantmentName(enchantment.name)} ${enchantment.lvl}`, class: 'tooltip-enchant' })
  }
  if (item.count > 1) lines.push({ text: `Count: ${item.count}`, class: 'tooltip-count' })
  return lines
}

function hideItemTooltip() {
  const tooltip = $('item-tooltip')
  if (tooltip) tooltip.hidden = true
}

// A tooltip follows the pointer on a mouse and sits under the tapped slot on a
// touch screen, kept inside the viewport.
function showItemTooltip(item, anchor, pointer) {
  const tooltip = $('item-tooltip')
  if (!tooltip) return
  tooltip.replaceChildren(...itemTooltip(item).map((line) => el('span', { class: line.class, text: line.text })))
  tooltip.hidden = false
  const box = anchor.getBoundingClientRect()
  const width = tooltip.offsetWidth
  const height = tooltip.offsetHeight
  const x = pointer ? pointer.x + 14 : box.left + box.width / 2 - width / 2
  const y = pointer ? pointer.y + 16 : box.bottom + 8
  tooltip.style.left = `${Math.max(6, Math.min(x, window.innerWidth - width - 6))}px`
  tooltip.style.top = `${Math.max(6, Math.min(y, window.innerHeight - height - 6))}px`
}

function itemName(item) {
  return item.customName || item.name
}

// One slot of the vanilla inventory. Every slot is a button: a click picks a
// stack up onto the cursor, the next click places, swaps or merges it.
function inventorySlot(index, item, options = {}) {
  const label = options.label || `Slot ${index + 1}`
  const slot = el('button', {
    type: 'button',
    class: 'mc-slot' + (options.selected ? ' selected' : '') + (item ? '' : ' empty'),
    'data-slot': String(index),
    'aria-label': item ? `${label}: ${itemName(item)}${item.count > 1 ? ` ×${item.count}` : ''}` : `${label}: empty`
  })
  if (item) {
    if (item.id) {
      const icon = el('img', { class: 'mc-icon', src: `/item-icon/${item.id}.png`, alt: '', draggable: 'false', loading: 'lazy' })
      // A texture the packaged art does not carry keeps the slot readable instead
      // of showing a broken image.
      icon.addEventListener('error', () => icon.replaceWith(el('span', { class: 'mc-icon-fallback', text: item.name.slice(0, 2) })))
      slot.append(icon)
    } else {
      slot.append(el('span', { class: 'mc-icon-fallback', text: item.name.slice(0, 2) }))
    }
    if (item.count > 1) slot.append(el('span', { class: 'mc-count', text: String(item.count) }))
    slot.addEventListener('pointerenter', (event) => { if (event.pointerType === 'mouse') showItemTooltip(item, slot, { x: event.clientX, y: event.clientY }) })
    slot.addEventListener('pointermove', (event) => { if (event.pointerType === 'mouse') showItemTooltip(item, slot, { x: event.clientX, y: event.clientY }) })
    slot.addEventListener('pointerleave', hideItemTooltip)
    slot.addEventListener('focus', () => showItemTooltip(item, slot))
    slot.addEventListener('blur', hideItemTooltip)
  }
  return slot
}

function inventoryGrid(indexes, options = {}) {
  return el('div', { class: 'mc-inv-grid' + (options.class ? ` ${options.class}` : ''), role: 'group', 'aria-label': options.ariaLabel || 'Inventory slots' },
    indexes.map((index, position) => inventorySlot(index, options.slots?.[index], {
      selected: options.selectedHotbar != null && index >= 36 && index <= 44 && index - 36 === options.selectedHotbar,
      label: options.labels ? options.labels[position] : undefined
    })))
}

function drawInventoryPanel(snapshot, view) {
  const { slots, selectedHotbar } = snapshot
  const grid = (indexes, options = {}) => inventoryGrid(indexes, { ...options, slots, selectedHotbar })
  const model = el('div', { class: 'mc-inv-model' }, [
    el('span', { class: 'mc-inv-model-name', text: (selectedBot()?.name || 'Player').slice(0, 24) })
  ])
  return el('div', { class: 'mc-inv', role: 'group', 'aria-label': 'Player inventory' }, [
    el('div', { class: 'mc-inv-top' }, [
      grid(inventoryLayout.armor, { class: 'mc-inv-armor', ariaLabel: 'Armor slots', labels: inventoryLayout.armorLabels }),
      el('div', { class: 'mc-inv-player' }, [
        model,
        inventorySlot(inventoryLayout.offhand, slots[inventoryLayout.offhand], { label: 'Offhand' })
      ]),
      el('div', { class: 'mc-inv-crafting' }, [
        grid(inventoryLayout.crafting, { class: 'mc-inv-craft', ariaLabel: 'Crafting grid', labels: ['Crafting slot 1', 'Crafting slot 2', 'Crafting slot 3', 'Crafting slot 4'] }),
        inventorySlot(inventoryLayout.result, slots[inventoryLayout.result], { label: 'Crafting result' })
      ])
    ]),
    grid(inventoryLayout.main, { class: 'mc-inv-main', ariaLabel: 'Inventory' }),
    grid(inventoryLayout.hotbar, { class: 'mc-inv-hotbar', ariaLabel: 'Hotbar' })
  ])
}

// The held stack follows the pointer the way the vanilla screen shows the item
// on the cursor; the text line below the panel carries it on a touch screen.
let inventoryPointer = null
let inventoryHeldItem = null

function placeInventoryCursor() {
  const ghost = $('inventory-cursor')
  if (!ghost || !inventoryHeldItem || !inventoryPointer) return
  ghost.hidden = false
  ghost.style.left = `${Math.max(4, Math.min(inventoryPointer.x - 22, window.innerWidth - 46))}px`
  ghost.style.top = `${Math.max(4, Math.min(inventoryPointer.y - 22, window.innerHeight - 46))}px`
}

function positionInventoryCursor(event) {
  inventoryPointer = { x: event.clientX, y: event.clientY }
  placeInventoryCursor()
}

function drawInventoryCursor(item) {
  const ghost = $('inventory-cursor')
  if (!ghost) return
  inventoryHeldItem = item || null
  if (!item) {
    ghost.hidden = true
    ghost.replaceChildren()
    return
  }
  const children = []
  if (item.id) {
    const icon = el('img', { class: 'mc-icon', src: `/item-icon/${item.id}.png`, alt: '', draggable: 'false' })
    icon.addEventListener('error', () => icon.replaceWith(el('span', { class: 'mc-icon-fallback', text: item.name.slice(0, 2) })))
    children.push(icon)
  } else {
    children.push(el('span', { class: 'mc-icon-fallback', text: item.name.slice(0, 2) }))
  }
  if (item.count > 1) children.push(el('span', { class: 'mc-count', text: String(item.count) }))
  ghost.replaceChildren(...children)
  placeInventoryCursor()
}

function setInventoryFeedback(message) {
  const node = $('inventory-feedback')
  if (node && node.textContent !== message) node.textContent = message
}

function showInventoryHeld(item) {
  const node = $('inventory-held')
  const putBack = $('inventory-return')
  if (node) {
    node.hidden = !item
    if (item) node.textContent = `In hand: ${itemName(item)}${item.count > 1 ? ` ×${item.count}` : ''}`
  }
  if (putBack) putBack.hidden = !item
}

function setInventoryBusy(busy) {
  const panel = $('inventory-slots')
  if (!panel) return
  if (busy) panel.setAttribute('aria-busy', 'true')
  else panel.removeAttribute('aria-busy')
}

function showInventory(snapshot, view) {
  const { status, slots, selectedHotbar } = snapshot
  const ready = status === 'ready' && Array.isArray(slots) && slots.length === 46
  const message = ({
    offline: 'Bot is not connected.',
    loading: 'Loading player inventory…',
    unsupported: 'Inventory is supported for Minecraft 1.21.8 only.',
    missing: 'This bot is no longer available.',
    'agent-unavailable': 'Cannot reach the agent. Inventory is unavailable.',
    unavailable: 'Could not verify the current inventory or bot status.'
  })[status] || 'Inventory is unavailable.'
  const note = $('inventory-status')
  if (note.textContent !== (ready ? '' : message)) note.textContent = ready ? '' : message
  const cursor = ready ? snapshot.cursor || null : null
  showInventoryHeld(cursor)
  drawInventoryCursor(cursor)
  if (!ready) {
    hideItemTooltip()
    setInventoryBusy(false)
  }
  $('inventory-slots').replaceChildren(...(ready ? [drawInventoryPanel(snapshot, view)] : []))
}

function stopInventoryView() {
  if (!inventoryView) return
  const view = inventoryView
  inventoryView = null
  clearTimeout(view.timer)
  view.controller.abort()
  showInventory({ status: 'loading' })
}

function inventoryWorkspaceActive() {
  return activePanel === 'bots' && botDetailOpen && activeBotTab === 'inventory' && !!selectedBotId
}

function showInventorySourceStatus(snapshot) {
  const status = snapshot.botStatus || (snapshot.status === 'missing' ? 'not found' : 'unavailable')
  if (snapshot.botStatus || snapshot.status === 'missing') setAgent(true, 'agent online')
  else if (snapshot.status === 'agent-unavailable') setAgent(null, 'agent unavailable')
  else setAgent(null, 'agent status unavailable')
  updateBadge($('detail-bot-status'), status)
  const bot = selectedBot()
  if (bot && bot.status !== status) {
    bot.status = status
    renderBotNavigation(bots)
  }
}

// One click in the bot's player inventory. The token pins the request to the
// slot contents the panel was showing, so a click that raced a change is
// refused by the agent instead of moving the wrong item.
async function sendInventoryClick(view, slot, button) {
  if (!view || view.busy || !view.token || !view.botId) return
  view.busy = true
  setInventoryBusy(true)
  hideItemTooltip()
  setInventoryFeedback(button === 1 ? 'Sending right click…' : 'Sending click…')
  try {
    await api(`/api/bots/${encodeURIComponent(view.botId)}/inventory/click`, {
      method: 'POST',
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ token: view.token, slot, button })
    })
    if (inventoryView === view) setInventoryFeedback(button === 1 ? 'Right click sent.' : 'Click sent.')
  } catch (err) {
    if (inventoryView === view) {
      setInventoryFeedback(err.name === 'TimeoutError'
        ? 'The click timed out. Check the inventory before trying again.'
        : err.message)
    }
  } finally {
    if (inventoryView === view) {
      view.token = null
      view.busy = false
      setInventoryBusy(false)
      clearTimeout(view.timer)
      view.poll()
    }
  }
}

async function sendInventoryReturn(view) {
  if (!view || view.busy || !view.token || !view.botId) return
  view.busy = true
  setInventoryBusy(true)
  hideItemTooltip()
  setInventoryFeedback('Putting the held item back…')
  try {
    await api(`/api/bots/${encodeURIComponent(view.botId)}/inventory/return`, {
      method: 'POST',
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ token: view.token })
    })
    if (inventoryView === view) setInventoryFeedback('Held item put back.')
  } catch (err) {
    if (inventoryView === view) {
      setInventoryFeedback(err.name === 'TimeoutError'
        ? 'The request timed out. Check the inventory before trying again.'
        : err.message)
    }
  } finally {
    if (inventoryView === view) {
      view.token = null
      view.busy = false
      setInventoryBusy(false)
      clearTimeout(view.timer)
      view.poll()
    }
  }
}

$('inventory-slots').addEventListener('click', (event) => {
  const slot = event.target.closest('button[data-slot]')
  if (!slot) return
  sendInventoryClick(inventoryView, Number(slot.dataset.slot), 0)
})

// Vanilla's right click takes half a stack, places one item or splits a stack.
$('inventory-slots').addEventListener('contextmenu', (event) => {
  const slot = event.target.closest('button[data-slot]')
  if (!slot) return
  event.preventDefault()
  sendInventoryClick(inventoryView, Number(slot.dataset.slot), 1)
})

$('inventory-slots').addEventListener('pointermove', positionInventoryCursor)
$('inventory-slots').addEventListener('pointerleave', () => {
  const ghost = $('inventory-cursor')
  if (ghost) ghost.hidden = true
})

$('inventory-return').addEventListener('click', () => sendInventoryReturn(inventoryView))

function syncInventoryView() {
  const open = inventoryWorkspaceActive()
  const left = wasInInventory && !open
  wasInInventory = open
  const signedIn = !$('app-view').hidden
  if (left && signedIn) refreshInBackground()
  const id = !document.hidden && signedIn && open ? selectedBotId : null
  if (id === (inventoryView?.id ?? null)) return
  stopInventoryView()
  if (!id) return
  showInventory({ status: 'loading' })
  setInventoryFeedback('')
  showInventoryHeld(null)
  const view = { id, botId: id, controller: new AbortController(), timer: null, last: null, token: null, busy: false, poll: null }
  inventoryView = view

  async function poll() {
    if (inventoryView !== view) return
    let snapshot
    try {
      snapshot = await api('/api/bots/' + encodeURIComponent(id) + '/inventory', {
        signal: AbortSignal.any([view.controller.signal, AbortSignal.timeout(3000)])
      })
      if (!snapshot.botStatus) snapshot = { status: 'unavailable' }
    } catch (err) {
      if (inventoryView !== view) return
      if (err.status === 401) return showLogin()
      snapshot = { status: ({ 403: 'unavailable', 404: 'missing', 503: 'agent-unavailable' })[err.status] || 'unavailable' }
    }
    if (inventoryView !== view) return
    // The token moves with every inventory change, so it is refreshed even when
    // the painted slots look the same.
    view.token = view.busy ? null : snapshot.token || null
    const key = JSON.stringify(snapshot)
    if (key !== view.last) {
      showInventory(snapshot, view)
      showInventorySourceStatus(snapshot)
      view.last = key
    }
    const active = snapshot.status === 'ready' || snapshot.status === 'loading'
    view.timer = setTimeout(poll, active ? 1000 : 5000)
  }

  view.poll = poll
  poll()
}

document.addEventListener('visibilitychange', syncInventoryView)
window.addEventListener('pagehide', stopInventoryView)
window.addEventListener('pageshow', syncInventoryView)

// ---- login -----------------------------------------------------------------

async function checkSession() {
  try {
    const data = await api('/api/session')
    if (data.authenticated) {
      $('login-view').hidden = true
      $('login-status').hidden = true
      $('app-view').hidden = false
      $('logout').hidden = false
      $('logout-everywhere').hidden = false
      startEvents()
      await refresh()
      refreshScriptsList().catch(() => {})
    } else {
      showLogin()
    }
  } catch {
    showLogin()
  }
}

function showLogin(message) {
  refreshRevision += 1
  commandView = null
  $('detail-command-text').value = ''
  $('detail-command-favorites').replaceChildren()
  if (message || !$('app-view').hidden) {
    $('login-status').textContent = message || ''
    $('login-status').hidden = !message
  }
  resetPasswordForm()
  $('login-view').hidden = false
  $('app-view').hidden = true
  clearTimeout(refreshTimer)
  $('logout').hidden = true
  $('logout-everywhere').hidden = true
  syncConsole()
  stopInventoryView()
  syncServerMenu()
  resetAuth()
  schedulesView.reset()
  scriptTriggerView.reset()
  sseRevision += 1
  clearTimeout(sseRetryTimer)
  sseRetryTimer = null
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

// ---- panel password --------------------------------------------------------

const passwordForm = $('password-form')
const passwordFields = [$('current-password'), $('new-password'), $('confirm-password')]

function displayPasswordError(id, message) {
  $(id).textContent = message
  $(id).hidden = !message
}

function passwordMismatch() {
  const [, next, confirmation] = passwordFields
  const mismatch = Boolean(confirmation.value) && next.value !== confirmation.value
  confirmation.setAttribute('aria-invalid', String(mismatch))
  displayPasswordError('password-mismatch', mismatch ? 'New passwords do not match.' : '')
  return mismatch
}

function resetPasswordForm() {
  passwordForm.reset()
  passwordMismatch()
  displayPasswordError('password-error', '')
}

passwordForm.addEventListener('input', () => {
  passwordMismatch()
  displayPasswordError('password-error', '')
})

passwordForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  const button = $('change-password')
  if (button.disabled) return
  if (passwordMismatch()) return $('confirm-password').focus()
  displayPasswordError('password-error', '')
  const [currentPassword, newPassword, confirmPassword] = passwordFields.map(({ value }) => value)
  button.disabled = true
  button.textContent = 'Changing password…'
  try {
    const result = await api('/api/password', {
      method: 'POST', body: JSON.stringify({ currentPassword, newPassword, confirmPassword })
    })
    if (!result.ok) throw new Error('The panel did not confirm the password change.')
    const warning = result.durabilityWarning ? ' The panel could not confirm the change will survive a system crash.' : ''
    showLogin('Password changed. Sign in with your new password.' + warning)
    $('password').focus()
  } catch (err) {
    if (err.status === 401) return showLogin('Your session ended. Sign in again.')
    if ($('app-view').hidden || activePanel !== 'settings') return
    const wait = err.retryAfter ? ` Try again in ${err.retryAfter}s.` : ''
    const error = err.status ? err.message : 'The panel did not confirm the password change. Check your sign-in before retrying.'
    displayPasswordError('password-error', error + wait)
    if (err.status === 403) $('current-password').focus()
  } finally {
    $('current-password').value = ''
    button.disabled = false
    button.textContent = 'Change password'
  }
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

async function reconnectEvents(revision) {
  const canReconnect = () => revision === sseRevision && !$('app-view').hidden && !sse
  if (!canReconnect()) return
  let callback = startEvents
  try {
    const { authenticated } = await api('/api/session?passive=1')
    if (!canReconnect()) return
    if (!authenticated) return showLogin()
  } catch {
    callback = () => reconnectEvents(revision)
  }
  if (!canReconnect()) return
  sseRetryTimer = setTimeout(() => {
    sseRetryTimer = null
    if (canReconnect()) callback()
  }, 3000)
}

function startEvents() {
  if (sse || $('app-view').hidden) return
  const stream = sse = new EventSource('/api/events')
  stream.addEventListener('open', () => requestConsole(consoleContext))
  sse.addEventListener('state', () => {
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(refreshInBackground, 500)
  })
  sse.addEventListener('auth-code', (event) => {
    let data = {}
    try { data = JSON.parse(event.data) } catch {}
    showAuthCode(accounts.find((a) => a.id === data.accountId), data)
  })
  sse.addEventListener('bot-logs-changed', (event) => {
    if (!consoleContext) return
    let data
    try { data = JSON.parse(event.data) } catch { return }
    if (data?.view !== consoleContext.view) return
    const { botIds } = data
    if (botIds === null || (Array.isArray(botIds) && botIds.includes(consoleContext.botId))) requestConsole(consoleContext)
  })
  sse.addEventListener('inventory-reset', (event) => {
    if (!inventoryView || JSON.parse(event.data).botId !== inventoryView.id) return
    stopInventoryView()
    syncInventoryView()
  })
  stream.addEventListener('error', () => {
    if (sse !== stream || stream.readyState !== EventSource.CLOSED) return
    sse = null
    reconnectEvents(sseRevision)
  })
  sse.addEventListener('script-run', (event) => {
    let data = {}
    try { data = JSON.parse(event.data) } catch { return }
    upsertScriptRun(data)
    if (!botScriptsVisible() || data.botId !== selectedBotId) return
    updateAttachmentControls()
    if (selectedRun && selectedRun.id === data.id) selectedRun = { ...selectedRun, ...data }
    renderScriptRuns()
    if (selectedRunId === data.id && data.status !== 'running') loadScriptRun(data.id, true)
  })
  sse.addEventListener('script-attachment', (event) => {
    try {
      if (botScriptsVisible() && JSON.parse(event.data).botId === selectedBotId) loadBotScripts({ attachmentsOnly: true })
    } catch {}
  })
  sse.addEventListener('open', () => { if (botScriptsVisible()) loadBotScripts() })
  sse.addEventListener('script-log', (event) => {
    let data = {}
    try { data = JSON.parse(event.data) } catch { return }
    if (data.runId !== selectedRunId || typeof data.line !== 'string') return
    selectedRunLogs.push(data.line)
    if (selectedRunLogs.length > 200) selectedRunLogs.shift()
    if (botScriptsVisible() && !scriptLogPaintPending) {
      scriptLogPaintPending = true
      requestAnimationFrame(() => {
        scriptLogPaintPending = false
        if (botScriptsVisible()) renderScriptLogs()
      })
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
  const choices = versionChoices(supportedVersions)
  const versionSelect = $('bot-version')
  versionSelect.replaceChildren(el('option', { value: '', text: 'Auto' }))
  for (const version of choices) versionSelect.append(el('option', { value: version, text: version }))
  const pin = settings.version == null ? null : settings.version
  versionSelect.value = versionPinAvailable(pin, supportedVersions) ? (pin || '') : ''
  $('bot-version-help').textContent = versionPinAvailable(pin, supportedVersions) ?
    `Pick any Minecraft version this panel supports${choices.length ? ` (${choices[0]} to ${choices.at(-1)})` : ''}, or Auto to use the version the server reports. Saving a different version reconnects this bot with it.` :
    `Saved version ${pin} is not supported by this panel any more. Choose Auto or another version and save before starting this bot.`
  $('settings-bot-name').textContent = bot.name
  $('bot-join-command').value = bot.joinCommand || ''
  $('join-delay-enabled').checked = settings.joinDelayMs !== null
  $('join-delay-ms').value = settings.joinDelayMs === null ? 1500 : settings.joinDelayMs
  $('extra-commands-enabled').checked = settings.extraCommands.length > 0
  $('extra-commands').value = settings.extraCommands.join('\n')
  $('anti-idle').checked = settings.antiIdle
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
    const saved = await api('/api/bots/' + encodeURIComponent(bot.id) + '/settings', {
      method: 'PUT',
      body: JSON.stringify({
        joinCommand: $('bot-join-command').value,
        version: $('bot-version').value || null,
        joinDelayMs: $('join-delay-enabled').checked ? Number($('join-delay-ms').value) : null,
        extraCommands: $('extra-commands-enabled').checked ? $('extra-commands').value.split(/\r?\n/) : [],
        antiIdle: $('anti-idle').checked,
        webhookUrl: $('webhook-enabled').checked ? $('webhook-url').value.trim() : ''
      })
    })
    if (!saveReplyMatches(save, selectedBotId, settingsEditRevision)) return
    settingsDirty = false
    $('settings-saved').textContent = saved && saved.rejoining
      ? `Settings saved for ${bot.name}. Rejoining with ${saved.settings.version || 'Auto'}.`
      : `Settings saved for ${bot.name}.`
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

// ---- accounts and shared refresh ------------------------------------------

function consoleWorkspaceActive() {
  return activePanel === 'bots' && botDetailOpen && activeBotTab === 'console' && selectedBotId != null
}

function refreshInBackground() {
  if ($('app-view').hidden) return
  // Console reads and the Inventory view poll passively, so background
  // refreshes must not extend the session.
  return refresh({ passive: consoleWorkspaceActive() || inventoryWorkspaceActive() })
}

async function refresh({ passive = false } = {}) {
  const revision = ++refreshRevision
  const query = passive ? '?passive=1' : ''
  try {
    const [health, state] = await Promise.all([api('/api/health' + query), api('/api/state' + query)])
    if (revision !== refreshRevision || $('app-view').hidden) return
    accounts = state.accounts
    servers = state.servers
    bots = state.bots
    supportedVersions = Array.isArray(state.versions) ? state.versions : []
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
    updateAttachmentControls()
    if (activePanel === 'schedules') schedulesView.refresh(bots)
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
  $('agent-dot').className = online == null ? 'dot' : 'dot ' + (online ? 'online' : 'offline')
  $('agent-text').textContent = detail
  $('f-agent').textContent = online == null ? 'unavailable' : online ? 'online' : 'offline'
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
  syncConsole()
  syncInventoryView()
  const bot = selectedBot()
  if (!botDetailOpen || !bot) {
    if (!bot) commandView = null
    setServerMenuBot(null)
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

function syncConsole() {
  const output = $('bot-console-output')
  const botId = consoleWorkspaceActive() && !$('app-view').hidden && !document.hidden ? selectedBotId : null
  if (consoleContext && (consoleContext.botId !== botId || consoleContext.view !== consoleView)) {
    consoleContext.controller.abort()
    consoleContext = null
    output.textContent = ''
  }
  if (!botId || consoleContext) return
  for (const button of document.querySelectorAll('[data-console-view]')) {
    const active = button.dataset.consoleView === consoleView
    button.classList.toggle('active', active)
    button.setAttribute('aria-pressed', String(active))
  }
  output.setAttribute('aria-label', consoleView === 'chat' ? 'Chat history' : 'Debug history')
  output.classList.toggle('chat-lines', consoleView === 'chat')
  $('console-explainer').textContent = consoleView === 'chat'
    ? 'Incoming player and server messages. HUD updates are not shown.'
    : 'Bot activity and command outcomes. Command text is not logged.'
  output.textContent = 'Loading…'
  consoleContext = { botId, view: consoleView, controller: new AbortController(), running: false, dirty: false }
  requestConsole(consoleContext)
}

function renderConsoleHistory({ lines }, context) {
  if (!Array.isArray(lines)) throw new Error('Console history unavailable')
  const snapshot = JSON.stringify(lines)
  if (context.snapshot === snapshot) return
  const output = $('bot-console-output')
  const scrollTop = output.scrollTop
  const atEnd = output.scrollHeight - scrollTop - output.clientHeight < 8
  if (!lines.length) {
    output.textContent = 'No entries yet.'
  } else if (context.view === 'chat') {
    const rows = lines.map(({ type, text, count }) => el('div', { class: 'chat-line' }, [
      el('span', { class: 'chat-kind', text: type === 'player' ? 'Player' : type === 'system' ? 'Server' : 'Unknown' }),
      el('span', { class: 'chat-body', text: Number.isSafeInteger(count) && count > 1 ? `${text}${text ? ' ' : ''}x${count}` : text })
    ]))
    output.replaceChildren(...rows)
  } else {
    output.textContent = lines.map(({ time, text }) => `${time.slice(11, 19)}Z  ${text}`).join('\n')
  }
  context.snapshot = snapshot
  output.scrollTop = atEnd ? output.scrollHeight : scrollTop
}

async function requestConsole(context) {
  if (!context || context !== consoleContext) return
  context.dirty = true
  if (context.running) return
  context.running = true
  let failures = 0
  try {
    while (context.dirty && context === consoleContext) {
      context.dirty = false
      try {
        const path = '/api/bots/' + encodeURIComponent(context.botId) + '/logs?view=' + context.view
        const signal = AbortSignal.any([context.controller.signal, AbortSignal.timeout(CONSOLE_READ_TIMEOUT_MS)])
        const data = await api(path, { signal })
        if (context !== consoleContext) return
        renderConsoleHistory(data, context)
        failures = 0
      } catch (err) {
        if (context !== consoleContext) return
        if (err.status === 401) return showLogin()
        if (err.status && err.status < 500 && err.status !== 429) {
          context.snapshot = null
          $('bot-console-output').textContent = 'Could not load this history.'
          return
        }
        failures += 1
        if (failures <= CONSOLE_RETRY_LIMIT || context.dirty) {
          // Retry transient failures, including a missed read with an invalidation
          // already queued. Back off even if events keep coming during an outage.
          context.dirty = true
          await new Promise((resolve) => setTimeout(resolve, Math.min(2000, 250 * 2 ** failures)))
        } else {
          context.snapshot = null
          $('bot-console-output').textContent = 'Could not load this history.'
        }
      }
    }
  } finally {
    context.running = false
  }
}

for (const button of document.querySelectorAll('[data-console-view]')) {
  button.addEventListener('click', () => {
    consoleView = button.dataset.consoleView
    syncConsole()
  })
}

document.addEventListener('visibilitychange', syncConsole)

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

const invalidCommandChars = /[\p{Cc}\p{Zl}\p{Zp}]/u

function validCommandText(value) {
  const length = value.trim().length
  return length > 0 && length <= 256 && !invalidCommandChars.test(value)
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
function keepSingleLine(event, text) {
  if (!event.cancelable || !text || !invalidCommandChars.test(text)) return
  event.preventDefault()
  $('detail-command-status').textContent = ''
  showError($('detail-command-error'), 'Enter one command on one line. Your draft is unchanged.')
}
commandInput.addEventListener('paste', (event) => keepSingleLine(event, event.clipboardData?.getData('text/plain')))
commandInput.addEventListener('drop', (event) => keepSingleLine(event, event.dataTransfer?.getData('text/plain')))
commandInput.addEventListener('beforeinput', (event) => keepSingleLine(event, event.data))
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

// Keep implicit submission (Enter on the text field) from running a command.
$('detail-command-form').addEventListener('submit', (event) => event.preventDefault())
$('detail-command-send').addEventListener('click', async () => {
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
      body: JSON.stringify({ botId: bot.id, command: commandInput.value.trim(), console: true }),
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
    if (selectedBotId === bot.id) {
      selectedBotId = null
      botDetailOpen = false
      settingsDirty = false
      settingsEditRevision += 1
      syncConsole()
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

// ---- scripts ---------------------------------------------------------------

function scriptBotName(id) {
  const bot = bots.find((item) => item.id === id)
  return bot ? bot.name : id
}

function upsertScriptRun(meta) {
  if (!meta || !meta.id) return
  const index = scriptRuns.findIndex((run) => run.id === meta.id)
  if (index >= 0) scriptRuns[index] = { ...scriptRuns[index], ...meta }
  else scriptRuns.unshift(meta)
  scriptRuns.sort((a, b) => b.startedAt - a.startedAt)
  if (scriptRuns.length > 50) scriptRuns.length = 50
}

function renderScriptsList() {
  $('nav-script-count').textContent = scriptSummaries.length
  const container = $('scripts-list')
  container.replaceChildren()
  if (!scriptSummaries.length) {
    container.append(el('p', { class: 'muted small', text: 'No scripts yet.' }))
    return
  }
  for (const script of scriptSummaries) {
    const button = el('button', {
      type: 'button',
      class: 'script-library-item' + (script.id === selectedScriptId ? ' selected' : ''),
      'aria-label': 'Open script ' + script.name
    }, [
      el('strong', { text: script.name }),
      el('div', {
        class: 'muted small',
        text: `Draft v${script.draftVersion} · ${script.publishedRevision ? 'Published r' + script.publishedRevision : 'Not published'} · ${formatAge(script.updatedAt)}`
      })
    ])
    button.addEventListener('click', () => openScript(script.id))
    container.append(button)
  }
}

function renderScriptEditorChrome() {
  const has = !!(selectedScriptId && scriptDetail)
  $('script-empty').hidden = has
  $('script-editor-view').hidden = !has
  if (!has) return
  const detail = scriptDetail
  const published = detail.published ? 'Published r' + detail.published.revision : 'Not published'
  $('script-editor-name').textContent = detail.script.name
  $('script-editor-meta').textContent = `Draft v${scriptEditorBaseVersion} · ${published} · ${detail.revisions.length} revision${detail.revisions.length === 1 ? '' : 's'}`
  const badge = $('script-draft-status')
  if (scriptDraftDirty) {
    badge.textContent = 'Unsaved changes'
    badge.className = 'badge warn'
  } else {
    badge.textContent = 'Draft saved'
    badge.className = 'badge ok'
  }
  $('script-save').disabled = !scriptDraftDirty
  $('script-publish').disabled = scriptDraftDirty
  const source = $('script-source').value
  const bytes = new TextEncoder().encode(source).length
  let jsonBytes = bytes
  try { jsonBytes = new TextEncoder().encode(JSON.stringify(source)).length } catch { jsonBytes = Infinity }
  const help = $('script-source-help')
  help.textContent = `${bytes} / 8192 bytes · JSON ${Number.isFinite(jsonBytes) ? jsonBytes : '—'} / 12288`
  help.classList.toggle('error', bytes > 8192 || jsonBytes > 12288)
}

function renderScriptRevisions() {
  const container = $('script-revisions')
  container.replaceChildren()
  if (!selectedScriptId || !scriptDetail) return
  const revisions = scriptDetail.revisions || []
  if (!revisions.length) {
    container.append(el('p', { class: 'muted small', text: 'No revisions yet. Publish a draft to create the first revision.' }))
    return
  }
  const publishedRevision = scriptDetail.published ? scriptDetail.published.revision : null
  for (const revision of revisions) {
    const label = el('div', { class: 'script-revision-label' }, [
      el('strong', { text: `Revision r${revision.revision}` + (revision.revision === publishedRevision ? ' (published)' : '') }),
      el('div', { class: 'muted small', text: `${formatAge(revision.createdAt)} · ${revision.bytes} bytes` })
    ])
    const load = el('button', { type: 'button', class: 'ghost', text: 'Load' })
    load.addEventListener('click', () => loadScriptRevision(revision.revision))
    const rollback = el('button', { type: 'button', class: 'ghost', text: 'Rollback' })
    rollback.disabled = revision.revision === publishedRevision
    rollback.addEventListener('click', () => rollbackScriptRevision(revision.revision))
    container.append(el('div', { class: 'row item script-revision-item' }, [
      label,
      el('div', { class: 'script-revision-actions' }, [load, rollback])
    ]))
  }
}

function botScriptsVisible() {
  return activePanel === 'bots' && botDetailOpen && activeBotTab === 'scripts' && !!selectedBotId
}

function attachmentURL(botId, scriptId, action) {
  const base = `/api/bots/${encodeURIComponent(botId)}/script-attachments`
  return scriptId ? `${base}/${encodeURIComponent(scriptId)}${action ? `/${action}` : ''}` : base
}

async function moveScript(botId, id, index) {
  const previous = botAttachments.map((row) => row.scriptId)
  const from = previous.indexOf(id)
  if (priorityPending.has(botId) || from < 0 || index === from || index < 0 || index >= previous.length) return
  const order = previous.slice()
  order.splice(from, 1)
  order.splice(index, 0, id)
  priorityPending.add(botId)
  updateAttachmentControls()
  showError($('bot-scripts-error'), '')
  const current = () => botScriptsVisible() && selectedBotId === botId
  try {
    await api(attachmentURL(botId), { method: 'PUT', body: JSON.stringify({ previous, order }) })
    if (current()) $('bot-scripts-status').textContent = `Priority saved. Script moved to #${index + 1}.`
  } catch (err) {
    if (current()) showError($('bot-scripts-error'), err.message)
  } finally {
    priorityPending.delete(botId)
    if (current()) {
      await loadBotScripts({ attachmentsOnly: true })
      updateAttachmentControls()
      $('bot-script-attachments').querySelector(`[data-script-attachment="${CSS.escape(id)}"] .script-grip`)?.focus({ preventScroll: true })
    }
  }
}

function scriptGrip(botId, id, name, list) {
  const grip = el('button', { type: 'button', class: 'script-grip', 'aria-label': `Reorder ${name}`,
    title: 'Drag to reorder, or use the Up and Down arrow keys' })
  grip.addEventListener('keydown', (event) => {
    if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    const index = botAttachments.findIndex((row) => row.scriptId === id)
    void moveScript(botId, id, index + (event.key === 'ArrowUp' ? -1 : 1))
  })
  grip.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !event.isPrimary || grip.disabled || attachmentDrag) return
    event.preventDefault()
    grip.focus({ preventScroll: true })
    const pointer = event.pointerId
    grip.setPointerCapture(pointer)
    const order = botAttachments.map((row) => row.scriptId)
    const from = order.indexOf(id)
    const drag = attachmentDrag = { botId, refresh: false }
    let x = event.clientX, y = event.clientY, target, index, frame
    const candidate = () => {
      target?.classList.remove('script-drop-before', 'script-drop-after')
      target = document.elementFromPoint(x, Math.min(innerHeight - 1, Math.max(0, y)))?.closest('[data-script-attachment]')
      index = from
      if (!target || !list.contains(target) || target.dataset.scriptAttachment === id) { target = null; return }
      const box = target.getBoundingClientRect()
      const after = y >= box.top + box.height / 2
      const at = order.indexOf(target.dataset.scriptAttachment)
      index = at + Number(after) - Number(at >= from)
      if (index !== from) target.classList.add(after ? 'script-drop-after' : 'script-drop-before')
    }
    const scroll = () => {
      if (!grip.isConnected || !botScriptsVisible() || selectedBotId !== botId) {
        stop({ pointerId: pointer, type: 'pointercancel' })
        return
      }
      if (y < 60) window.scrollBy(0, -10)
      else if (y > innerHeight - 60) window.scrollBy(0, 10)
      candidate()
      frame = requestAnimationFrame(scroll)
    }
    const move = (e) => { if (e.pointerId === pointer) { x = e.clientX; y = e.clientY; candidate() } }
    const stop = (e) => {
      if (e.pointerId !== pointer) return
      cancelAnimationFrame(frame)
      target?.classList.remove('script-drop-before', 'script-drop-after')
      grip.removeEventListener('pointermove', move)
      grip.removeEventListener('pointerup', stop)
      grip.removeEventListener('pointercancel', stop)
      grip.removeEventListener('lostpointercapture', stop)
      attachmentDrag = null
      const sameBot = grip.isConnected && botScriptsVisible() && selectedBotId === botId
      const unchangedOrder = botAttachments.length === order.length && botAttachments.every((row, i) => row.scriptId === order[i])
      if (drag.refresh && sameBot) renderAttachments()
      if (e.type === 'pointerup' && sameBot && unchangedOrder && index !== undefined) void moveScript(botId, id, index)
    }
    grip.addEventListener('pointermove', move)
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) grip.addEventListener(type, stop)
    frame = requestAnimationFrame(scroll)
  })
  return grip
}

function renderAttachments() {
  if (!botScriptsVisible()) return
  const botId = selectedBotId
  // Keep the captured element in the DOM until the drag ends. Fetches still
  // update the model, so the deferred render uses the latest server state.
  if (attachmentDrag?.botId === botId) { attachmentDrag.refresh = true; return }
  const list = $('bot-script-attachments')
  const menu = $('bot-script-library')
  const attach = $('bot-script-attach').querySelector('button')
  const choice = menu.value
  const entries = scriptSummaries.filter((script) => !botAttachments.some((row) => row.scriptId === script.id))
  menu.replaceChildren(el('option', { value: '', text: entries.length ? 'Choose a script' : 'No unattached scripts' }))
  for (const script of entries) menu.append(el('option', { value: script.id, text: script.name }))
  if (entries.some((script) => script.id === choice)) menu.value = choice
  menu.disabled = attach.disabled = !entries.length || attachmentBotId !== botId
  list.replaceChildren()
  if (attachmentBotId !== botId) {
    list.append(el('p', { class: 'muted small', text: 'Loading attached scripts…' }))
    return
  }
  if (!botAttachments.length) list.append(el('p', { class: 'muted small', text: 'No scripts attached to this bot.' }))
  for (const [index, row] of botAttachments.entries()) {
    const key = JSON.stringify([botId, row.scriptId])
    const grip = scriptGrip(botId, row.scriptId, row.name, list)
    const draft = attachmentDrafts.get(key)
    const trigger = el('select', { 'aria-label': `Trigger for ${row.name}` }, [
      el('option', { value: 'manual', text: 'Manual' }),
      el('option', { value: 'interval', text: 'Interval' })
    ])
    trigger.value = draft?.trigger || row.trigger
    const interval = el('input', { type: 'number', min: '100', max: '86400000', step: '1', 'aria-label': `Interval in milliseconds for ${row.name}` })
    interval.value = draft?.intervalMs ?? row.intervalMs
    const intervalLabel = el('label', null, ['Every (ms)', interval])
    const restartOnConnect = el('input', { type: 'checkbox' })
    restartOnConnect.checked = draft?.restartOnConnect ?? (row.restartOnConnect === true)
    const restartLabel = el('label', { class: 'script-repeat-on-connect' }, [restartOnConnect, 'Restart repeat when the bot connects'])
    const save = el('button', { type: 'submit', class: 'ghost', text: 'Save trigger' })
    const form = el('form', { class: 'script-trigger-settings' }, [el('label', null, ['Trigger', trigger]), intervalLabel, restartLabel, save])
    const primaryAction = row.trigger === 'manual' ? 'run' : row.active ? 'stop' : 'start'
    const primary = el('button', { type: 'button', text: row.trigger === 'manual' ? 'Run now' : row.active ? 'Stop repeat' : 'Start repeat' })
    const detach = el('button', { type: 'button', class: 'ghost', text: 'Detach' })
    const availability = el('span', { class: 'muted small' })
    const settings = () => ({
      trigger: trigger.value,
      intervalMs: trigger.value === 'interval' ? interval.valueAsNumber : row.intervalMs,
      restartOnConnect: trigger.value === 'interval' && restartOnConnect.checked
    })
    const update = () => {
      const pending = attachmentPending.has(key)
      trigger.disabled = interval.disabled = pending || row.active
      intervalLabel.hidden = restartLabel.hidden = trigger.value !== 'interval'
      interval.required = trigger.value === 'interval'
      restartOnConnect.disabled = pending
      const next = settings()
      const triggerEdited = next.trigger !== row.trigger || next.intervalMs !== row.intervalMs
      const edited = triggerEdited || next.restartOnConnect !== (row.restartOnConnect === true)
      save.disabled = pending || (row.active && triggerEdited) || !edited
      const bot = selectedBot()
      const active = scriptRuns.find((run) => run.botId === botId && (run.status === 'running' || run.reserved))
      const activeRank = active ? botAttachments.findIndex((item) => item.scriptId === active.scriptId) : -1
      const blocked = active && (active.reserved || (activeRank >= 0 && index >= activeRank))
      grip.disabled = priorityPending.has(botId) || botAttachments.length < 2
      primary.disabled = pending || (!row.active && (edited || !row.publishedRevision || bot?.status !== 'online' || (primaryAction === 'run' && blocked)))
      detach.disabled = pending
      availability.textContent = !row.publishedRevision ? 'Publish in the library before running.' : bot?.status !== 'online' ? 'Bot must be online to start.' : ''
    }
    const onEdit = () => {
      attachmentDrafts.set(key, { trigger: trigger.value, intervalMs: interval.value, restartOnConnect: restartOnConnect.checked })
      update()
    }
    trigger.addEventListener('change', onEdit)
    interval.addEventListener('input', onEdit)
    restartOnConnect.addEventListener('change', onEdit)
    form.addEventListener('submit', (event) => {
      event.preventDefault()
      if (!form.reportValidity()) return
      mutateAttachment(botId, row.scriptId, 'PUT', null, settings(), update)
    })
    primary.addEventListener('click', () => mutateAttachment(botId, row.scriptId, 'POST', primaryAction, {}, update))
    detach.addEventListener('click', () => mutateAttachment(botId, row.scriptId, 'DELETE', null, {}, update))
    update()
    const wrapper = el('article', { class: 'script-attachment', 'data-script-attachment': row.scriptId }, [
      el('div', { class: 'script-rank-header' }, [grip, el('div', null, [
        el('strong', { class: 'script-attachment-name', text: row.name }),
        el('div', { class: 'muted small', text: [row.publishedRevision ? `Published r${row.publishedRevision}` : 'Not yet published',
          row.trigger === 'manual' ? 'Manual trigger' : `Every ${row.intervalMs} ms`, row.trigger === 'interval' ? (row.active ? 'Repeating' : 'Stopped') : null].filter(Boolean).join(' · ') })
      ]), el('span', { class: index === 0 ? 'script-rank script-rank-first' : 'script-rank', text: `#${index + 1}` })]),
      form,
      el('div', { class: 'script-attachment-actions' }, [primary, detach]),
      availability,
      scriptTriggerView.list(botId, row)
    ])
    wrapper.updateControls = update
    list.append(wrapper)
  }
}

function updateAttachmentControls() {
  if (botScriptsVisible()) for (const node of $('bot-script-attachments').children) node.updateControls?.()
}

async function mutateAttachment(botId, scriptId, method, action, body, update) {
  const key = JSON.stringify([botId, scriptId])
  if (attachmentPending.has(key)) return
  attachmentPending.add(key)
  update?.()
  showError($('bot-scripts-error'), '')
  try {
    const data = await api(attachmentURL(botId, scriptId, action), { method, body: JSON.stringify(body) })
    if (method === 'PUT' || method === 'DELETE') attachmentDrafts.delete(key)
    if (selectedBotId !== botId || !botScriptsVisible()) return
    if (data.run) {
      if (!scriptRuns.some((run) => run.id === data.run.id && run.status !== 'running')) upsertScriptRun(data.run)
      await loadScriptRun(data.runId)
    } else {
      $('bot-scripts-status').textContent = method === 'DELETE' ? 'Script detached.' : action === 'start' ? 'Repeat started.' : action === 'stop' ? 'Repeat stopped.' : 'Attachment saved.'
      await loadBotScripts({ attachmentsOnly: true })
    }
  } catch (err) {
    if (selectedBotId === botId && botScriptsVisible()) showError($('bot-scripts-error'), err.message)
  } finally {
    attachmentPending.delete(key)
    updateAttachmentControls()
  }
}

async function loadBotScripts({ attachmentsOnly = false } = {}) {
  if (!botScriptsVisible()) return
  const botId = selectedBotId
  const currentBot = () => botScriptsVisible() && selectedBotId === botId
  const attachmentVersion = ++attachmentLoadRevision
  const loadAttachments = api(attachmentURL(botId)).then((data) => {
    if (!currentBot() || attachmentLoadRevision !== attachmentVersion) return
    const next = data.attachments || []
    const changed = attachmentBotId !== botId || JSON.stringify(botAttachments) !== JSON.stringify(next)
    attachmentBotId = botId
    botAttachments = next
    if (changed) renderAttachments()
  }).catch((err) => {
    if (currentBot() && attachmentLoadRevision === attachmentVersion) showError($('bot-scripts-error'), err.message)
  })
  if (attachmentsOnly) return loadAttachments

  // An SSE attachment update invalidates older attachment reads only. It must
  // not discard the full view's library or run-history refresh for this bot.
  const catalogVersion = ++botScriptCatalogRevision
  const loadCatalog = Promise.all([api('/api/scripts'), api('/api/runs')]).then(async ([library, history]) => {
    if (!currentBot() || botScriptCatalogRevision !== catalogVersion) return
    scriptSummaries = library.scripts || []
    $('nav-script-count').textContent = scriptSummaries.length
    const latest = new Map((history.runs || []).map((run) => [run.id, run]))
    // Retain newer stream events already received while the list was loading.
    for (const run of scriptRuns) {
      const saved = latest.get(run.id)
      if (saved?.status === 'running' && run.status !== 'running') latest.set(run.id, run)
      if (!saved && run.startedAt >= Date.now() - 5000) latest.set(run.id, run)
    }
    scriptRuns = [...latest.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, 50)
    renderAttachments()
    await selectLatestBotRun()
  }).catch((err) => {
    if (currentBot() && botScriptCatalogRevision === catalogVersion) showError($('bot-scripts-error'), err.message)
  })
  await Promise.all([loadAttachments, loadCatalog])
}

$('bot-script-attach').addEventListener('submit', async (event) => {
  event.preventDefault()
  const id = $('bot-script-library').value
  if (!id || !botScriptsVisible()) return
  const button = event.currentTarget.querySelector('button')
  button.disabled = true
  try { await mutateAttachment(selectedBotId, id, 'PUT', null, { trigger: 'manual', intervalMs: 500 }) }
  finally { if (button.isConnected) button.disabled = $('bot-script-library').disabled }
})

function renderScriptLogs() {
  const output = $('script-log-output')
  output.hidden = !selectedRun
  output.textContent = selectedRunLogs.join('\n')
  output.scrollTop = output.scrollHeight
}

function renderScriptRuns() {
  if (!botScriptsVisible()) return
  const list = $('script-run-list')
  list.replaceChildren()
  const cancel = $('script-cancel')
  cancel.disabled = !(selectedRun && selectedRun.botId === selectedBotId && selectedRun.status === 'running')
  cancel.hidden = cancel.disabled
  const runs = scriptRuns
    .filter((run) => run.botId === selectedBotId)
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, 20)
  for (const run of runs) {
    const open = el('button', {
      type: 'button',
      class: 'script-run-open' + (run.id === selectedRunId ? ' selected' : ''),
      'aria-label': 'Open run ' + run.id
    }, [
      el('strong', { text: `Run ${run.id.slice(0, 8)}${run.id === selectedRunId ? ' (selected)' : ''}` }),
      el('div', {
        class: 'muted small',
        text: `${run.status}${run.reserved ? ' · settling' : ''} · r${run.revision} · ${scriptSummaries.find((script) => script.id === run.scriptId)?.name || 'Script'} · ${formatAge(run.startedAt)}`
      }),
      ...(run.error ? [el('div', { class: 'error small', text: `${run.error.code}: ${run.error.message}` })] : [])
    ])
    open.addEventListener('click', () => loadScriptRun(run.id))
    const row = el('div', { class: 'item script-run-item' }, [open])
    if (run.status === 'running') {
      const stop = el('button', { type: 'button', class: 'danger', text: 'Cancel' })
      stop.addEventListener('click', () => cancelScriptRun(run.id))
      row.append(stop)
    }
    list.append(row)
  }
  const status = $('script-run-status')
  if (selectedRun && selectedRun.botId === selectedBotId) {
    let text = `Run ${selectedRun.id.slice(0, 8)} · ${selectedRun.status} · revision r${selectedRun.revision} · ${scriptBotName(selectedRun.botId)}`
    if (selectedRun.reserved) text += ' · waiting for cancelled action to settle (bot reserved)'
    if (selectedRun.error) text += ` · ${selectedRun.error.code}: ${selectedRun.error.message}`
    status.textContent = text
  } else {
    status.textContent = runs.length ? 'Select a run for details.' : 'No script runs for this bot yet.'
  }
  renderScriptLogs()
}

function applyScriptDetail(data, resetEditor) {
  scriptDetail = data
  if (resetEditor || !scriptDraftDirty) {
    const source = data.draft.source
    const input = $('script-source')
    if (resetEditor || input.value !== source) input.value = source
    scriptEditorBaseVersion = data.draft.version
    scriptDraftDirty = false
  }
  renderScriptEditorChrome()
  renderScriptRevisions()
}

async function selectLatestBotRun() {
  if (!botScriptsVisible()) return
  const runs = scriptRuns
    .filter((run) => run.botId === selectedBotId)
    .sort((a, b) => b.startedAt - a.startedAt)
  if (selectedRunId && runs.some((run) => run.id === selectedRunId)) {
    const meta = runs.find((run) => run.id === selectedRunId)
    if (selectedRun && selectedRun.id === selectedRunId) selectedRun = { ...selectedRun, ...meta }
    renderScriptRuns()
    return
  }
  if (runs.length) {
    await loadScriptRun(runs[0].id)
    return
  }
  selectedRunId = null
  selectedRun = null
  selectedRunLogs = []
  scriptRunLoadRevision += 1
  renderScriptRuns()
}

async function loadScriptRun(runId, quiet = false) {
  if (!runId || !botScriptsVisible()) return
  const botId = selectedBotId
  const revision = ++scriptRunLoadRevision
  selectedRunId = runId
  if (!quiet) showError($('script-run-error'), '')
  try {
    const data = await api('/api/runs/' + encodeURIComponent(runId))
    if (revision !== scriptRunLoadRevision || selectedRunId !== runId || selectedBotId !== botId || !botScriptsVisible() || data.run.botId !== botId) return
    selectedRun = data.run
    selectedRunLogs = Array.isArray(data.run.logs) ? [...data.run.logs] : []
    const meta = { ...data.run }
    delete meta.logs
    upsertScriptRun(meta)
    renderScriptRuns()
  } catch (err) {
    if (revision !== scriptRunLoadRevision || selectedRunId !== runId) return
    if (!quiet) showError($('script-run-error'), err.message)
  }
}

async function refreshScriptsList() {
  const listData = await api('/api/scripts')
  scriptSummaries = listData.scripts || []
  if (selectedScriptId && scriptDetail) {
    const summary = scriptSummaries.find((script) => script.id === selectedScriptId)
    if (summary) scriptDetail.script = summary
  }
  renderScriptsList()
}

async function openScript(id) {
  if (!id) return
  if (id === selectedScriptId && scriptDetail) return
  if (scriptDraftDirty && selectedScriptId && !confirm('Discard unsaved draft changes?')) return
  selectedScriptId = id
  scriptDetail = null
  scriptEditorBaseVersion = 0
  scriptDraftDirty = false
  const detailRevision = ++scriptDetailLoadRevision
  showError($('scripts-error'), '')
  showError($('script-editor-error'), '')
  showError($('script-revision-error'), '')
  $('script-editor-status').textContent = ''
  renderScriptsList()
  renderScriptEditorChrome()
  try {
    const data = await api('/api/scripts/' + encodeURIComponent(id))
    if (detailRevision !== scriptDetailLoadRevision || selectedScriptId !== id) return
    applyScriptDetail(data, true)
  } catch (err) {
    if (detailRevision !== scriptDetailLoadRevision || selectedScriptId !== id) return
    showError($('scripts-error'), err.message)
  }
}

async function loadScriptsPanel() {
  try {
    await refreshScriptsList()
    if (!selectedScriptId && scriptSummaries.length) {
      await openScript(scriptSummaries[0].id)
    } else if (selectedScriptId && !scriptDetail) {
      await openScript(selectedScriptId)
    } else if (selectedScriptId && scriptDetail) {
      renderScriptEditorChrome()
      renderScriptRevisions()
    } else {
      renderScriptEditorChrome()
    }
  } catch (err) {
    if (err.status === 401) return showLogin()
    showError($('scripts-error'), err.message)
  }
}

async function saveScriptDraft() {
  const id = selectedScriptId
  if (!id || !scriptDetail) return
  showError($('script-editor-error'), '')
  $('script-editor-status').textContent = ''
  const source = $('script-source').value
  const selection = scriptDetailLoadRevision
  try {
    const data = await api('/api/scripts/' + encodeURIComponent(id) + '/draft', {
      method: 'PUT',
      body: JSON.stringify({ baseVersion: scriptEditorBaseVersion, source })
    })
    if (id !== selectedScriptId || selection !== scriptDetailLoadRevision) return
    scriptEditorBaseVersion = data.version
    scriptDetail.draft = { version: data.version, source, updatedAt: data.updatedAt }
    const summary = scriptSummaries.find((script) => script.id === id)
    if (summary) {
      summary.draftVersion = data.version
      summary.updatedAt = data.updatedAt
    }
    scriptDraftDirty = $('script-source').value !== source
    renderScriptsList()
    renderScriptEditorChrome()
    $('script-editor-status').textContent = scriptDraftDirty ?
      `Draft saved as v${data.version}. Newer edits are not saved.` : `Draft saved as v${data.version}.`
  } catch (err) {
    if (id !== selectedScriptId || selection !== scriptDetailLoadRevision) return
    showError($('script-editor-error'), err.status === 409 ?
      'Draft changed in another tab. Reload the script before saving again.' : err.message)
  }
}

async function publishScriptDraft() {
  const id = selectedScriptId
  if (!id || !scriptDetail || scriptDraftDirty) return
  showError($('script-editor-error'), '')
  $('script-editor-status').textContent = ''
  try {
    await api('/api/scripts/' + encodeURIComponent(id) + '/publish', {
      method: 'POST',
      body: JSON.stringify({
        draftVersion: scriptEditorBaseVersion,
        basePublished: scriptDetail.published ? scriptDetail.published.revision : 0
      })
    })
    if (id !== selectedScriptId) return
    const detail = await api('/api/scripts/' + encodeURIComponent(id))
    if (id !== selectedScriptId) return
    applyScriptDetail(detail, false)
    await refreshScriptsList()
    $('script-editor-status').textContent = `Published revision r${detail.published.revision}. Active runs keep their revision.`
  } catch (err) {
    if (id !== selectedScriptId) return
    showError($('script-editor-error'), err.status === 409 ?
      'Draft or published revision changed in another tab. Reload before publishing.' : err.message)
  }
}

async function reloadScriptDraft() {
  const id = selectedScriptId
  if (!id) return
  if (scriptDraftDirty && !confirm('Discard unsaved draft changes and reload?')) return
  showError($('script-editor-error'), '')
  $('script-editor-status').textContent = ''
  try {
    const data = await api('/api/scripts/' + encodeURIComponent(id))
    if (id !== selectedScriptId) return
    applyScriptDetail(data, true)
    $('script-editor-status').textContent = 'Draft reloaded.'
  } catch (err) {
    if (id !== selectedScriptId) return
    showError($('script-editor-error'), err.message)
  }
}

async function loadScriptRevision(revisionNumber) {
  const id = selectedScriptId
  if (!id) return
  showError($('script-revision-error'), '')
  try {
    const data = await api('/api/scripts/' + encodeURIComponent(id) + '/revisions/' + revisionNumber)
    if (id !== selectedScriptId) return
    $('script-source').value = data.revision.source
    scriptDraftDirty = true
    $('script-editor-status').textContent = `Loaded revision r${revisionNumber} into the editor. Save draft to keep it.`
    renderScriptEditorChrome()
  } catch (err) {
    if (id !== selectedScriptId) return
    showError($('script-revision-error'), err.message)
  }
}

async function rollbackScriptRevision(revisionNumber) {
  const id = selectedScriptId
  if (!id || !scriptDetail) return
  showError($('script-revision-error'), '')
  $('script-editor-status').textContent = ''
  try {
    await api('/api/scripts/' + encodeURIComponent(id) + '/rollback', {
      method: 'POST',
      body: JSON.stringify({
        revision: revisionNumber,
        basePublished: scriptDetail.published ? scriptDetail.published.revision : 0
      })
    })
    if (id !== selectedScriptId) return
    const detail = await api('/api/scripts/' + encodeURIComponent(id))
    if (id !== selectedScriptId) return
    applyScriptDetail(detail, false)
    await refreshScriptsList()
    $('script-editor-status').textContent = `Published revision r${revisionNumber} rolled back. The next run uses r${revisionNumber}.`
  } catch (err) {
    if (id !== selectedScriptId) return
    showError($('script-revision-error'), err.status === 409 ?
      'Published revision changed in another tab. Reload the script before rolling back.' : err.message)
  }
}

async function cancelScriptRun(runId) {
  const id = runId || (selectedRun && selectedRun.status === 'running' ? selectedRun.id : null)
  if (!id) return
  showError($('script-run-error'), '')
  try {
    const data = await api('/api/runs/' + encodeURIComponent(id) + '/cancel', { method: 'POST', body: '{}' })
    const meta = { ...data.run }
    delete meta.logs
    upsertScriptRun(meta)
    if (selectedRunId === id && selectedRun) selectedRun = { ...selectedRun, ...meta }
    renderScriptRuns()
  } catch (err) {
    showError($('script-run-error'), err.message)
  }
}

$('script-create-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  showError($('scripts-error'), '')
  try {
    const data = await api('/api/scripts', {
      method: 'POST',
      body: JSON.stringify({ name: $('script-name').value })
    })
    $('script-name').value = ''
    await refreshScriptsList()
    await openScript(data.script.id)
  } catch (err) {
    showError($('scripts-error'), err.message)
  }
})

$('script-source').addEventListener('input', () => {
  scriptDraftDirty = true
  $('script-editor-status').textContent = ''
  renderScriptEditorChrome()
})

$('script-save').addEventListener('click', saveScriptDraft)
$('script-publish').addEventListener('click', publishScriptDraft)
$('script-reload').addEventListener('click', reloadScriptDraft)
$('script-cancel').addEventListener('click', () => cancelScriptRun())
$('script-source').addEventListener('keydown', (event) => {
  if (event.key !== 'Tab') return
  event.preventDefault()
  const input = event.target
  const start = input.selectionStart
  const end = input.selectionEnd
  input.setRangeText('  ', start, end, 'end')
  scriptDraftDirty = true
  $('script-editor-status').textContent = ''
  renderScriptEditorChrome()
})

// ---- boot ------------------------------------------------------------------

showPanel(activePanel)
checkSession()
setInterval(refreshInBackground, 5000)
