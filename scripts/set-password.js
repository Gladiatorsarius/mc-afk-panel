'use strict'

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { validatePassword } = require('./password-policy')
const { createPushStore } = require('../agent/push')

const DATA_DIR = process.env.PANEL_DATA_DIR || path.join(__dirname, '..', 'data')
const PASSWORD_FILE = path.join(DATA_DIR, 'password.json')
const SECRET_FILE = path.join(DATA_DIR, 'session-secret')

function readHidden(query) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      let data = ''
      process.stdin.setEncoding('utf8')
      process.stdin.on('data', (chunk) => { data += chunk })
      process.stdin.on('end', () => resolve(data.split(/\r?\n/)[0] || ''))
      return
    }
    process.stdout.write(query)
    const stdin = process.stdin
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    let value = ''
    const cleanup = () => {
      stdin.removeListener('data', onData)
      stdin.setRawMode(false)
      stdin.pause()
    }
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          cleanup()
          process.stdout.write('\n')
          resolve(value)
          return
        }
        if (char === '\u0003') {
          cleanup()
          process.stdout.write('\n')
          process.exit(130)
        }
        if (char === '\u007f') {
          if (value) {
            value = value.slice(0, -1)
            process.stdout.write('\b \b')
          }
          continue
        }
        value += char
        process.stdout.write('*')
      }
    }
    stdin.on('data', onData)
  })
}

async function main() {
  let password = process.env.PANEL_PASSWORD
  if (!password) {
    password = await readHidden('New panel password: ')
    if (process.stdin.isTTY) {
      const again = await readHidden('Repeat password: ')
      if (again !== password) {
        console.error('Passwords do not match.')
        process.exit(1)
      }
    }
  }
  const policyError = validatePassword(password)
  if (policyError) {
    console.error(policyError)
    process.exit(1)
  }

  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
  fs.chmodSync(DATA_DIR, 0o700)

  const salt = crypto.randomBytes(32)
  const params = { N: 32768, r: 8, p: 1, keylen: 32 }
  const hash = crypto.scryptSync(password, salt, params.keylen, {
    N: params.N, r: params.r, p: params.p, maxmem: 128 * 1024 * 1024
  })

  fs.writeFileSync(PASSWORD_FILE, JSON.stringify({
    algorithm: 'scrypt',
    ...params,
    salt: salt.toString('hex'),
    hash: hash.toString('hex')
  }, null, 2) + '\n', { mode: 0o600 })
  fs.chmodSync(PASSWORD_FILE, 0o600)

  // Rotating the session secret invalidates every existing session.
  fs.writeFileSync(SECRET_FILE, crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600 })
  fs.chmodSync(SECRET_FILE, 0o600)

  try {
    createPushStore(DATA_DIR).removeAll()
  } catch {
    throw new Error('Password changed and sessions invalidated, but push registrations could not be removed.')
  }

  console.log(`Password set in ${PASSWORD_FILE}; all sessions and push registrations invalidated.`)
}

main().catch((err) => {
  console.error(err.message)
  process.exit(1)
})
