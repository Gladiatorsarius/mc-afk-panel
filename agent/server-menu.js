'use strict'

const { randomBytes } = require('node:crypto')
const chat = require('prismarine-chat')
const item = require('prismarine-item')

const VERSION = '1.21.8'
const CONTAINERS = /^(?:minecraft:generic_(?:9x[1-6]|3x3)|minecraft:hopper|minecraft:shulker_box)$/
const menus = new WeakMap()

function text(read, maxLength) {
  try {
    return read().replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, maxLength)
  } catch {
    // Malformed server text should not prevent use of the rest of the menu.
    return ''
  }
}

const ITEM_ID = /^[a-z0-9_]{1,64}$/

function describeItem(ItemChat, stack) {
  if (!stack) return null
  const component = (value) => text(() => ItemChat.fromNotch(value).toString(), 96)
  const customName = component(stack.customName || stack.componentMap?.get('item_name')?.data)
  const name = customName || text(() => stack.displayName, 96) || 'Unknown item'
  const lines = stack.customLore
  const lore = Array.isArray(lines) ? lines.slice(0, 3).map(component).filter(Boolean) : []
  const item = { name, count: stack.count, lore }
  // The registry id is what lets the panel draw the real item icon.
  if (typeof stack.name === 'string' && ITEM_ID.test(stack.name)) item.id = stack.name
  const enchants = Array.isArray(stack.enchants)
    ? stack.enchants
      .filter(entry => entry && typeof entry.name === 'string' && ITEM_ID.test(entry.name) && Number.isInteger(entry.lvl) && entry.lvl > 0)
      .slice(0, 12)
      .map(entry => ({ name: entry.name, lvl: entry.lvl }))
    : []
  if (enchants.length) item.enchants = enchants
  return item
}

function watchServerMenu(client, version) {
  if (version !== VERSION) return
  const state = { current: null }
  let bufferedCursor = null
  let Item
  menus.set(client, state)

  function clear() {
    const menu = state.current
    if (!menu) return
    menu.window.removeListener('updateSlot', menu.invalidate)
    state.current = null
  }

  client.on('windowOpen', (window) => {
    // Mineflayer emits this after initial slot sync. Ignore a delayed event for
    // a window that closed or was replaced while waiting for its contents.
    if (window !== client.currentWindow) return
    clear()
    if (bufferedCursor?.windowId === window.id) {
      window.selectedItem = Item.fromNotch(bufferedCursor.contents)
      bufferedCursor = null
    }
    if (!CONTAINERS.test(window.type)) return
    const menu = {
      window,
      id: randomBytes(12).toString('hex'),
      revision: 0,
      busy: false,
      payload: null,
      invalidate() {
        menu.revision += 1
        menu.payload = null
      }
    }
    state.current = menu
    window.on('updateSlot', menu.invalidate)
  })
  client.on('windowClose', clear)
  function reset() {
    bufferedCursor = null
    clear()
  }

  client.on('death', reset)
  client.on('respawn', reset)
  client.on('login', reset)
  client.once('end', reset)
  client.once('inject_allowed', () => {
    Item = item(client.registry)
    state.Chat = chat(client.registry)
    // Mineflayer buffers early contents until open_window, but it only
    // applies the slots from that buffer, not its carried item. Capture it
    // before Mineflayer can emit windowOpen from its own packet handler.
    client._client.prependListener('window_items', ({ windowId, carriedItem }) => {
      if (windowId === 0) return
      if (windowId !== client.currentWindow?.id) {
        bufferedCursor = { windowId, contents: carriedItem }
      } else if (bufferedCursor?.windowId === windowId) {
        // The newer contents packet applies its own carried item normally.
        bufferedCursor = null
      }
    })
    // 1.21.8 cursor corrections have no window ID. A correction can arrive
    // while either packet order is still waiting for windowOpen. A later
    // full contents packet, if any, supersedes the correction.
    client._client.on('set_cursor_item', ({ contents }) => {
      if (bufferedCursor) bufferedCursor.contents = contents
      if (client.currentWindow) client.currentWindow.selectedItem = Item.fromNotch(contents)
      currentMenu(client)?.invalidate()
    })
  })
}

