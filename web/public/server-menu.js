'use strict'

function createServerMenuPanel(api) {
  const byId = (id) => document.getElementById(id)
  const status = byId('server-menu-status')
  const controls = byId('server-menu-controls')
  const container = byId('server-menu-slots')
  const inventory = byId('server-menu-player-slots')
  const cursor = byId('server-menu-cursor')
  const feedback = byId('server-menu-feedback')
  const messages = {
    offline: 'This bot is offline. Start it to see its server menu.',
    'unsupported-version': 'Server menu controls are available on Java 1.21.8.',
    'unsupported-window': 'This screen is not supported. Open a chest-style menu to use these controls.',
    closed: 'No server menu is open. This tab updates when the server opens one.'
  }
  let view = null

  function setStatus(message) {
    if (status.textContent !== message) status.textContent = message
  }

  function itemLabel(item) {
    return item.name + (item.count === 1 ? '' : ` ×${item.count}`)
  }

  function drawSlots(grid, slots, offset) {
    grid.replaceChildren(...slots.map((item, index) => {
      const slot = offset + index
      const button = document.createElement('button')
      const number = document.createElement('span')
      const label = document.createElement('span')
      button.type = 'button'
      button.className = 'server-menu-slot' + (item ? '' : ' empty')
      button.dataset.slot = slot
      number.className = 'server-menu-slot-number'
      number.textContent = `#${slot + 1}`
      label.textContent = item ? itemLabel(item) : 'Empty'
      button.setAttribute('aria-label', `Slot ${slot + 1}: ${label.textContent}`)
      button.append(number, label)
      if (item && item.lore.length) {
        const lore = document.createElement('small')
        lore.textContent = item.lore[0]
        button.title = [label.textContent, ...item.lore].join('\n')
        button.setAttribute('aria-description', item.lore.join(' '))
        button.append(lore)
      }
      return button
    }))
  }

  function render(state, data) {
    if (data.status !== 'ready') {
      setStatus(messages[data.status] || 'Server menu is unavailable.')
      controls.hidden = true
      state.token = null
      return
    }
    const { token, title, containerSlots, columns, slots, cursor: item } = data
    if (state.token === token) return
    const windowKey = token.split(':')[0]
    const gridKey = JSON.stringify([windowKey, slots])
    setStatus(title)
    if (state.gridKey !== gridKey) {
      const activeSlot = controls.contains(document.activeElement) ? document.activeElement.dataset.slot : null
      container.dataset.columns = columns
      drawSlots(container, slots.slice(0, containerSlots), 0)
      drawSlots(inventory, slots.slice(containerSlots), containerSlots)
      controls.hidden = false
      if (activeSlot != null && state.windowKey === windowKey && !state.busy) {
        controls.querySelector(`[data-slot="${activeSlot}"]`)?.focus({ preventScroll: true })
      }
      state.gridKey = gridKey
      state.windowKey = windowKey
    }
    const carried = item ? `Cursor: ${itemLabel(item)}` : 'Cursor: empty'
    if (cursor.textContent !== carried) cursor.textContent = carried
    controls.hidden = false
    state.token = token
  }

  async function load(state) {
    if (view !== state || state.busy) return
    const request = new AbortController()
    state.request = request
    try {
      const data = await api(state.path, { signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]) })
      if (view === state && !request.signal.aborted) render(state, data)
    } catch (error) {
      if (view !== state || request.signal.aborted) return
      state.token = null
      controls.hidden = true
      setStatus(error.status === 401 ? 'Sign in again to use server menus.' : 'Could not load the menu. Retrying…')
    } finally {
      if (view === state && !request.signal.aborted) state.timer = setTimeout(() => load(state), 1000)
    }
  }

  controls.addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-slot]')
    const state = view
    if (!button || !state?.token || state.busy) return
    const token = state.token
    clearTimeout(state.timer)
    state.request.abort()
    state.busy = true
    controls.setAttribute('aria-busy', 'true')
    feedback.textContent = 'Sending click…'
    try {
      await api(`${state.path}/click`, {
        method: 'POST',
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({ token, slot: Number(button.dataset.slot) })
      })
      if (view === state) feedback.textContent = 'Click sent.'
    } catch (error) {
      if (view === state) feedback.textContent = error.name === 'TimeoutError'
        ? 'The click timed out. Check the menu before trying again.'
        : error.message
    } finally {
      if (view === state) {
        state.token = null
        state.busy = false
        controls.removeAttribute('aria-busy')
        load(state)
      }
    }
  })

  return function setBot(botId) {
    if ((view?.botId || null) === botId) return
    if (view) {
      clearTimeout(view.timer)
      view.request.abort()
    }
    view = null
    controls.hidden = true
    controls.removeAttribute('aria-busy')
    byId('server-menu-inventory').open = false
    feedback.textContent = ''
    if (botId) {
      setStatus('Checking for an open menu…')
      view = { botId, path: `/api/bots/${encodeURIComponent(botId)}/menu` }
      load(view)
    }
  }
}
