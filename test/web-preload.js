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

if (process.env.PANEL_TEST_PUSH) {
  const { response } = require('express')
  const json = response.json
  response.json = function (body) {
    if (this.req.method === 'PUT' && this.req.url === '/api/push' &&
        this.req.headers['x-test-lose-push-enrollment-reply'] && body.enabled === true) {
      // Close after the handler saved the registration, before the browser sees a reply.
      return this.destroy()
    }
    return json.call(this, body)
  }

  const push = require('../agent/push')
  const { createPushStore } = push
  push.createPushStore = (dir) => createPushStore(dir, {
    async send(subscription, payload) {
      fs.appendFileSync(process.env.PANEL_TEST_PUSH, JSON.stringify({ endpoint: subscription.endpoint, payload: JSON.parse(payload) }) + '\n')
    }
  })
}