function currentMenu(client) {
  const menu = menus.get(client)?.current
  return menu && menu.window === client.currentWindow ? menu : null
}

function tokenFor(menu) {
  return `${menu.id}:${menu.revision}`
}

function readServerMenu(runtime) {
  const client = runtime.status === 'online' ? runtime.bot : null
  if (!client) return { status: 'offline' }
  const state = menus.get(client)
  if (!state) return { status: 'unsupported-version' }
  const menu = currentMenu(client)
  if (!menu) {
    const unsupported = client.currentWindow && !CONTAINERS.test(client.currentWindow.type)
    return { status: unsupported ? 'unsupported-window' : 'closed' }
  }
  const { window } = menu
  if (!menu.payload) {
    const describe = (stack) => describeItem(state.Chat, stack)
    menu.payload = {
      status: 'ready',
      token: tokenFor(menu),
      title: text(() => window.title.toString(), 120) || 'Server menu',
      containerSlots: window.inventoryStart,
      columns: window.type === 'minecraft:generic_3x3' ? 3 : window.type === 'minecraft:hopper' ? 5 : 9,
      slots: window.slots.slice(0, window.inventoryEnd).map(describe),
      cursor: describe(window.selectedItem)
    }
  }
  return menu.payload
}

async function clickServerMenu(runtime, body) {
  const { token, slot } = body || {}
  if (!Number.isInteger(slot) || slot < 0 || slot >= 90 || typeof token !== 'string' || !/^[a-f0-9]{24}:\d{1,16}$/.test(token)) {
    return { status: 400, error: 'A menu token and non-negative slot index are required.' }
  }
  const client = runtime.status === 'online' ? runtime.bot : null
  if (runtime.scriptRun || runtime.scriptReservation || (client && runtime.manualMenuClick === client)) {
    return { status: 409, error: 'The bot is busy with a script or menu click. Try again after it finishes.' }
  }
  const menu = currentMenu(client)
  if (!menu || menu.busy || token !== tokenFor(menu)) {
    return { status: 409, error: 'The menu changed. Check the current slots and tap again.' }
  }
  if (slot >= menu.window.inventoryEnd) return { status: 400, error: 'That slot is outside this menu.' }

  // Consume this view before dispatch. A repeated or concurrent request using
  // the same view cannot forward another click, even when the slot is empty.
  runtime.manualMenuClick = client
  menu.busy = true
  menu.invalidate()
  try {
    await client.clickWindow(slot, 0, 0)
    return { status: 200 }
  } catch {
    return { status: 502, error: 'Could not confirm that the click was sent. Check the menu before trying again.' }
  } finally {
    if (runtime.manualMenuClick === client) runtime.manualMenuClick = null
    menu.busy = false
  }
}

async function closeServerMenu(runtime) {
  const client = runtime.status === 'online' ? runtime.bot : null
  if (!client) return { status: 409, error: 'The bot is offline. There is no menu to close.' }
  const menu = currentMenu(client)
  if (!menu) return { status: 409, error: 'No server menu is open.' }
  if (runtime.scriptRun || runtime.scriptReservation || (client && runtime.manualMenuClick === client)) {
    return { status: 409, error: 'The bot is busy with a script or menu click. Try again after it finishes.' }
  }
  if (menu.busy) return { status: 409, error: 'The menu changed. Check the current slots and try again.' }
  // Same guard as a click: one menu action at a time, and this view is used up.
  runtime.manualMenuClick = client
  menu.busy = true
  menu.invalidate()
  try {
    client.closeWindow(menu.window)
    return { status: 200 }
  } catch {
    return { status: 502, error: 'Could not close the menu. Check the panel and try again.' }
  } finally {
    if (runtime.manualMenuClick === client) runtime.manualMenuClick = null
    menu.busy = false
  }
}

module.exports = { VERSION, watchServerMenu, readServerMenu, clickServerMenu, closeServerMenu }
