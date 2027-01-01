'use strict'

const { randomBytes } = require('node:crypto')

const VERSION = '1.21.8'
const PLAYER_SLOTS = 46
const MAIN_FIRST = 9
const MAIN_END = 45
// A click that the server never answers (an empty crafting-grid click sends no
// slot update) must not hold the request open, and a click that answers late
// must not leave the bot looking busy forever.
const CLICK_CONFIRM_MS = 2500
const CLICK_HOLD_MS = 15000
const TOKEN = /^[a-f0-9]{24}:\d{1,16}$/

const ID = /^[a-z0-9_]{1,64}$/

// One view per live client: the token the panel clicks with, and the counter
// that retires it whenever the inventory moves.
const views = new WeakMap()

function itemSummary(item) {
  if (!item || !Number.isSafeInteger(item.count) || item.count < 1) return null
  const name = item.displayName || item.name
  if (typeof name !== 'string' || !name) return null
  const summary = { name: name.slice(0, 100), count: item.count }
  // The registry id lets the panel show the real item icon; the display name
  // alone cannot be mapped back to a texture.
  if (typeof item.name === 'string' && ID.test(item.name)) summary.id = item.name
  const enchants = Array.isArray(item.enchants)
    ? item.enchants
      .filter(entry => entry && typeof entry.name === 'string' && ID.test(entry.name) && Number.isInteger(entry.lvl) && entry.lvl > 0)
      .slice(0, 12)
      .map(entry => ({ name: entry.name, lvl: entry.lvl }))
    : []
  if (enchants.length) summary.enchants = enchants
  if (typeof item.customName === 'string' && item.customName) summary.customName = item.customName.slice(0, 100)
  return summary
}

function sameItem(a, b) {
  return !!a && !!b && a.type === b.type && a.metadata === b.metadata &&
    String(a.nbt ?? '') === String(b.nbt ?? '')
}

