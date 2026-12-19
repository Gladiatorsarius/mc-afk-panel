'use strict'

const assert = require('node:assert/strict')
const { createECDH, createHash, randomBytes } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { setTimeout: delay } = require('node:timers/promises')
const vm = require('node:vm')
const { createPushStore, createPushPublisher, validateSubscription } = require('../agent/push')

function browser(label) {
  return createHash('sha256').update(String(label)).digest('hex')
}

function subscription(endpoint = 'https://fcm.googleapis.com/fcm/send/fake:test-ab') {
  const key = createECDH('prime256v1')
  key.generateKeys()
  return { endpoint, keys: { p256dh: key.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } }
}

function tempStore(t, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-panel-push-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { dir, store: createPushStore(dir, options) }
}

test('only known HTTPS browser push relays and usable encryption keys are accepted', () => {
  assert.equal(validateSubscription(subscription()).keys.auth.length, 22)
  assert.ok(validateSubscription(subscription('https://updates.push.services.mozilla.com/wpush/v2/fixture-test')))
  for (const endpoint of [
    'http://fcm.googleapis.com/fcm/send/test', 'https://fcm.googleapis.com:444/fcm/send/test',
    'https://fcm.googleapis.com/fcm/send/test?q=1', 'https://fcm.googleapis.com/fcm/send/test#x',
    'https://fcm.googleapis.com.evil.example/fcm/send/test', 'https://fcm.googleapis.com/admin',
    'https://127.0.0.1/fcm/send/test', 'https://x@fcm.googleapis.com/fcm/send/test',
    'https://[::1]/fcm/send/test', 'https://fcm.googleapis.com/fcm/send/../send/test',
    'https://fcm.googleapis.com/fcm/send/test%2f'
  ]) {
    assert.throws(() => validateSubscription(subscription(endpoint)), /provider/)
  }
  const invalid = subscription()
  invalid.keys.p256dh = Buffer.alloc(65, 4).toString('base64url')
  assert.throws(() => validateSubscription(invalid), /keys/)
  assert.throws(() => validateSubscription({ ...subscription(), keys: [] }), /keys/)
  assert.throws(() => validateSubscription(null), /endpoint/)
})

test('private registration survives restart, and stale reports never remove a replacement enrollment', async (t) => {
  let rejectSend
  const calls = []
  const { dir, store } = tempStore(t, { send(sub, payload, options) {
    calls.push({ sub, payload: JSON.parse(payload), options })
    return new Promise((_, reject) => { rejectSend = reject })
  } })
  const key = store.publicKey()
  assert.equal(fs.statSync(path.join(dir, 'push-vapid.json')).mode & 0o777, 0o600)
  const input = subscription()
  const scope = browser(1)
  const old = store.add(scope, input)
  assert.ok(store.enabled(scope))
  assert.equal(fs.statSync(path.join(dir, 'push-devices', old)).mode & 0o777, 0o600)
  const reopened = createPushStore(dir)
  assert.equal(reopened.publicKey(), key)
  assert.ok(reopened.enabled(scope))
  assert.equal(reopened.enabled('../push-vapid.json'), false)
  const sending = store.test(scope)
  const fresh = store.add(scope, input)
  rejectSend(Object.assign(new Error('private relay URL'), { statusCode: 410 }))
  assert.equal(await sending, false)
  assert.equal(fs.existsSync(path.join(dir, 'push-devices', old)), false)
  assert.equal(fs.existsSync(path.join(dir, 'push-devices', fresh)), true)
  assert.ok(store.enabled(scope))
  assert.equal(calls[0].options.vapidDetails.publicKey, key)
  assert.match(calls[0].payload.body, /this browser/i)
  reopened.removeAll()
  assert.equal(store.enabled(scope), false)
})

