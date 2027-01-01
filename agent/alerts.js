'use strict'

const { MAIN_FIRST, MAIN_END } = require('./inventory')

const DEFAULTS = { lowDurabilityRatio: 0.15, minFreeSlots: 1 }

function freeMainSlots(slots) {
  let free = 0
  for (let index = MAIN_FIRST; index < MAIN_END; index++) if (!slots[index]) free++
  return free
}

// Mineflayer reports damage taken, not remaining durability.
function durabilityPercent(entry) {
  const durability = entry?.durability
  if (!durability) return null
  const { used, max } = durability
  if (!Number.isSafeInteger(max) || max <= 0) return null
  const remaining = Math.max(0, max - (Number.isSafeInteger(used) ? used : 0))
  return Math.round((remaining / max) * 100)
}

function evaluate(snapshot, options = {}) {
  const lowDurabilityRatio = Number.isFinite(options.lowDurabilityRatio) ? options.lowDurabilityRatio : DEFAULTS.lowDurabilityRatio
  const minFreeSlots = Number.isSafeInteger(options.minFreeSlots) ? options.minFreeSlots : DEFAULTS.minFreeSlots
  const status = typeof snapshot?.status === 'string' ? snapshot.status : 'unknown'
  if (status !== 'ready' || !Array.isArray(snapshot.slots)) {
    return { status, inventoryFull: false, freeSlots: null, lowDurability: [] }
  }
  const freeSlots = freeMainSlots(snapshot.slots)
  const threshold = Math.round(lowDurabilityRatio * 100)
  const lowDurability = []
  snapshot.slots.forEach((entry, slot) => {
    if (!entry) return
    const percent = durabilityPercent(entry)
    if (percent === null || percent > threshold) return
    lowDurability.push({ slot, name: entry.customName || entry.name, id: entry.id || null, percent })
  })
  return { status, inventoryFull: freeSlots < minFreeSlots, freeSlots, lowDurability }
}

// Alerts fire when a condition starts, not on every inventory tick.
function transitions(previous, next) {
  const events = []
  if (next.inventoryFull && !previous?.inventoryFull) {
    events.push({ event: 'inventoryFull', detail: { freeSlots: next.freeSlots } })
  }
  if (!next.inventoryFull && previous?.inventoryFull) {
    events.push({ event: 'inventorySpace', detail: { freeSlots: next.freeSlots } })
  }
  const known = new Set((previous?.lowDurability || []).map((entry) => `${entry.slot}:${entry.name}`))
  for (const entry of next.lowDurability) {
    const key = `${entry.slot}:${entry.name}`
    if (known.has(key)) continue
    events.push({ event: 'lowDurability', detail: { name: entry.name, id: entry.id, percent: entry.percent } })
  }
  return events
}

module.exports = { DEFAULTS, durabilityPercent, evaluate, transitions }
