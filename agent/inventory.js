'use strict'

const VERSION = '1.21.8'
const PLAYER_SLOTS = 46
const MAIN_FIRST = 9
const MAIN_END = 45

const ID = /^[a-z0-9_]{1,64}$/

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
  // Damage taken and the maximum let the panel warn before a tool breaks.
  if (Number.isSafeInteger(item.maxDurability) && item.maxDurability > 0) {
    const used = Number.isSafeInteger(item.durabilityUsed) ? item.durabilityUsed : 0
    summary.durability = { used: Math.max(0, Math.min(item.maxDurability, used)), max: item.maxDurability }
  }
  return summary
}

// Mineflayer sends changes to the active menu's player region while a menu is
// open. Merge only those 36 player slots, never the container or cursor. Keep
// those updates when the menu closes rather than reverting to window 0's copy.
function watchPlayerInventory(bot, onReset = () => {}) {
  let slots = null
  let inventory = null
  let menu = null

  function playerUpdate(index, _old, item) {
    if (index >= 0 && index < PLAYER_SLOTS) slots[index] = item
  }

  function menuUpdate(index, _old, item) {
    if (menu && menu === bot.currentWindow && index >= menu.inventoryStart && index < menu.inventoryEnd) {
      slots[MAIN_FIRST + index - menu.inventoryStart] = item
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
    if (inventory) inventory.removeListener('updateSlot', playerUpdate)
    inventory = null
    slots = null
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
  })

  return function snapshot() {
    if (bot.version !== VERSION) return { status: 'unsupported' }
    if (!slots) return { status: 'loading' }
    const selected = bot.quickBarSlot
    return {
      status: 'ready',
      selectedHotbar: Number.isInteger(selected) && selected >= 0 && selected < 9 ? selected : null,
      slots: slots.map(itemSummary)
    }
  }
}

module.exports = { VERSION, PLAYER_SLOTS, MAIN_FIRST, MAIN_END, watchPlayerInventory }
