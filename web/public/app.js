'use strict'

const $ = (id) => document.getElementById(id)

function setAgent(online, detail) {
  $('agent-dot').className = 'dot ' + (online ? 'online' : 'offline')
  $('agent-text').textContent = detail
  $('f-agent').textContent = online ? 'online' : 'offline'
}

async function refresh() {
  try {
    const res = await fetch('/api/health', { cache: 'no-store' })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const data = await res.json()
    setAgent(true, 'agent online')
    $('f-pid').textContent = data.pid
    $('f-uptime').textContent = formatDuration(data.uptimeSeconds)
    $('f-accounts').textContent = data.accounts
    $('f-servers').textContent = data.servers
    $('f-bots').textContent = data.bots + ' (' + data.botsRunning + ' running)'
  } catch {
    setAgent(false, 'agent offline')
    $('f-pid').textContent = '—'
    $('f-uptime').textContent = '—'
  }
}

function formatDuration(seconds) {
  if (seconds < 60) return seconds + 's'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return minutes + 'm ' + (seconds % 60) + 's'
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return hours + 'h ' + (minutes % 60) + 'm'
  return Math.floor(hours / 24) + 'd ' + (hours % 24) + 'h'
}

refresh()
setInterval(refresh, 2000)
