'use strict'

function authAttemptMatches(active, accountId, attemptId) {
  return !!active && active.accountId === accountId && !!attemptId && active.attemptId === attemptId
}

function authCodeExpired(code, now = Date.now()) {
  return !code || !Number.isFinite(code.expiresAt) || code.expiresAt <= now
}

function saveReplyMatches(save, selectedBotId, editRevision) {
  return !!save && save.botId === selectedBotId && save.editRevision === editRevision
}

if (typeof module === 'object' && module.exports) {
  module.exports = { authAttemptMatches, authCodeExpired, saveReplyMatches }
}
