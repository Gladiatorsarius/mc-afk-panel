'use strict'

// Loading the renderer is opt-in. Ordinary panel visits never request any
// textures, model data, worker code, or a world stream.
function createLiveViewUi({ onUnauthorized }) {
  const toggle = document.getElementById('live-view-toggle')
  const surface = document.getElementById('live-view-canvas')
  const placeholder = document.getElementById('live-view-placeholder')
  const status = document.getElementById('live-view-status')
  const detail = document.getElementById('live-view-detail')
  let botId = null
  let active = null
  let bundle = null

  function announce(title, text = '') {
    status.textContent = title
    detail.textContent = text
    surface.hidden = true
    placeholder.hidden = false
  }

  function release(run) {
    clearTimeout(run.retryTimer)
    run.request?.abort()
    run.world?.close()
    run.world = null
    surface.replaceChildren()
  }

  function stop(title = 'Live View is off', text = 'Start viewing to see the area around this bot.') {
    if (active) {
      const run = active
      active = null
      release(run)
    }
    toggle.textContent = 'Start viewing'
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
      }, request.signal, { botId: run.id })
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

  toggle.addEventListener('click', () => {
    if (active) return stop()
    if (!botId || document.hidden) return
    const run = { id: botId, retries: 0 }
    active = run
    toggle.textContent = 'Stop viewing'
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
    }
  }
}
