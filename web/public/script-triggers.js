'use strict'

function createScriptTriggerView({ el, api, attachmentURL, refresh, showError }) {
  const names = { chat: 'Chat', time: 'At a time' }
  const matches = { contains: 'Contains', exact: 'Exact match', startsWith: 'Starts with', endsWith: 'Ends with' }
  const outcomes = { consumed: 'Not replayed', queued: 'Waiting for lower-priority run to stop', started: 'Started', succeeded: 'Succeeded', failed: 'Failed', canceled: 'Canceled', offline: 'Skipped: bot offline', starting: 'Skipped: bot not ready', busy: 'Skipped: runner busy', missed: 'Skipped: missed the time', unavailable: 'Skipped: script unavailable' }
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  const option = (value, text) => el('option', { value, text })
  const type = el('select', { name: 'type' }, Object.entries(names).map(([value, label]) => option(value, label)))
  const matchMode = el('select', { name: 'match' }, Object.entries(matches).map(([value, label]) => option(value, label)))
  const text = el('input', { name: 'contains', maxlength: '120', placeholder: 'e.g. shop open' })
  const sender = el('input', { name: 'sender', maxlength: '16', pattern: '[A-Za-z0-9_]{1,16}', placeholder: 'Optional Minecraft username' })
  const repeat = el('select', { name: 'repeat' }, [option('once', 'Once'), option('daily', 'Daily'), option('weekly', 'Weekly')])
  const date = el('input', { type: 'date', name: 'date' })
  const time = el('input', { type: 'time', name: 'time' })
  const zone = el('input', { name: 'zone', maxlength: '64', placeholder: 'Europe/Berlin', list: 'schedule-zones' })
  const enabled = el('input', { type: 'checkbox', name: 'enabled' })
  const label = (name, control) => el('label', { class: 'trigger-field' }, [name, control])
  const match = el('div', { class: 'trigger-fields' }, [label('Match', matchMode), label('Text', text), label('From player', sender),
    el('p', { class: 'muted small', text: 'Enter text, a player, or both. Leave both blank to match any chat message. Matches ignore capitalization.' })])
  const clock = el('div', { class: 'trigger-fields' }, [label('Repeat', repeat), label('Date', date), label('Time', time), label('Time zone', zone),
    el('p', { class: 'muted small', text: 'The bot must already be online and ready. Missed runs do not queue.' })])
  const heading = el('h3', { id: 'auto-trigger-title', text: 'Automatic trigger' })
  const error = el('p', { class: 'error', role: 'alert' })
  const save = el('button', { type: 'submit', text: 'Save trigger' })
  const close = el('button', { type: 'button', class: 'ghost', text: 'Cancel' })
  const remove = el('button', { type: 'button', class: 'danger', text: 'Delete' })
  const controls = el('fieldset', { class: 'trigger-fields' }, [label('When', type), match, clock,
    el('label', { class: 'script-trigger-enabled' }, [enabled, ' Enabled']),
    el('div', { class: 'script-attachment-actions' }, [save, close, remove])])
  const form = el('form', { class: 'trigger-fields' }, [heading, controls, error])
  const dialog = el('dialog', { class: 'auto-trigger-dialog card', 'aria-labelledby': 'auto-trigger-title' }, [form])
  document.body.append(dialog)
  let target = null
  let busy = false

  function toggle() {
    match.hidden = type.value === 'time'
    clock.hidden = !match.hidden
    date.required = time.required = zone.required = !clock.hidden
    text.disabled = sender.disabled = matchMode.disabled = match.hidden
    date.disabled = time.disabled = zone.disabled = repeat.disabled = clock.hidden
  }
  type.addEventListener('change', toggle)
  close.addEventListener('click', () => dialog.close())
  dialog.addEventListener('cancel', (event) => { if (busy) event.preventDefault() })

  function open(botId, scriptId, rule) {
    if (dialog.open) return
    target = { botId, scriptId, id: rule?.id }
    heading.textContent = rule ? 'Edit automatic trigger' : 'Add automatic trigger'
    type.value = rule?.type ?? 'chat'
    matchMode.value = rule?.match ?? 'contains'
    text.value = rule?.contains ?? ''
    sender.value = rule?.sender ?? ''
    repeat.value = rule?.repeat ?? 'once'
    date.value = rule?.date ?? ''
    time.value = rule?.time ?? ''
    zone.value = rule?.zone ?? browserZone
    enabled.checked = rule?.enabled ?? true
    remove.hidden = !rule
    showError(error, '')
    toggle()
    dialog.showModal()
  }

  async function mutate(method, data) {
    if (busy || !target) return
    const current = target
    const action = 'triggers' + (current.id ? '/' + encodeURIComponent(current.id) : '')
    busy = controls.disabled = true
    showError(error, '')
    try {
      await api(attachmentURL(current.botId, current.scriptId, action), { method, ...(data ? { body: JSON.stringify(data) } : {}) })
      if (dialog.open) dialog.close()
      await refresh()
    } catch (err) { showError(error, err.message) }
    finally { busy = controls.disabled = false }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    const fields = type.value === 'time' ? { repeat: repeat.value, date: date.value, time: time.value, zone: zone.value } :
      { contains: text.value, sender: sender.value, match: matchMode.value }
    mutate(target.id ? 'PUT' : 'POST', { type: type.value, enabled: enabled.checked, ...fields })
  })
  remove.addEventListener('click', () => { if (confirm('Delete this automatic trigger?')) mutate('DELETE') })

  function displayTime(value, timezone) {
    return new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', ...(timezone ? { timeZone: timezone } : {}) }).format(value)
  }

  function list(botId, row) {
    const rules = row.rules ?? []
    const items = rules.map((rule) => {
      const detail = rule.type === 'time' ? `${rule.repeat} · ${rule.time} · ${rule.zone}` :
        [rule.sender && `From ${rule.sender}`, rule.contains && `${matches[rule.match] ?? matches.contains} “${rule.contains}”`].filter(Boolean).join(' · ') || 'Any message'
      const next = rule.type !== 'time' ? '' : rule.nextAt ? `Next: ${displayTime(rule.nextAt, rule.zone)}` : 'No upcoming run'
      const last = rule.last ? `Last: ${outcomes[rule.last.status]} · ${displayTime(rule.last.at, rule.zone)}` : ''
      const button = el('button', { type: 'button', class: 'ghost', text: 'Edit', 'aria-label': `Edit ${names[rule.type]} trigger` })
      button.addEventListener('click', () => open(botId, row.scriptId, rule))
      return el('div', { class: 'trigger-item', 'data-trigger-type': rule.type }, [
        el('div', { class: 'grow' }, [el('strong', { text: names[rule.type] }), el('p', { class: 'muted small', text: detail }),
          el('p', { class: 'muted small', text: [rule.enabled ? next : 'Paused', last].filter(Boolean).join(' · ') })]), button
      ])
    })
    const add = el('button', { type: 'button', class: 'ghost', text: 'Add automatic trigger' })
    add.disabled = rules.length >= 6
    add.addEventListener('click', () => open(botId, row.scriptId))
    return el('section', { class: 'auto-trigger-list', 'aria-label': `Automatic triggers for ${row.name}` }, [
      el('h4', { text: 'Automatic triggers' }), ...items, add
    ])
  }

  return { list, reset: () => { if (dialog.open) dialog.close() } }
}
