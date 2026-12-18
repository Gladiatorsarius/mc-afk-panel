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

const passwordMarker = process.env.PANEL_TEST_FAIL_PASSWORD_WRITE
if (passwordMarker) {
  const renameSync = fs.renameSync
  fs.renameSync = function (from, to) {
    if (path.basename(to) === 'password.json' && fs.existsSync(passwordMarker)) {
      throw new Error('injected credential commit failure')
    }
    return renameSync.call(this, from, to)
  }
}

const syncMarker = process.env.PANEL_TEST_FAIL_CREDENTIAL_DIRECTORY_SYNC
if (syncMarker) {
  const fsyncSync = fs.fsyncSync
  fs.fsyncSync = function (fd) {
    if (fs.existsSync(syncMarker) && fs.fstatSync(fd).isDirectory()) {
      throw new Error('injected credential directory sync failure')
    }
    return fsyncSync.call(this, fd)
  }
}

if (process.env.PANEL_TEST_FAIL_PASSWORD_WATCH) {
  fs.watch = function () { throw new Error('injected password watcher failure') }
}
