'use strict'

const fs = require('fs')
const path = require('path')
const { Authflow, Titles } = require('prismarine-auth')

const AUTH_ROOT = path.join(process.env.PANEL_DATA_DIR || path.join(__dirname, '..', 'data'), 'auth')

// The single source of truth for auth options. Mineflayer's own defaults use the
// same Title/device pair, but the cache file name includes the flow, so both the
// interactive sign-in and every bot connect must pass exactly these options.
function authOptions(accountId) {
  return {
    flow: 'live',
    authTitle: Titles.MinecraftNintendoSwitch,
    deviceType: 'Nintendo',
    profilesFolder: path.join(AUTH_ROOT, accountId)
  }
}

function cacheDir(accountId) {
  return path.join(AUTH_ROOT, accountId)
}

function hasCache(accountId) {
  try {
    fs.mkdirSync(cacheDir(accountId), { recursive: true, mode: 0o700 })
    fs.chmodSync(cacheDir(accountId), 0o700)
    return fs.readdirSync(cacheDir(accountId)).length > 0
  } catch {
    return false
  }
}

function removeCache(accountId) {
  fs.rmSync(cacheDir(accountId), { recursive: true, force: true })
}

// One queue per account: interactive sign-in and every bot start/reconnect on
// that account run one at a time, so two bots never refresh a token together.
const queues = new Map()

function runExclusive(accountId, fn) {
  const previous = queues.get(accountId) || Promise.resolve()
  const next = previous.catch(() => {}).then(fn)
  queues.set(accountId, next)
  next
    .catch(() => {})
    .finally(() => {
      if (queues.get(accountId) === next) queues.delete(accountId)
    })
  return next
}

async function signIn(accountId, onMsaCode) {
  const options = authOptions(accountId)
  const flow = new Authflow(accountId, options.profilesFolder, options, onMsaCode)
  const { profile } = await flow.getMinecraftJavaToken({ fetchProfile: true, fetchCertificates: false })
  if (!profile || profile.error) throw new Error(`Failed to obtain profile data (${profile && profile.error})`)
  fs.mkdirSync(options.profilesFolder, { recursive: true, mode: 0o700 })
  fs.chmodSync(options.profilesFolder, 0o700)
  return profile
}

module.exports = { authOptions, cacheDir, hasCache, removeCache, runExclusive, signIn }