// Mineflayer sends changes to the active menu's player region while a menu is
// open. Merge only those 36 player slots, never the container or cursor. Keep
// those updates when the menu closes rather than reverting to window 0's copy.
function watchPlayerInventory(bot, onReset = () => {}) {
  let slots = null
  let inventory = null
  let menu = null
  let revision = 0
  const id = randomBytes(12).toString('hex')

  function invalidate() {
    revision += 1
  }

  function playerUpdate(index, _old, item) {
    if (index >= 0 && index < PLAYER_SLOTS) {
      slots[index] = item
      invalidate()
    }
  }

  function menuUpdate(index, _old, item) {
    if (menu && menu === bot.currentWindow && index >= menu.inventoryStart && index < menu.inventoryEnd) {
      slots[MAIN_FIRST + index - menu.inventoryStart] = item
      invalidate()
    }
  }

  function unwatchMenu() {
    if (menu) menu.removeListener('updateSlot', menuUpdate)
    menu = null
  }

  function watchMenu(window) {
    if (!slots || window !== bot.currentWindow) return
    unwatchMenu()
    if (window?.id > 0 && Number.isInteger(window.inventoryStart) && window.inventoryStart > 0 &&
        window.inventoryEnd - window.inventoryStart === MAIN_END - MAIN_FIRST &&
        window.slots.length === window.inventoryEnd) {
      menu = window
      for (let index = menu.inventoryStart; index < menu.inventoryEnd; index++) {
        menuUpdate(index, null, menu.slots[index])
      }
      menu.on('updateSlot', menuUpdate)
    }
  }

  function reset() {
    unwatchMenu()
    if (inventory) {
      inventory.removeListener('updateSlot', playerUpdate)
      inventory.selectedItem = null
    }
    inventory = null
    slots = null
    invalidate()
  }

  function clearForSync() {
    const hadInventory = !!slots
    reset()
    if (hadInventory) onReset()
  }

  bot.on('login', clearForSync)
  bot.on('death', clearForSync)
  // A dimension transfer can retain inventory without resending window 0.
  // Invalidate the former menu but keep the player state unless death or a
  // new login has explicitly cleared it.
  bot.on('respawn', unwatchMenu)
  bot.on('windowOpen', watchMenu)
  bot.on('windowClose', (window) => { if (window === menu) unwatchMenu() })
  bot.on('end', reset)
  bot.on('setWindowItems:0', () => {
    if (bot.version !== VERSION || inventory || bot.inventory?.slots.length !== PLAYER_SLOTS) return
    inventory = bot.inventory
    slots = inventory.slots.slice()
    inventory.on('updateSlot', playerUpdate)
    invalidate()
  })

  // 1.21.8's cursor packet carries no window id, so it belongs to the window
  // the player is looking at: the player inventory unless a server menu is
  // open, whose own view tracks that cursor. Mineflayer ignores the packet.
  bot.once('inject_allowed', () => {
    let Item
    try {
      Item = require('prismarine-item')(bot.registry)
    } catch {
      return
    }
    bot._client.on('set_cursor_item', ({ contents }) => {
      if (bot.currentWindow || !inventory) return
      inventory.selectedItem = Item.fromNotch(contents)
      invalidate()
    })
  })

  function token() {
    if (bot.version !== VERSION || !slots) return null
    return `${id}:${revision}`
  }

  function snapshot() {
    if (bot.version !== VERSION) return { status: 'unsupported' }
    if (!slots) return { status: 'loading' }
    const selected = bot.quickBarSlot
    return {
      status: 'ready',
      token: `${id}:${revision}`,
      selectedHotbar: Number.isInteger(selected) && selected >= 0 && selected < 9 ? selected : null,
      cursor: itemSummary(inventory?.selectedItem),
      slots: slots.map(itemSummary)
    }
  }

  views.set(bot, { token, invalidate, snapshot })
  return snapshot
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Shared gate for every inventory action: the bot must be online on 1.21.8,
// no server menu may be open, nothing else may be using the bot, and the click
// must be bound to the inventory state the panel was looking at.
function admit(client, runtime, token) {
  const view = client ? views.get(client) : null
  if (!view || client.version !== VERSION) return { error: 'Inventory controls are available on Java 1.21.8.' }
  if (client.currentWindow) return { error: 'A server menu is open. Move items in the Server menu tab instead.' }
  if (runtime.scriptRun || runtime.scriptReservation || runtime.manualMenuClick === client || runtime.manualInventoryClick === client) {
    return { error: 'The bot is busy with a script or another click. Try again when it finishes.' }
  }
  if (token !== view.token()) return { error: 'The inventory changed. Check the current slots and click again.' }
  return { view }
}

async function dispatch(runtime, client, view, slot, button, options) {
  // Consume this view before dispatch so a repeated or concurrent request
  // cannot send a second click from the same state.
  view.invalidate()
  runtime.manualInventoryClick = client
  let released = false
  let failure = null
  const release = () => {
    if (released) return
    released = true
    clearTimeout(timer)
    if (runtime.manualInventoryClick === client) runtime.manualInventoryClick = null
  }
  const timer = setTimeout(release, Number.isFinite(options.holdMs) ? options.holdMs : CLICK_HOLD_MS)
  if (timer.unref) timer.unref()
  let click
  try {
    click = client.clickWindow(slot, button, 0).catch((err) => {
      failure = err
    })
  } catch (err) {
    release()
    return { status: 502, error: 'The click could not be sent. Check the inventory before trying again.' }
  }
  click.then(release)
  await Promise.race([click, delay(Number.isFinite(options.confirmMs) ? options.confirmMs : CLICK_CONFIRM_MS)])
  if (failure) return { status: 502, error: 'The click could not be sent. Check the inventory before trying again.' }
  return { status: 200 }
}

// One left or right click in the player inventory: pick a stack up onto the
// cursor, then place, swap or merge it in the next slot. The server owns the
// result; this only forwards the click the vanilla client would send.
async function clickInventorySlot(runtime, body, options = {}) {
  const { token, slot, button = 0 } = body || {}
  if (!Number.isInteger(slot) || slot < 0 || slot >= PLAYER_SLOTS) {
    return { status: 400, error: 'A slot between 1 and 46 is required.' }
  }
  if (typeof token !== 'string' || !TOKEN.test(token)) {
    return { status: 400, error: 'A current inventory token is required.' }
  }
  if (button !== 0 && button !== 1) {
    return { status: 400, error: 'Only a left or right click can be sent.' }
  }
  const client = runtime.status === 'online' ? runtime.bot : null
  if (!client) return { status: 409, error: 'The bot is offline. Start it to change its inventory.' }
  const admitted = admit(client, runtime, token)
  if (admitted.error) return { status: 409, error: admitted.error }
  return dispatch(runtime, client, admitted.view, slot, button, options)
}

// Vanilla returns a carried stack to the inventory when the screen closes. The
// panel never closes the bot's screen, so an item left on the cursor would sit
// outside the inventory and stay invisible to scripts. Put it back instead.
async function returnInventoryCursor(runtime, body, options = {}) {
  const { token } = body || {}
  if (typeof token !== 'string' || !TOKEN.test(token)) {
    return { status: 400, error: 'A current inventory token is required.' }
  }
  const client = runtime.status === 'online' ? runtime.bot : null
  if (!client) return { status: 409, error: 'The bot is offline. Start it to change its inventory.' }
  const admitted = admit(client, runtime, token)
  if (admitted.error) return { status: 409, error: admitted.error }
  const inventory = client.inventory
  const cursor = inventory?.selectedItem
  if (!cursor) return { status: 409, error: 'Nothing is held.' }
  const slots = inventory.slots
  let target = null
  for (let index = MAIN_FIRST; index < MAIN_END; index++) {
    const stack = slots[index]
    if (!stack || !sameItem(stack, cursor)) continue
    if (stack.count < (cursor.stackSize ?? 64)) {
      target = index
      break
    }
  }
  if (target === null) {
    for (let index = MAIN_FIRST; index < MAIN_END; index++) {
      if (!slots[index]) {
        target = index
        break
      }
    }
  }
  if (target === null) {
    return { status: 409, error: 'There is no room in the inventory to put the held item back.' }
  }
  return dispatch(runtime, client, admitted.view, target, 0, options)
}

module.exports = { VERSION, watchPlayerInventory, clickInventorySlot, returnInventoryCursor }
