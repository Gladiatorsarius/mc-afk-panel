'use strict'

const assert = require('node:assert')
const { authAttemptMatches, authCodeExpired, saveReplyMatches, versionChoices, versionPinAvailable } = require('../web/public/ui-state')

function main() {
  const active = { accountId: 'account-a', attemptId: 'attempt-1' }
  assert.equal(authAttemptMatches(active, 'account-a', 'attempt-1'), true)
  assert.equal(authAttemptMatches(active, 'account-b', 'attempt-1'), false, 'another account captured the attempt')
  assert.equal(authAttemptMatches(active, 'account-a', 'attempt-2'), false, 'a stale attempt captured the code')
  assert.equal(authAttemptMatches({ accountId: 'account-a', attemptId: null }, 'account-a', 'attempt-1'), false)

  const now = 1000
  assert.equal(authCodeExpired({ expiresAt: now + 1 }, now), false)
  assert.equal(authCodeExpired({ expiresAt: now }, now), true)
  assert.equal(authCodeExpired({ expiresAt: now - 1 }, now), true)
  assert.equal(authCodeExpired({}, now), true, 'a code without an expiry must not be copyable')

  const save = { botId: 'bot-a', editRevision: 4 }
  assert.equal(saveReplyMatches(save, 'bot-a', 4), true)
  assert.equal(saveReplyMatches(save, 'bot-b', 4), false, 'a save reply crossed bots')
  assert.equal(saveReplyMatches(save, 'bot-a', 5), false, 'a late save reply cleared newer edits')

  const server = { versionCheck: { acceptedVersions: ['1.20', '1.20.4'] } }
  assert.deepEqual(versionChoices(server), ['1.20', '1.20.4'])
  assert.deepEqual(versionChoices(null), [])
  assert.equal(versionPinAvailable(null, server), true)
  assert.equal(versionPinAvailable('1.20', server), true)
  assert.equal(versionPinAvailable('1.20.1', server), false)
  assert.equal(versionPinAvailable('1.20', { versionCheck: { acceptedVersions: ['1.20.4'] } }), false)

  console.log('ui state tests passed; attempts, expiry, save revisions and version choices are scoped')
}

main()
