'use strict'

const assert = require('node:assert')
const { DEFAULTS, distance, evaluate, normalizeWatch, transitions } = require('../agent/players')

const self = { x: 0, y: 64, z: 0 }
const snapshot = (players, status = 'ready') => ({ status, selfName: 'Bot1', self, players })

// Watch list parsing: strings, arrays, duplicates, blanks, junk.
assert.deepEqual(normalizeWatch(' Gladi , SuppeKreuz ,,gladi '), ['Gladi', 'SuppeKreuz'])
assert.deepEqual(normalizeWatch(['a', 'b']), ['a', 'b'])
assert.deepEqual(normalizeWatch(undefined), [])
assert.deepEqual(normalizeWatch('x'.repeat(40)), [])

assert.equal(distance(self, { x: 3, y: 68, z: 0 }), 5)
assert.equal(distance(self, { x: 1, y: 2 }), null)
assert.equal(distance(null, { x: 1, y: 2, z: 3 }), null)

// Offline or loading: nothing known, watch entries reported as offline.
const off = evaluate({ status: 'loading' }, { watch: 'Gladi' })
assert.equal(off.status, 'loading')
assert.deepEqual(off.online, [])
assert.deepEqual(off.watched, [{ name: 'Gladi', online: false, distance: null }])

// Online list drops the bot itself, keeps players without an entity (no
// distance) last, and sorts the rest by distance.
const ready = evaluate(snapshot([
  { name: 'Bot1', ping: 20 },
  { name: 'Far', ping: 40, x: 200, y: 64, z: 0 },
  { name: 'Near', ping: 30, x: 4, y: 64, z: 3 },
  { name: 'Ghost', ping: 90 }
]), { radius: 16, watch: 'near, Ghost, Absent' })
assert.deepEqual(ready.online.map((entry) => entry.name), ['Near', 'Far', 'Ghost'])
assert.equal(ready.online[0].distance, 5)
assert.equal(ready.online[2].distance, null)
assert.deepEqual(ready.nearby.map((entry) => entry.name), ['Near'])
assert.equal(ready.nearest.name, 'Near')
assert.deepEqual(ready.watched, [
  { name: 'Near', online: true, distance: 5 },
  { name: 'Ghost', online: true, distance: null },
  { name: 'Absent', online: false, distance: null }
])

// Radius is respected and configurable.
assert.deepEqual(evaluate(snapshot([{ name: 'Far', x: 20, y: 64, z: 0 }]), { radius: 16 }).nearby, [])
assert.equal(evaluate(snapshot([{ name: 'Far', x: 20, y: 64, z: 0 }]), { radius: 32 }).nearby.length, 1)

// First evaluation is a baseline: no events on connect.
assert.deepEqual(transitions(null, ready), [])

// Watched player joins and leaves.
const base = evaluate(snapshot([{ name: 'Gladi', ping: 10 }]), { watch: 'Gladi, Suppe' })
const joined = evaluate(snapshot([{ name: 'Gladi', ping: 10 }, { name: 'Suppe', ping: 10 }]), { watch: 'Gladi, Suppe' })
assert.deepEqual(transitions(base, joined).map((entry) => entry.event), ['playerJoined'])
assert.deepEqual(transitions(base, joined)[0].detail, { name: 'Suppe' })
assert.deepEqual(transitions(joined, base).map((entry) => entry.event), ['playerLeft'])

// Proximity fires for any player crossing the radius, once.
const away = evaluate(snapshot([{ name: 'Gladi', x: 100, y: 64, z: 0 }]), { radius: 16 })
const close = evaluate(snapshot([{ name: 'Gladi', x: 2, y: 64, z: 0 }]), { radius: 16 })
assert.deepEqual(transitions(away, close), [{ event: 'playerNear', detail: { name: 'Gladi', distance: 2 } }])
assert.deepEqual(transitions(close, close), [])
assert.deepEqual(transitions(close, away), [{ event: 'playerFar', detail: { name: 'Gladi' } }])

// Unknown player names are not tracked, and a disconnected bot stays quiet.
assert.deepEqual(transitions(base, evaluate(snapshot([{ name: 'Gladi' }], 'offline'), { watch: 'Gladi' })), [])
assert.equal(DEFAULTS.radius, 16)
assert.deepEqual(DEFAULTS.watch, [])

console.log('player watch tests passed; watch list, distance, proximity and join/leave transitions')
