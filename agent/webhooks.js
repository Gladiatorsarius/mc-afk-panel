'use strict'

const http = require('http')
const https = require('https')

function validateUrl(value) {
  const url = new URL(String(value || ''))
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('webhook URL must use http or https')
  return url
}

function send(value, payload, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let url
    try {
      url = validateUrl(value)
    } catch (err) {
      reject(err)
      return
    }
    const body = JSON.stringify(payload)
    const transport = url.protocol === 'https:' ? https : http
    const request = transport.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      timeout: timeoutMs
    }, (response) => {
      response.resume()
      response.on('end', () => {
        if (response.statusCode < 200 || response.statusCode >= 300) {
          reject(new Error(`webhook returned HTTP ${response.statusCode}`))
        } else {
          resolve()
        }
      })
    })
    request.on('timeout', () => request.destroy(new Error('webhook timed out')))
    request.on('error', reject)
    request.end(body)
  })
}

module.exports = { send, validateUrl }
