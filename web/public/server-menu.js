'use strict'

function createServerMenuPanel(api) {
  const byId = (id) => document.getElementById(id)
  const status = byId('server-menu-status')
  const controls = byId('server-menu-controls')
  const container = byId('server-menu-slots')
  const inventory = byId('server-menu-player-slots')
  const cursor = byId('server-menu-cursor')
  const closeButton = byId('server-menu-close')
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

  function enchantmentName(id) {
    return id.split('_').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
  }

  function tooltipLines(item) {
    const lines = [{ text: item.name, class: 'tooltip-name' }]
    for (const enchantment of item.enchants || []) {
      lines.push({ text: `${enchantmentName(enchantment.name)} ${enchantment.lvl}`, class: 'tooltip-enchant' })
    }
    if (item.count > 1) lines.push({ text: `Count: ${item.count}`, class: 'tooltip-count' })
    for (const line of item.lore || []) lines.push({ text: line, class: 'tooltip-lore' })
    return lines
  }

  // The tooltip is shared by both grids: it follows the pointer on a mouse and
  // sits under the tapped slot on a touch screen, kept inside the viewport.
  function showTooltip(item, anchor, pointer) {
    const tooltip = byId('item-tooltip')
    if (!tooltip) return
    tooltip.replaceChildren(...tooltipLines(item).map((line) => {
      const span = document.createElement('span')
      span.className = line.class
      span.textContent = line.text
      return span
    }))
    tooltip.hidden = false
    const box = anchor.getBoundingClientRect()
    const width = tooltip.offsetWidth
    const height = tooltip.offsetHeight
    const x = pointer ? pointer.x + 14 : box.left + box.width / 2 - width / 2
    const y = pointer ? pointer.y + 16 : box.bottom + 8
    tooltip.style.left = `${Math.max(6, Math.min(x, window.innerWidth - width - 6))}px`
    tooltip.style.top = `${Math.max(6, Math.min(y, window.innerHeight - height - 6))}px`
  }

  function hideTooltip() {
    const tooltip = byId('item-tooltip')
    if (tooltip) tooltip.hidden = true
  }

  function drawSlots(grid, slots, offset) {
    grid.replaceChildren(...slots.map((item, index) => {
      const slot = offset + index
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'server-menu-slot mc-slot' + (item ? '' : ' empty')
      button.dataset.slot = slot
      button.setAttribute('aria-label', item ? `Slot ${slot + 1}: ${itemLabel(item)}` : `Slot ${slot + 1}: empty`)
      if (item) {
        if (item.id) {
          const icon = document.createElement('img')
          icon.className = 'mc-icon'
          icon.src = `/item-icon/${item.id}.png`
          icon.alt = ''
          icon.draggable = false
          icon.loading = 'lazy'
          // A texture the baked art does not carry keeps the slot readable.
          icon.addEventListener('error', () => {
            const fallback = document.createElement('span')
            fallback.className = 'mc-icon-fallback'
            fallback.textContent = item.name.slice(0, 2)
            icon.replaceWith(fallback)
          })
          button.append(icon)
        } else {
          const fallback = document.createElement('span')
          fallback.className = 'mc-icon-fallback'
          fallback.textContent = item.name.slice(0, 2)
          button.append(fallback)
        }
        if (item.count > 1) {
          const count = document.createElement('span')
          count.className = 'mc-count'
          count.textContent = String(item.count)
          button.append(count)
        }
        if (item.lore?.length) button.setAttribute('aria-description', item.lore.join(' '))
        button.addEventListener('pointerenter', (event) => { if (event.pointerType === 'mouse') showTooltip(item, button, { x: event.clientX, y: event.clientY }) })
        button.addEventListener('pointermove', (event) => { if (event.pointerType === 'mouse') showTooltip(item, button, { x: event.clientX, y: event.clientY }) })
        button.addEventListener('pointerleave', hideTooltip)
        button.addEventListener('focus', () => showTooltip(item, button))
        button.addEventListener('blur', hideTooltip)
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

  // Some server menus (a shop, for example) have no slot that closes them. The
  // button closes the open window from the bot's side, the same way Escape does
  // in the game, so the bot is never stuck in a menu it cannot leave.
  closeButton?.addEventListener('click', async () => {
    const state = view
    if (!state?.token || state.busy) return
    clearTimeout(state.timer)
    state.request.abort()
    state.busy = true
    controls.setAttribute('aria-busy', 'true')
    feedback.textContent = 'Closing the menu…'
    try {
      await api(`${state.path}/close`, {
        method: 'POST',
        signal: AbortSignal.timeout(8000),
        body: '{}'
      })
      if (view === state) feedback.textContent = 'Menu closed.'
    } catch (error) {
      if (view === state) feedback.textContent = error.name === 'TimeoutError'
        ? 'The close request timed out. Check the menu before trying again.'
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
