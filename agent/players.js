'use strict'

// Player watch: who the server has online, who is near the bot, and whether
// the players Gladi asked about came or went. Pure functions over a plain
// snapshot so the panel, the tests and the webhook agree on one shape.

const DEFAULTS = { radius: 16, watch: [] }

function normalizeWatch(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : []
  const seen = new Set()
  const names = []
  for (const entry of list) {
    const name = String(entry == null ? '' : entry).trim()
    if (!name || name.length > 32) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    names.push(name)
  }
  return names.slice(0, 50)
}

function distance(a, b) {
  if (!a || !b) return null
  const values = [a.x, a.y, a.z, b.x, b.y, b.z]
  if (!values.every((value) => Number.isFinite(value))) return null
  const dx = a.x - b.x
  const dy = a.y - b.y
  const dz = a.z - b.z
  return Math.round(Math.sqrt(dx * dx + dy * dy + dz * dz) * 10) / 10
}

function evaluate(snapshot, options = {}) {
  const radius = Number.isFinite(options.radius) ? options.radius : DEFAULTS.radius
  const watch = normalizeWatch(options.watch === undefined ? DEFAULTS.watch : options.watch)
  const status = typeof snapshot?.status === 'string' ? snapshot.status : 'unknown'
  const watched = watch.map((name) => ({ name, online: false, distance: null }))
  if (status !== 'ready' || !Array.isArray(snapshot.players)) {
    return { status, radius, online: [], nearby: [], nearest: null, watched }
  }
  const self = snapshot.self || null
  const selfName = typeof snapshot.selfName === 'string' ? snapshot.selfName.toLowerCase() : null
  const online = snapshot.players
    .filter((entry) => entry && typeof entry.name === 'string' && entry.name.length > 0)
    .filter((entry) => entry.name.toLowerCase() !== selfName)
    .map((entry) => ({
      name: entry.name,
      ping: Number.isFinite(entry.ping) ? Math.round(entry.ping) : null,
      distance: distance(self, entry)
    }))
    .sort((a, b) => {
      if (a.distance === null && b.distance === null) return a.name.localeCompare(b.name)
      if (a.distance === null) return 1
      if (b.distance === null) return -1
      return a.distance - b.distance
    })
  const nearby = online.filter((entry) => entry.distance !== null && entry.distance <= radius)
  const nearest = online.find((entry) => entry.distance !== null) || null
  const byName = new Map(online.map((entry) => [entry.name.toLowerCase(), entry]))
  const watchedNow = watch.map((name) => {
    const hit = byName.get(name.toLowerCase()) || null
    return { name: hit ? hit.name : name, online: !!hit, distance: hit ? hit.distance : null }
  })
  return { status, radius, online, nearby, nearest, watched: watchedNow }
}

// Watched players joining or leaving, and anyone crossing the radius. The
// first evaluation only sets a baseline so connecting does not fire a burst.
function transitions(previous, next) {
  const events = []
  if (!previous || next.status !== 'ready') return events
  const before = new Map((previous.watched || []).map((entry) => [entry.name.toLowerCase(), entry]))
  for (const entry of next.watched) {
    const was = before.get(entry.name.toLowerCase())
    if (!was) continue
    if (entry.online && !was.online) events.push({ event: 'playerJoined', detail: { name: entry.name } })
    if (!entry.online && was.online) events.push({ event: 'playerLeft', detail: { name: entry.name } })
  }
  const nearBefore = new Set((previous.nearby || []).map((entry) => entry.name.toLowerCase()))
  const nearNow = new Set(next.nearby.map((entry) => entry.name.toLowerCase()))
  for (const entry of next.nearby) {
    if (nearBefore.has(entry.name.toLowerCase())) continue
    events.push({ event: 'playerNear', detail: { name: entry.name, distance: entry.distance } })
  }
  for (const entry of previous.nearby || []) {
    if (nearNow.has(entry.name.toLowerCase())) continue
    events.push({ event: 'playerFar', detail: { name: entry.name } })
  }
  return events
}

module.exports = { DEFAULTS, distance, evaluate, normalizeWatch, transitions }
