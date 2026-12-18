'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')
const { promisify } = require('node:util')

const PARAMS = { N: 32768, r: 8, p: 1, keylen: 32 }
const hashAsync = promisify(crypto.scrypt)

function hashOptions({ N, r, p }) {
  return { N, r, p, maxmem: 128 * 1024 * 1024 }
}

function matchesHash(actual, params) {
  const expected = Buffer.from(params.hash, 'hex')
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
}

function verifyPassword(password, params) {
  if (!params) return false
  try {
    return matchesHash(crypto.scryptSync(password, Buffer.from(params.salt, 'hex'), params.keylen, hashOptions(params)), params)
  } catch {
    return false
  }
}

async function verifyPasswordAsync(password, params) {
  const actual = await hashAsync(password, Buffer.from(params.salt, 'hex'), params.keylen, hashOptions(params))
  return matchesHash(actual, params)
}

async function newCredentials(password) {
  const salt = crypto.randomBytes(32)
  const hash = await hashAsync(password, salt, PARAMS.keylen, hashOptions(PARAMS))
  return {
    algorithm: 'scrypt',
    ...PARAMS,
    salt: salt.toString('hex'),
    hash: hash.toString('hex'),
    sessionSecret: crypto.randomBytes(32).toString('hex')
  }
}

function stamp(file) {
  const stat = fs.statSync(file, { bigint: true })
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

function createCredentialStore(dir) {
  const file = path.join(dir, 'password.json')
  const legacySecret = path.join(dir, 'session-secret')
  let cached = null

  function read() {
    try {
      const currentStamp = stamp(file)
      if (cached && currentStamp === cached.stamp && (!cached.legacyStamp || cached.legacyStamp === stamp(legacySecret))) return cached
      const password = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (password.algorithm !== 'scrypt' || !password.hash || !password.salt) return null
      let secret = password.sessionSecret
      let legacyStamp = null
      if (!Object.hasOwn(password, 'sessionSecret')) {
        legacyStamp = stamp(legacySecret)
        secret = fs.readFileSync(legacySecret, 'utf8').trim()
      }
      if (typeof secret !== 'string' || !/^[a-f0-9]{64}$/.test(secret)) return null
      cached = { password, secret, stamp: currentStamp, legacyStamp }
      return cached
    } catch {
      return null
    }
  }

  // Keep the advisory lock on the inherited file description after flock exits.
  // The kernel releases it on close or process exit; never unlink the lock file.
  function commit(next, expected) {
    const lock = fs.openSync(path.join(dir, 'password.lock'), 'a', 0o600)
    let dirFd
    let committed = false
    try {
      const result = spawnSync('flock', ['-n', '-E', '75', '3'], {
        stdio: ['ignore', 'ignore', 'ignore', lock], timeout: 1000
      })
      if (result.status === 75) return null
      if (result.error || result.status !== 0) throw new Error('unable to acquire password lock')
      if (expected && read() !== expected) return null
      dirFd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY)
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`
      try {
        fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', {
          flag: 'wx', mode: 0o600, flush: true
        })
        fs.renameSync(tmp, file)
        committed = true
      } catch (err) {
        try { fs.unlinkSync(tmp) } catch {}
        throw err
      }
      try {
        fs.fsyncSync(dirFd)
        return { durable: true }
      } catch {
        // Rename already changed the live key; only durability across a crash is uncertain.
        return { durable: false }
      }
    } finally {
      for (const fd of [dirFd, lock]) {
        if (fd === undefined) continue
        try { fs.closeSync(fd) } catch {
          console.error(committed ? 'credential file close failed after commit' : 'credential file close failed')
        }
      }
    }
  }

  return { read, commit }
}

module.exports = { createCredentialStore, newCredentials, verifyPassword, verifyPasswordAsync }
