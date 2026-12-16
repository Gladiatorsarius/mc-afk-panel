'use strict'

// Record only upstream agent headers so tests can prove the browser cookie is not forwarded.
const fs = require('fs')
const http = require('http')

const logFile = process.env.PANEL_TEST_HEADERS
const request = http.request

http.request = function (options, ...args) {
  if (options && options.socketPath && logFile) {
    fs.appendFileSync(logFile, JSON.stringify({ path: options.path, headers: options.headers }) + '\n')
  }
  return request.call(http, options, ...args)
}