test('broadcast uses fixed messages, prunes expired endpoints, and retains temporary failures', async (t) => {
  const bodies = []
  const { store } = tempStore(t, { async send(sub, payload) {
    bodies.push(JSON.parse(payload).body)
    if (sub.endpoint.endsWith('expired')) throw Object.assign(new Error(), { statusCode: 404 })
    if (sub.endpoint.endsWith('busy')) throw Object.assign(new Error('private upstream URL'), { statusCode: 429 })
  } })
  const [good, expired, busy] = [1, 2, 3].map(browser)
  store.add(good, subscription())
  store.add(expired, subscription('https://fcm.googleapis.com/fcm/send/expired'))
  store.add(busy, subscription('https://fcm.googleapis.com/fcm/send/busy'))
  assert.equal(await store.broadcast(['fatal', 'needsLogin', 'jobCompleted', 'fatal', 'private detail']), 1)
  for (const message of bodies) {
    assert.equal(message, 'A bot stopped and will not reconnect automatically.\nA bot needs a fresh Microsoft sign-in.\nA job or run has ended.')
  }
  assert.equal(bodies.length, 3)
  assert.ok(store.enabled(good))
  assert.equal(store.enabled(expired), false)
  assert.ok(store.enabled(busy))
  await assert.rejects(store.test(busy), { message: 'The push relay did not accept the notification.' })
})

test('registration count is capped, but the current browser can re-enroll', (t) => {
  const { dir, store } = tempStore(t)
  assert.throws(() => store.add(null, subscription()), { status: 400 })
  const ids = Array.from({ length: 16 }, (_, i) => store.add(browser(i), subscription(`https://fcm.googleapis.com/fcm/send/fixture-${i}`)))
  assert.throws(() => store.add(browser(17), subscription()), { status: 409 })
  store.add(browser(0), subscription())
  assert.equal(fs.existsSync(path.join(dir, 'push-devices', ids[0])), false)
  assert.ok(store.enabled(browser(0)))
  store.removeBrowser(browser(0))
  assert.equal(store.enabled(browser(0)), false)
  assert.ok(store.enabled(browser(1)))
})

test('publisher serializes sends, bounds a burst to event types, and accepts the job completion seam', { timeout: 2000 }, async (t) => {
  const batches = []
  let unblock
  const publisher = createPushPublisher({ async broadcast(events) {
    batches.push(events)
    if (batches.length === 1) await new Promise((resolve) => { unblock = resolve })
    return 0
  } }, () => {}, 5)
  t.after(publisher.close)
  publisher.publish('needsLogin')
  publisher.publish('needsLogin')
  publisher.publish('offline')
  while (!unblock) await delay(10)
  publisher.publish('jobCompleted')
  publisher.publish('fatal')
  await delay(15)
  assert.deepEqual(batches, [['needsLogin']])
  unblock()
  while (batches.length < 2) await delay(10)
  assert.deepEqual(batches[1], ['jobCompleted', 'fatal'])
  publisher.close()
  publisher.publish('fatal')
  await delay(15)
  assert.equal(batches.length, 2)
})

test('notification worker shows a push and focuses or opens only the panel', async () => {
  const listeners = {}
  const displayed = []
  const tabs = []
  const opened = []
  const self = {
    location: { origin: 'https://panel.example.com' },
    addEventListener(type, callback) { listeners[type] = callback },
    registration: { async showNotification(title, options) { displayed.push([title, options.body]) } },
    clients: { async matchAll() { return tabs }, async openWindow(url) { opened.push(url) } }
  }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../web/public/push-worker.js'), 'utf8'), { self, URL })
  async function dispatch(type, data) {
    let work
    listeners[type]({ ...data, waitUntil(result) { work = result } })
    await work
  }
  await dispatch('push', { data: { json: () => ({ body: 'Test' }) } })
  await dispatch('push', { data: { json() { throw new Error('malformed') } } })
  assert.deepEqual(displayed, [['mc-panel', 'Test'], ['mc-panel', 'Open mc-panel to check your bots.']])
  let closed = 0
  let focused = 0
  const click = { notification: { close() { closed++ } } }
  await dispatch('notificationclick', click)
  tabs.push({ url: 'https://panel.example.com/', async focus() { focused++ } })
  await dispatch('notificationclick', click)
  assert.equal(closed, 2)
  assert.equal(focused, 1)
  assert.deepEqual(opened, ['https://panel.example.com/'])
  assert.equal(listeners.fetch, undefined)
})
