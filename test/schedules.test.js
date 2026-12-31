'use strict'

const assert = require('node:assert/strict')
const { Schedules, config, edge } = require('../agent/schedules')

const ms = Date.parse
const base = { action: 'start', repeat: 'once', date: '2026-03-29', time: '02:30', zone: 'Europe/Berlin' }
const utc = (date, time, action = 'start', extra = {}) => ({ date, time, action, zone: 'UTC', repeat: 'once', ...extra })

function first(fields, since) {
  return edge(config(fields), ms(since), 1)
}

assert.deepEqual(first(base, '2026-03-28T00:00Z'), { at: ms('2026-03-29T01:00Z'), action: 'start' })
const fold = { ...base, date: '2026-10-25' }
assert.deepEqual(first(fold, '2026-10-24T00:00Z'), { at: ms('2026-10-25T00:30Z'), action: 'start' })
assert.equal(first(fold, '2026-10-25T00:30Z'), null, 'do not run in the second fold')
assert.deepEqual(first({ ...base, repeat: 'daily' }, '2026-03-29T01:00Z'), { at: ms('2026-03-30T00:30Z'), action: 'start' })
const winter = { ...base, repeat: 'weekly', date: '2026-10-22', time: '15:00' }
assert.equal(first(winter, '2026-10-22T13:00Z').at, ms('2026-10-29T14:00Z'))
assert.equal(first(winter, '2036-12-01T00:00Z').at, ms('2036-12-04T14:00Z'))

const collapsed = { ...base, action: 'window', endTime: '02:45' }
assert.equal(first(collapsed, '2026-03-28T00:00Z'), null)
assert.equal(first({ ...collapsed, repeat: 'daily' }, '2026-03-28T04:00Z').at, ms('2026-03-30T00:30Z'))
const overnight = utc('2026-03-28', '22:00', 'window', { endTime: '03:00', repeat: 'weekly' })
assert.deepEqual(first(overnight, '2026-03-28T22:01Z'), { at: ms('2026-03-29T03:00Z'), action: 'stop' })
assert.deepEqual(edge(config(overnight), ms('2026-03-29T01:00Z'), -1), { at: ms('2026-03-28T22:00Z'), action: 'start' })
const nonHourGap = { ...base, date: '2026-10-04', time: '02:10', zone: 'Australia/Lord_Howe' }
assert.equal(first(nonHourGap, '2026-10-03T00:00Z').at, ms('2026-10-03T15:30Z'))
const skippedDay = { ...base, date: '2011-12-30', time: '14:00', zone: 'Pacific/Apia' }
assert.equal(first(skippedDay, '2011-12-29T00:00Z').at, ms('2011-12-30T10:00Z'))

for (const bad of [null, [], { ...base, repeat: ['once'] }, { ...base, repeat: '__proto__' },
  { ...base, date: '2026-02-29' }, { ...base, date: '2026-12-31T12:00' }, { ...base, time: '24:00' },
  { ...base, zone: '+01:00' }, { ...base, zone: 'Mars/Olympus' }, { ...base, action: 'window', endTime: base.time },
  { ...base, action: 'commands', commands: ['/ok\n/no'] }, { ...base, action: 'commands', commands: ['/ok\x00'] },
  { ...base, action: 'commands', commands: Array(11).fill('/hi') },
  { ...base, action: 'commands', commands: ['x'.repeat(257)] }]) {
  assert.throws(() => config(bad))
}
assert.deepEqual(config({ ...base, action: 'commands', commands: ['  /hi  '], enabled: false }).commands, ['/hi'])

