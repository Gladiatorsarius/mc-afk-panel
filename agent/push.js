'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { ECDH, randomUUID } = require('node:crypto')
const webPush = require('web-push')

const MAX_DEVICES = 16
const BROWSER_ID = /^[0-9a-f]{64}$/
const DEVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const messages = new Map([
  ['needsLogin', 'A bot needs a fresh Microsoft sign-in.'],
  ['fatal', 'A bot stopped and will not reconnect automatically.'],
  ['jobCompleted', 'A job or run has ended.']
])

function isPushBrowserId(id) {
  return typeof id === 'string' && BROWSER_ID.test(id)
}

function decodeKey(key, length) {
  if (typeof key !== 'string' || key.length !== Math.ceil(length * 4 / 3) || !/^[\w-]+$/.test(key)) return null
  const bytes = Buffer.from(key, 'base64url')
  return bytes.toString('base64url') === key ? bytes : null
}

function invalid(message) {
  const err = new Error(message)
  err.status = 400
  return err
}

function validateSubscription(subscription) {
  const { endpoint, keys } = subscription || {}
  if (typeof endpoint !== 'string' || endpoint.length > 2048) throw invalid('Invalid push provider endpoint.')
  const url = URL.parse(endpoint)
  // Only browser push relays, never arbitrary subscriber-supplied request targets.
  const supported = url && (
    (url.hostname === 'fcm.googleapis.com' && /^\/fcm\/send\/[\w:-]+$/.test(url.pathname)) ||
    (url.hostname === 'updates.push.services.mozilla.com' && /^\/wpush\/v2\/[\w-]+$/.test(url.pathname))
  )
  if (!supported || url.protocol !== 'https:' || url.href !== endpoint || url.port || url.username || url.password || url.search || url.hash) {
    throw invalid('This browser push provider is not supported.')
  }
  const publicKey = decodeKey(keys?.p256dh, 65)
  if (publicKey?.[0] !== 4 || !decodeKey(keys?.auth, 16)) throw invalid('Invalid push subscription keys.')
  try { ECDH.convertKey(publicKey, 'prime256v1') } catch { throw invalid('Invalid push subscription keys.') }
  return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
}

function atomicWrite(file, value) {
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
    fs.renameSync(temp, file)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

function createPushStore(dataDir, { send = webPush.sendNotification } = {}) {
  const vapidFile = path.join(dataDir, 'push-vapid.json')
  const dir = path.join(dataDir, 'push-devices')
  const file = (id) => path.join(dir, id)

  function ids() {
    try { return fs.readdirSync(dir).filter((id) => DEVICE_ID.test(id)) } catch (err) {
      if (err.code === 'ENOENT') return []
      throw err
    }
  }
  function get(id) {
    return typeof id === 'string' && DEVICE_ID.test(id) ? readJson(file(id)) : null
  }
  function remove(id) {
    if (typeof id === 'string' && DEVICE_ID.test(id)) fs.rmSync(file(id), { force: true })
  }
  function browserDevices(browserId) {
    if (!isPushBrowserId(browserId)) return []
    return ids().filter((id) => get(id)?.browserId === browserId)
  }
  function publicKey() {
    let keys = readJson(vapidFile)
    if (!keys) {
      keys = webPush.generateVAPIDKeys()
      atomicWrite(vapidFile, keys)
    }
    return keys.publicKey
  }
  function add(browserId, input) {
    if (!isPushBrowserId(browserId)) throw invalid('This browser must be identified before enrolling.')
    const subscription = validateSubscription(input)
    const devices = ids()
    const replace = devices.filter((id) => {
      const device = get(id)
      return device?.browserId === browserId || device?.endpoint === subscription.endpoint
    })
    if (devices.length - replace.length >= MAX_DEVICES) {
      const err = new Error(`Push is already enabled on ${MAX_DEVICES} browsers. Turn off an old browser or sign out everywhere first.`)
      err.status = 409
      throw err
    }
    publicKey()
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const id = randomUUID()
    atomicWrite(file(id), { browserId, ...subscription })
    // Each registration has its own file. An in-flight send can only prune the old registration.
    replace.forEach(remove)
    return id
  }
  async function deliver(id, body, keys) {
    const subscription = get(id)
    if (!subscription) return false
    if (!keys) return false
    try {
      await send(validateSubscription(subscription), JSON.stringify({ body }), {
        TTL: 300,
        timeout: 5000,
        vapidDetails: { ...keys, subject: 'https://github.com/Gladiatorsarius/mc-afk-panel' }
      })
      return true
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) {
        remove(id)
        return false
      }
      // Provider errors can include endpoint URLs and headers. Never log or return them.
      throw new Error('The push relay did not accept the notification.')
    }
  }
  async function broadcast(events) {
    const body = [...new Set(events)].map((event) => messages.get(event)).filter(Boolean).join('\n')
    if (!body) return 0
    const devices = ids()
    if (!devices.length) return 0
    const keys = readJson(vapidFile)
    const results = await Promise.allSettled(devices.map((id) => deliver(id, body, keys)))
    return results.filter((result) => result.status === 'rejected').length
  }

  return {
    enabled: (browserId) => browserDevices(browserId).length > 0,
    publicKey, add, broadcast,
    removeBrowser: (browserId) => browserDevices(browserId).forEach(remove),
    removeAll: () => ids().forEach(remove),
    test: (browserId) => deliver(browserDevices(browserId)[0], 'This browser can receive mc-panel alerts.', readJson(vapidFile))
  }
}

function createPushPublisher(store, log, delayMs = 2000) {
  const pending = new Set()
  let timer = null
  let sending = false
  let closed = false

  function schedule() {
    if (!pending.size || sending || timer || closed) return
    timer = setTimeout(async () => {
      timer = null
      sending = true
      const events = [...pending]
      pending.clear()
      try {
        const failures = await store.broadcast(events)
        if (failures) log(`push delivery failed for ${failures} browser(s)`)
      } catch {
        log('push delivery could not read the device store')
      } finally {
        sending = false
        schedule()
      }
    }, delayMs)
    timer.unref()
  }

  return {
    publish(event) {
      if (closed || !messages.has(event)) return
      pending.add(event)
      schedule()
    },
    close() {
      closed = true
      clearTimeout(timer)
      pending.clear()
    }
  }
}

module.exports = { createPushStore, createPushPublisher, isPushBrowserId, validateSubscription }
