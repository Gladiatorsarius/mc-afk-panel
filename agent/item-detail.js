'use strict'

const MAX_ITEMS = 200
const MAX_FIELD = 8000

// Keep a diagnostic field readable over the socket: a custom item can carry an
// NBT blob far larger than anything a person wants to read.
function bounded(value, limit = MAX_FIELD) {
  let json
  try {
    json = JSON.stringify(value)
  } catch {
    return '[unserialisable]'
  }
  if (json === undefined) return undefined
  return json.length > limit ? json.slice(0, limit) : value
}

// Everything a custom item really carries, as Mineflayer received it. The panel's
// inventory summary keeps only name, count and enchants, which cannot say why the
// game shows a tooltip the panel does not.
function describeItem(item) {
  if (!item || typeof item.name !== 'string' || !item.name) return null
  const out = { name: item.name, count: item.count }
  if (typeof item.displayName === 'string' && item.displayName) out.displayName = item.displayName
  if (typeof item.customName === 'string' && item.customName) out.customName = item.customName
  if (Array.isArray(item.lore) && item.lore.length) out.lore = bounded(item.lore)
  if (Array.isArray(item.customLore) && item.customLore.length) out.customLore = bounded(item.customLore)
  if (Array.isArray(item.enchants) && item.enchants.length) out.enchants = item.enchants
  if (item.customModelData !== undefined) out.customModelData = bounded(item.customModelData)
  if (item.components && typeof item.components === 'object') out.components = bounded(item.components)
  if (item.nbt && typeof item.nbt === 'object') out.nbt = bounded(item.nbt)
  return out
}

// The player inventory plus whatever container is open, by window and slot, so a
// reported slot number can be matched to the item a person is looking at.
function collectItems(client, limit = MAX_ITEMS) {
  const windows = []
  const player = client && client.inventory
  if (player && Array.isArray(player.slots)) windows.push({ id: 0, slots: player.slots })
  const current = client && client.currentWindow
  if (current && current.id > 0 && Array.isArray(current.slots)) windows.push({ id: current.id, slots: current.slots })
  const items = []
  for (const win of windows) {
    for (let slot = 0; slot < win.slots.length; slot++) {
      const described = describeItem(win.slots[slot])
      if (!described) continue
      items.push({ window: win.id, slot, ...described })
      if (items.length >= limit) return { count: items.length, items, truncated: true }
    }
  }
  return { count: items.length, items, truncated: false }
}

module.exports = { describeItem, collectItems, MAX_ITEMS }
