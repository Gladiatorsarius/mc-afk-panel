'use strict'

self.addEventListener('push', (event) => {
  let body = 'Open mc-panel to check your bots.'
  try {
    const data = event.data?.json()
    if (typeof data?.body === 'string' && data.body) body = data.body.slice(0, 300)
  } catch {}
  event.waitUntil(self.registration.showNotification('mc-panel', { body }))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil((async () => {
    const panel = new URL('/', self.location.origin).href
    const tabs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const existing = tabs.find((client) => client.url === panel)
    if (existing) return existing.focus()
    return self.clients.openWindow(panel)
  })())
})
