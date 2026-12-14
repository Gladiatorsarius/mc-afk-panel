'use strict'

const assert = require('node:assert')
const auth = require('../agent/auth')

async function main() {
  const accountId = 'queue-test-' + Date.now()
  const events = []
  let releaseFirst
  const gate = new Promise((resolve) => { releaseFirst = resolve })

  const first = auth.runExclusive(accountId, async () => {
    events.push('first:start')
    await gate
    events.push('first:end')
  })
  const second = auth.runExclusive(accountId, async () => {
    events.push('second:start')
    throw new Error('expected failure')
  })
  const third = auth.runExclusive(accountId, async () => {
    events.push('third:start')
    return 42
  })

  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(events, ['first:start'])
  releaseFirst()
  await first
  await assert.rejects(second, /expected failure/)
  assert.equal(await third, 42)
  assert.deepEqual(events, ['first:start', 'first:end', 'second:start', 'third:start'])

  console.log('auth queue tests passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
