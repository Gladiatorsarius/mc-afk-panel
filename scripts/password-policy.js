'use strict'

const fs = require('fs')
const path = require('path')

const MIN_LENGTH = 12
const BLOCKLIST_FILE = path.join(__dirname, 'common-passwords.txt')
let cachedBlocklist = null

function loadBlocklist(file = BLOCKLIST_FILE) {
  return new Set(
    fs.readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim().toLowerCase())
      .filter((line) => line && !line.startsWith('#'))
  )
}

function validatePassword(password, blocklist) {
  if (typeof password !== 'string' || password.length < MIN_LENGTH) {
    return `Password must be at least ${MIN_LENGTH} characters.`
  }
  if (!cachedBlocklist) cachedBlocklist = loadBlocklist()
  if ((blocklist || cachedBlocklist).has(password.toLowerCase())) {
    return 'Password is too common; choose a less predictable password.'
  }
  return null
}

module.exports = { MIN_LENGTH, BLOCKLIST_FILE, loadBlocklist, validatePassword }
