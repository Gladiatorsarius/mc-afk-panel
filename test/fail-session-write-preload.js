'use strict'

// Fault injection for session persistence tests: create the marker file to make
// the next revocation write fail, without disturbing login or session activity.
const fs = require('fs')
const path = require('path')

const marker = process.env.PANEL_TEST_FAIL_SESSION_WRITE
if (marker) {
  const writeFileSync = fs.writeFileSync
  const isRevocationWrite = (file, data) => {
    if (!path.basename(String(file)).startsWith('sessions.json')) return false
    try {
      const sessions = JSON.parse(String(data)).sessions
      return sessions && typeof sessions === 'object' && Object.keys(sessions).length === 0
    } catch {
      return false
    }
  }

  fs.writeFileSync = function (file, data, ...args) {
    if (fs.existsSync(marker) && isRevocationWrite(file, data)) {
      throw new Error('injected session persistence failure')
    }
    return writeFileSync.call(this, file, data, ...args)
  }
}
