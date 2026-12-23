'use strict'

const http = require('node:http')
const MAX_STATE_BYTES = 2 * 1024 * 1024

function readProductionState(socketPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ socketPath, path: '/state', signal: AbortSignal.timeout(4000) }, (res) => {
      if (res.statusCode !== 200) return req.destroy(new Error('invalid response'))
      const chunks = []
      let bytes = 0
      res.on('data', (chunk) => {
        bytes += chunk.length
        if (bytes > MAX_STATE_BYTES) req.destroy(new Error('oversized response'))
        else chunks.push(chunk)
      })
      res.on('end', () => {
        try {
          const { bots, servers } = JSON.parse(Buffer.concat(chunks))
          if (!Array.isArray(bots) || bots.some((row) => !row || typeof row.accountId !== 'string') ||
              !Array.isArray(servers) || servers.some((row) => !row || typeof row.probeActive !== 'boolean')) {
            throw new Error('invalid response')
          }
          resolve({ bots, servers })
        } catch (err) { reject(err) }
      })
      res.on('error', reject)
    })
    req.on('error', reject)
  })
}

function qaAccountGuard(socketPath) {
  if (!socketPath) return undefined
  return async (accountId) => {
    let state
    try { state = await readProductionState(socketPath) } catch {
      throw new Error('QA connection blocked: production bot state could not be verified')
    }
    if (state.servers.some((server) => {
      if (!server.probeActive) return false
      const probeAccount = server.versionCheck?.lastRun?.accountId
      return typeof probeAccount !== 'string' || !probeAccount || probeAccount === accountId
    })) throw new Error('QA connection blocked: a production version check may be using this account')
    const matching = state.bots.filter((row) => row.accountId === accountId)
    if (!matching.length) throw new Error('QA connection blocked: no saved production bot matches this account')
    if (matching.some((row) => row.status !== 'offline' || row.desiredState !== 'stopped' || (row.retryAt !== null && row.retryAt !== 0))) {
      throw new Error('QA connection blocked: production bots on this account must be offline and stopped without a retry')
    }
  }
}

module.exports = { qaAccountGuard }
