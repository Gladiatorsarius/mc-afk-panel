'use strict'

;(() => {
  const status = $('push-status')
  const error = $('push-error')
  const enable = $('push-enable')
  const disable = $('push-disable')
  const test = $('push-test')
  const workerPath = '/push-worker.js'
  const supported = window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
  let busy = false

  function controls({ canEnable = false, registered = false, canTest = false, message }) {
    enable.hidden = !canEnable
    disable.hidden = !registered
    test.hidden = !canTest
    status.textContent = message
  }

  async function refreshPush() {
    try {
      const { enabled } = await api('/api/push')
      if (!supported) {
        const message = window.isSecureContext ? 'This browser does not support push alerts.' : 'Push alerts need HTTPS (or localhost on this device).'
        return controls({ message, registered: enabled })
      }
      if (Notification.permission === 'denied') {
        return controls({ message: 'Notifications are blocked in browser settings. Allow them there and reopen this tab.', registered: enabled })
      }
      const worker = await navigator.serviceWorker.getRegistration('/')
      const subscription = await worker?.pushManager.getSubscription()
      const active = enabled && Boolean(subscription) && Notification.permission === 'granted'
      controls({
        canEnable: !active, registered: enabled, canTest: active,
        message: active ? 'Alerts are on for this browser.' : enabled ? 'This browser needs to subscribe again.' : 'Alerts are off for this browser.'
      })
    } catch {
      controls({ message: 'Could not check push settings. Reopen Notifications to try again.' })
    }
  }

  async function update(action) {
    if (busy) return
    busy = true
    for (const button of [enable, disable, test]) button.disabled = true
    error.textContent = ''
    try { await action() } catch (err) {
      error.textContent = err.message
    } finally {
      for (const button of [enable, disable, test]) button.disabled = false
      busy = false
    }
  }

  function keyBytes(key) {
    return Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
  }

  async function workerRegistration() {
    const registration = await navigator.serviceWorker.register(workerPath)
    if (registration.active) return registration
    // ready can otherwise wait forever when a browser refuses to activate the worker.
    let timer
    try {
      return await Promise.race([
        navigator.serviceWorker.ready,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('The notification worker did not start. Reload and try again.')), 10000) })
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  document.querySelector('[data-panel="notifications"]').addEventListener('click', () => update(refreshPush))
  enable.addEventListener('click', () => update(async () => {
    if (Notification.permission !== 'granted' && await Notification.requestPermission() !== 'granted') {
      await refreshPush()
      throw new Error('Alerts were not turned on. The browser must allow notifications first.')
    }
    const { enabled, publicKey } = await api('/api/push')
    const worker = await workerRegistration()
    const applicationServerKey = keyBytes(publicKey)
    let subscription = await worker.pushManager.getSubscription()
    const oldKey = new Uint8Array(subscription?.options.applicationServerKey || 0)
    if (subscription && (!enabled || oldKey.length !== applicationServerKey.length || !oldKey.every((b, i) => b === applicationServerKey[i]))) {
      await subscription.unsubscribe()
      subscription = null
    }
    if (!subscription) {
      subscription = await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })
    }
    await api('/api/push', { method: 'PUT', body: JSON.stringify(subscription.toJSON()) })
    await refreshPush()
  }))
  disable.addEventListener('click', () => update(async () => {
    await api('/api/push', { method: 'DELETE', body: '{}' })
    if (supported) {
      try {
        const worker = await navigator.serviceWorker.getRegistration('/')
        const subscription = await worker?.pushManager.getSubscription()
        await subscription?.unsubscribe()
      } catch {} // The panel has removed the destination; local cleanup is best effort.
    }
    await refreshPush()
  }))
  test.addEventListener('click', () => update(async () => {
    try {
      await api('/api/push/test', { method: 'POST', body: '{}' })
      status.textContent = 'Test sent. Check this browser’s notifications.'
    } catch (err) {
      if (err.status === 409) await refreshPush()
      throw err
    }
  }))
})()