const NOW = ms('2026-03-28T20:59Z')
function setup(initial, pauseCommands = false) {
  const state = initial || { bots: [{ id: 'bot', desiredState: 'stopped' }] }
  const bot = state.bots[0]
  const effects = []
  let disk = structuredClone(state)
  let fail = false
  let readOnly = false
  let completions = 0
  const instance = new Schedules({
    state,
    pauseCommands,
    readOnly: () => readOnly,
    changed: () => {},
    completed: () => { completions++ },
    log: () => {},
    saveNow() {
      if (fail) return { committed: false }
      disk = structuredClone(state)
      return { committed: true }
    },
    prepare(target, action, commands) {
      const desiredState = action === 'start' ? 'running' : action === 'stop' ? 'stopped' : undefined
      return {
        message: 'reserved',
        desiredState,
        run() {
          assert.equal(disk.bots[0].desiredState, target.desiredState)
          assert.ok(disk.bots[0].schedules.some((job) => job.last && job.last.message === 'reserved'))
          effects.push({ action, commands })
          return { message: 'dispatched', completed: true }
        }
      }
    }
  })
  return {
    instance, bot, state, effects, disk: () => disk, setFail: (value) => { fail = value },
    setReadOnly: () => { readOnly = true }, completions: () => completions,
    list() { return instance.list(bot) },
    edit(method, body, id, at = NOW) { instance.edit(bot, method, id, body, at) },
    tick(when) { instance.tick(ms(when)) }
  }
}

{
  const s = setup()
  const commands = utc('2026-03-28', '21:00', 'commands', { commands: ['/one', '/two'] })
  s.edit('POST', commands)
  const id = s.list()[0].id
  const backup = setup(structuredClone(s.disk()), true)
  backup.tick('2026-03-28T21:00Z')
  assert.equal(backup.list()[0].enabled, false, 'backup recovery pauses command jobs')
  assert.deepEqual(backup.effects, [])
  s.setFail(true)
  assert.throws(() => s.edit('PATCH', { enabled: false }, id), { status: 500 })
  assert.equal(s.list()[0].enabled, true, 'failed edit rolled back')
  s.tick('2026-03-28T21:00Z')
  assert.deepEqual(s.effects, [], 'no commands issued before committing delivery reservation')
  s.setFail(false)
  s.tick('2026-03-28T21:00:20Z')
  assert.deepEqual(s.effects, [], 'storage failures are retried with backoff')
  s.tick('2026-03-28T21:00:35Z')
  assert.deepEqual(s.effects, [{ action: 'commands', commands: ['/one', '/two'] }])
  assert.equal(s.completions(), 1)
  assert.equal(s.list()[0].next, null)
  assert.equal(s.list()[0].last.message, 'dispatched')
  const restarted = setup(s.disk())
  restarted.tick('2026-03-28T21:00:40Z')
  restarted.tick('2026-03-28T20:59Z')
  restarted.tick('2026-03-28T21:00Z')
  assert.deepEqual(restarted.effects, [], 'restart or clock rollback does not replay the consumed occurrence')
  restarted.edit('PUT', commands, id, ms('2026-03-28T21:01Z'))
  assert.equal(restarted.list()[0].next, null, 'editing a completed job does not rearm it')
  restarted.edit('DELETE', {}, id)
  assert.deepEqual(restarted.list(), [])
}

{
  const s = setup()
  s.edit('POST', overnight)
  const id = s.list()[0].id
  assert.throws(() => s.edit('POST', overnight), /one active/)
  s.tick('2026-03-28T23:15Z')
  assert.equal(s.bot.desiredState, 'running')
  assert.equal(s.disk().bots[0].desiredState, 'running')
  assert.equal(s.list()[0].next.action, 'stop')
  const afterEnd = setup(s.disk())
  afterEnd.tick('2026-03-29T11:00Z')
  assert.deepEqual(afterEnd.effects, [{ action: 'stop', commands: undefined }])
  assert.equal(afterEnd.bot.desiredState, 'stopped')
  assert.equal(afterEnd.list()[0].next.at, ms('2026-04-04T22:00Z'))
  const missedBoth = setup()
  missedBoth.edit('POST', overnight)
  missedBoth.tick('2026-03-29T11:00Z')
  assert.deepEqual(missedBoth.effects.map(({ action }) => action), ['stop'])
  s.edit('PATCH', { enabled: false }, id, ms('2026-03-28T23:15Z'))
  assert.equal(s.bot.desiredState, 'running', 'pausing a window does not stop the bot')
  s.edit('PATCH', { enabled: true }, id, ms('2026-03-29T00:00Z'))
  assert.equal(s.list()[0].next.at, ms('2026-04-04T22:00Z'), 'resuming does not arm a stop for an unstarted window')
}

