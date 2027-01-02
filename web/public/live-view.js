'use strict'

// Loading the renderer is opt-in. Ordinary panel visits never request any
// textures, model data, worker code, or a world stream.
function createLiveViewUi({ onUnauthorized }) {
  const toggle = document.getElementById('live-view-toggle')
  const surface = document.getElementById('live-view-canvas')
  const placeholder = document.getElementById('live-view-placeholder')
  const status = document.getElementById('live-view-status')
  const detail = document.getElementById('live-view-detail')
  const controls = document.getElementById('live-view-controls')
  const controlStatus = document.getElementById('live-view-control-status')
  const stage = document.getElementById('live-view-stage')
  const statePill = document.getElementById('live-view-control-state')
  const modeText = document.getElementById('live-view-control-mode')
  const takeButton = document.getElementById('live-view-take-control')
  const fullscreenButton = document.getElementById('live-view-fullscreen')
  const inventoryButton = document.getElementById('live-view-inventory')
  const inventoryDrawer = document.getElementById('live-view-inventory-drawer')
  const inventoryClose = document.getElementById('live-view-inventory-close')
  const inventoryRefresh = document.getElementById('live-view-inventory-refresh')
  let botId = null
  let active = null
  let bundle = null

  function announce(title, text = '') {
    status.textContent = title
    detail.textContent = text
    surface.hidden = true
    placeholder.hidden = false
  }

  // Control ownership is owned by the agent; the pill only mirrors what the
  // agent says, so the panel can never claim control the bot does not have.
  function renderControlState(mode, secondsLeft) {
    if (!statePill) return
    const manual = mode === 'manual'
    statePill.classList.toggle('manual', manual)
    // On a phone the pill has to stay one line, so the countdown is shortened.
    const compact = window.matchMedia('(max-width: 560px)').matches
    modeText.textContent = manual
      ? 'You are in control' + (secondsLeft > 0
        ? (compact ? ' · ' + secondsLeft + 's' : ' · script resumes in ' + secondsLeft + 's')
        : '')
      : 'Script in control'
    takeButton.textContent = manual ? 'Return to script' : 'Take control'
  }

  async function setControl(action) {
    if (!botId) return
    controlStatus.textContent = action === 'take-control' ? 'Taking control…' : 'Returning to script…'
    try {
      const response = await fetch(`/api/bots/${encodeURIComponent(botId)}/control`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action })
      })
      const data = await response.json().catch(() => ({}))
      if (data.error) controlStatus.textContent = data.error
      else {
        controlStatus.textContent = ''
        renderControlState(data.controlMode, data.manualSecondsLeft || 0)
      }
    } catch {
      controlStatus.textContent = 'Could not reach the bot.'
    }
  }

  function release(run) {
    clearTimeout(run.retryTimer)
    run.request?.abort()
    run.world?.close()
    run.world = null
    surface.replaceChildren()
  }

  function stop(title = 'Live View is off', text = 'Start viewing to see the area around this bot.') {
    if (active && statePill && !statePill.hidden && statePill.classList.contains('manual')) {
      // Fire and forget: the agent also releases on its own idle timer.
      setControl('return-to-script')
    }
    if (active) {
      const run = active
      active = null
      release(run)
    }
    toggle.textContent = 'Start viewing'
    controls.hidden = true
    if (statePill) statePill.hidden = true
    if (fullscreenButton) fullscreenButton.hidden = true
    if (document.fullscreenElement === stage && document.exitFullscreen) document.exitFullscreen().catch(() => {})
    setInventory(false)
    controlStatus.textContent = ''
    announce(title, text)
  }

  function loadRenderer() {
    if (!bundle) {
      bundle = new Promise((resolve, reject) => {
        const script = document.createElement('script')
        script.src = '/viewer-assets/renderer.js'
        script.onload = () => resolve(window.createPanelWorld)
        script.onerror = () => { script.remove(); reject(new Error('Live View assets are unavailable')) }
        document.head.append(script)
      }).catch(error => { bundle = null; throw error })
    }
    return bundle
  }

  function retry(run) {
    if (active !== run) return
    release(run)
    const delay = [1000, 2000, 4000][run.retries++]
    if (!delay) return stop('Connection lost', 'Start viewing to request a fresh world snapshot.')
    announce('Reconnecting…', 'Waiting for a fresh world snapshot.')
    run.retryTimer = setTimeout(() => connect(run), delay)
  }

  async function connect(run) {
    const request = new AbortController()
    run.request = request
    let factory
    try {
      factory = await loadRenderer()
    } catch {
      if (active === run) stop('Live View is unavailable', 'Check your panel session or build the optional viewer assets.')
      return
    }
    if (active !== run) return
    const mount = document.createElement('div')
    surface.append(mount)
    let ready = false
    try {
      const world = await factory(mount, () => {
        if (active === run && run.request === request) stop('Could not render the world', 'Try again with WebGL enabled in your browser.')
      }, () => {
        if (active !== run || run.request !== request || !ready || placeholder.hidden) return
        surface.hidden = false
        placeholder.hidden = true
      }, request.signal)
      if (active !== run) { world.close(); return }
      run.world = world
    } catch (error) {
      if (active === run && error.status === 401) return onUnauthorized()
      if (active === run && error.status === 404) return stop('Live View assets are missing', 'Build the optional viewer assets using the setup instructions in the README.')
      if (active === run) stop('Could not start the renderer', 'Check that WebGL and the viewer assets are available.')
      return
    }

    let response
    try {
      response = await fetch(`/api/bots/${encodeURIComponent(run.id)}/live-view`, { signal: request.signal, cache: 'no-store' })
    } catch {
      if (!request.signal.aborted) retry(run)
      return
    }
    if (active !== run) return
    if (response.status === 401) return onUnauthorized()
    if (response.status === 409) return stop('Live View is busy', 'Stop viewing in the other tab and try again.')
    if (!response.ok || !response.body) return stop('Could not open Live View', 'Try again once the bot and agent are available.')

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      while (active === run) {
        const { value, done } = await reader.read()
        if (active !== run) return
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let end
        while ((end = buffer.indexOf('\n')) !== -1) {
          if (end > 1024 * 1024) throw new Error('World frame exceeds limit')
          const frame = JSON.parse(buffer.slice(0, end))
          buffer = buffer.slice(end + 1)
          if (frame.type === 'camera') run.camera = { yaw: frame.yaw, pitch: frame.pitch }
          if (frame.type === 'reset') {
            ready = frame.status === 'ready'
            if (frame.status === 'unsupported') return stop('This Minecraft version is not supported', `This preview targets 1.21.8. The bot is using ${frame.version}.`)
            if (ready) announce('Loading the world…', 'Waiting for nearby chunks.')
            else announce('Waiting for the bot…', 'The view resets when the bot is ready again.')
          }
          await run.world.push(frame)
        }
        if (buffer.length > 1024 * 1024) throw new Error('World frame exceeds limit')
      }
    } catch {
      if (request.signal.aborted) return
    } finally {
      reader.releaseLock()
    }
    if (!request.signal.aborted) retry(run)
  }

  // The drawer itself is rendered by the panel script, which owns the inventory
  // renderer; the live view only opens and closes it.
  function setInventory(open) {
    if (!inventoryDrawer) return
    inventoryDrawer.hidden = !open
    if (open) document.dispatchEvent(new CustomEvent('panel:live-view-inventory', { detail: { open: true } }))
  }

  inventoryButton?.addEventListener('click', () => setInventory(inventoryDrawer.hidden))
  inventoryClose?.addEventListener('click', () => setInventory(false))
  inventoryRefresh?.addEventListener('click', () => setInventory(true))

  async function sendControl(action, extra = {}) {
    if (!botId) return
    controlStatus.textContent = 'Sending…'
    const labels = { walk: 'Stepped forward.', jump: 'Jumped.', look: 'Turned.', stop: 'Stopped.' }
    try {
      const response = await fetch(`/api/bots/${encodeURIComponent(botId)}/control`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(Object.assign({ action }, extra))
      })
      const data = await response.json().catch(() => ({}))
      controlStatus.textContent = data.error || labels[action] || 'Done.'
    } catch {
      controlStatus.textContent = 'Could not reach the bot.'
    }
  }

  for (const button of document.querySelectorAll('[data-view-move]')) {
    button.addEventListener('click', () => {
      const move = button.dataset.viewMove
      if (move === 'forward') return sendControl('walk')
      if (move === 'back') return sendControl('back')
      if (move === 'jump' || move === 'stop') return sendControl(move)
      const camera = active?.camera
      const yaw = (camera ? camera.yaw : 0) + (move === 'left' ? Math.PI / 4 : -Math.PI / 4)
      sendControl('look', { yaw, pitch: camera ? camera.pitch : 0 })
    })
  }

  takeButton?.addEventListener('click', () => {
    const manual = statePill.classList.contains('manual')
    setControl(manual ? 'return-to-script' : 'take-control')
  })

  fullscreenButton?.addEventListener('click', () => {
    if (!stage) return
    if (document.fullscreenElement === stage) {
      document.exitFullscreen?.().catch(() => {})
      return
    }
    stage.requestFullscreen?.().catch(() => { controlStatus.textContent = 'Fullscreen is blocked here.' })
  })
  document.addEventListener('fullscreenchange', () => {
    if (fullscreenButton) fullscreenButton.textContent = document.fullscreenElement === stage ? 'Exit fullscreen' : 'Fullscreen'
  })

  toggle.addEventListener('click', () => {
    if (active) return stop()
    if (!botId || document.hidden) return
    const run = { id: botId, retries: 0 }
    active = run
    toggle.textContent = 'Stop viewing'
    controls.hidden = false
    if (statePill) statePill.hidden = false
    if (fullscreenButton) fullscreenButton.hidden = false
    controlStatus.textContent = ''
    announce('Starting Live View…')
    connect(run)
  })
  document.addEventListener('visibilitychange', () => { if (document.hidden && active) stop() })
  window.addEventListener('pagehide', () => { if (active) stop() })
  return {
    select(next) {
      if (next !== botId) {
        botId = next
        stop()
      }
    },
    // Called on every panel refresh with the selected bot's state.
    update(bot) {
      if (!bot || !statePill || statePill.hidden) return
      renderControlState(bot.controlMode, bot.manualSecondsLeft || 0)
    }
  }
}