{
  const s = setup()
  s.edit('POST', utc('2026-03-28', '21:00'))
  s.tick('2036-10-28T00:00Z')
  assert.match(s.list()[0].last.message, /missed/i)
  assert.deepEqual(s.effects, [])
  assert.equal(s.completions(), 0)
  const repeats = utc('2026-03-28', '21:00', 'start', { repeat: 'daily' })
  for (let n = 0; n < 11; n++) s.edit('POST', repeats)
  assert.throws(() => s.edit('POST', repeats), /at most 12/)
  s.setReadOnly()
  s.tick('2026-03-29T21:00Z')
  assert.deepEqual(s.effects, [])
  assert.throws(() => s.edit('POST', repeats), { status: 409 })
}

{
  const s = setup()
  const time = '21:00'
  s.edit('POST', utc('2026-03-28', time, 'stop'))
  s.edit('POST', utc('2026-03-28', time, 'commands', { commands: ['/same-time'] }))
  s.edit('POST', utc('2026-03-28', time, 'start'))
  s.tick('2026-03-28T21:00Z')
  assert.deepEqual(s.effects.map(({ action }) => action), ['start', 'commands', 'stop'])
  assert.equal(s.bot.desiredState, 'stopped')
}

{
  const s = setup()
  const commands = utc('2026-03-29', '08:00', 'commands', { commands: ['/one'], repeat: 'daily' })
  s.edit('POST', commands)
  s.tick('2026-03-29T08:00Z')
  const id = s.list()[0].id
  s.edit('PUT', { ...commands, commands: ['/changed content'] }, id, ms('2026-03-29T07:59Z'))
  s.tick('2026-03-29T08:00Z')
  assert.equal(s.effects.length, 1, 'edit after rewind does not replay a consumed occurrence')
  const changed = { ...commands, time: '08:15', commands: ['/new time'] }
  s.edit('PUT', changed, id, ms('2026-03-29T07:59Z'))
  assert.equal(s.list()[0].next.at, ms('2026-03-29T08:15Z'), 'a changed clock time after the watermark still runs')
  s.edit('PUT', commands, id, ms('2026-03-29T07:59Z'))
  s.tick('2026-03-29T08:00Z')
  assert.equal(s.effects.length, 1, 'changing the time and back does not drop the watermark')
  const reopened = setup(s.disk())
  reopened.tick('2026-03-29T08:00Z')
  assert.equal(reopened.effects.length, 0, 'rewound edit and restart cannot replay a consumed occurrence')
  reopened.tick('2026-03-30T08:00Z')
  assert.equal(reopened.effects.length, 1, 'the next actual occurrence still runs')
}

{
  const s = setup()
  const future = { ...overnight, date: '2026-04-04' }
  s.edit('POST', future)
  s.edit('PUT', overnight, s.list()[0].id, ms('2026-03-28T21:00Z'))
  assert.equal(s.list()[0].next.at, ms('2026-03-28T22:00Z'), 'editing an unstarted window earlier is not blocked by its old future cursor')
  s.tick('2026-03-28T22:00Z')
  s.edit('PUT', overnight, s.list()[0].id, ms('2026-03-28T23:00Z'))
  assert.equal(s.list()[0].next.action, 'stop', 'saving an unchanged window does not drop its pending stop')
}

console.log('calendar schedules: time zones, clock gaps/folds, dispatch, missed jobs, storage and restart tests passed')
