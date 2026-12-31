'use strict'

function createSchedulesView({ $, el, api, showError }) {
  const picker = $('schedule-bot')
  const list = $('schedule-list')
  const editor = $('schedule-editor')
  const form = $('schedule-form')
  const fields = $('schedule-fields')
  const bodyError = $('schedule-error')
  const listError = $('schedule-list-error')
  const status = $('schedule-status')
  const labels = { start: 'Start bot', stop: 'Stop bot', commands: 'Run commands', window: 'Uptime window' }
  const repeats = { once: 'Once', daily: 'Daily', weekly: 'Weekly' }
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  const zones = ['UTC', ...Intl.supportedValuesOf('timeZone')]
  $('schedule-zones').append(...zones.map((zone) => el('option', { value: zone })))

  let botId = ''
  let optionsKey = ''
  let rendered = ''
  let editId = null
  let editingWindow = false
  let dirty = false
  let busy = false
  let revision = 0
  let polling = false

  function toggleFields() {
    const action = form.elements.action.value
    const window = action === 'window'
    const commands = action === 'commands'
    $('schedule-end-field').hidden = !window
    $('schedule-end').required = window
    $('schedule-command-field').hidden = !commands
    $('schedule-commands').required = commands
    $('schedule-hint').textContent = window
      ? 'The bot starts and stops at the window edges. An end time before the start is the next day. Manual controls can override a window until the next edge.'
      : commands ? 'Commands run in order only if the bot is already online. Missed commands are not replayed.'
        : 'Times follow the selected time zone, including daylight saving changes.'
  }

  function loadForm(schedule) {
    editId = schedule ? schedule.id : null
    editingWindow = schedule?.action === 'window'
    form.reset()
    form.elements.zone.value = browserZone
    if (schedule) {
      for (const key of ['action', 'repeat', 'date', 'time', 'zone', 'endTime']) {
        form.elements[key].value = schedule[key] || ''
      }
      form.elements.commands.value = (schedule.commands || []).join('\n')
    }
    dirty = false
    $('schedule-editor-title').textContent = schedule ? 'Edit schedule' : 'Add schedule'
    $('schedule-submit').textContent = schedule ? 'Save changes' : 'Add schedule'
    $('schedule-cancel').hidden = !schedule
    showError(bodyError, '')
    toggleFields()
  }

  function formatAt(at, zone) {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: zone }).format(at)
  }

  function draw(schedules) {
    const key = JSON.stringify(schedules)
    if (key === rendered) return
    rendered = key
    if (!schedules.length) {
      list.replaceChildren(el('p', { class: 'muted', text: 'No schedules for this bot yet.' }))
      return
    }
    const rows = schedules.map((schedule) => {
      const { id, action, repeat, date, time, zone, endTime, commands, enabled, next, last } = schedule
      const clock = time + (endTime ? ' to ' + endTime + (endTime < time ? ' next day' : '') : '')
      const detail = `${repeats[repeat]} · ${date} at ${clock} · ${zone}` + (commands ? ` · ${commands.length} command${commands.length === 1 ? '' : 's'}` : '')
      const due = next ? `Next: ${labels[next.action]} · ${formatAt(next.at, zone)}` : enabled ? 'No upcoming run' : 'Paused'
      const info = el('div', { class: 'grow' }, [
        el('strong', { text: labels[action] }),
        el('p', { class: 'muted small', text: detail }),
        el('p', { class: 'small', text: due }),
        last && el('p', { class: 'muted small', text: `Last: ${formatAt(last.at, zone)} · ${last.message}` })
      ])
      function button(text, cls, click) {
        const control = el('button', { type: 'button', class: cls, text, 'aria-label': `${text}: ${labels[action]} at ${time}` })
        control.disabled = busy
        control.addEventListener('click', click)
        return control
      }
      const edit = button('Edit', 'ghost', () => {
        if (dirty && !confirm('Discard unsaved schedule changes?')) return
        status.textContent = ''
        loadForm(schedule)
        $('schedule-action').focus()
      })
      const pause = (!enabled || next) && button(enabled ? 'Pause' : 'Resume', 'ghost', () => {
        if (enabled && action === 'window' && !confirm('Pause this window? This will not stop a running bot.')) return
        mutate('PATCH', id, { enabled: !enabled }, enabled ? 'Schedule paused.' : 'Schedule resumed.')
      })
      const remove = button('Delete', 'danger', () => {
        const note = action === 'window' ? ' This will not stop a running bot.' : ''
        if (confirm('Delete this schedule?' + note)) mutate('DELETE', id, {}, 'Schedule deleted.')
      })
      return el('div', { class: 'item schedule-item' }, [info, el('div', { class: 'schedule-actions' }, [edit, pause, remove])])
    })
    list.replaceChildren(...rows)
  }

  function endpoint(bot, schedule) {
    return '/api/bots/' + encodeURIComponent(bot) + '/schedules' + (schedule ? '/' + encodeURIComponent(schedule) : '')
  }

  function selectBot(id) {
    botId = id
    revision++
    polling = false
    rendered = ''
    list.replaceChildren()
    showError(listError, '')
    status.textContent = ''
    editor.hidden = !id
    loadForm(null)
  }

  async function poll() {
    if (!botId || busy || polling) return
    const request = ++revision
    polling = true
    try {
      const { schedules } = await api(endpoint(botId))
      if (request !== revision) return
      showError(listError, '')
      draw(schedules)
    } catch (err) {
      if (request === revision) showError(listError, err.message)
    } finally {
      if (request === revision) polling = false
    }
  }

  async function mutate(method, id, data, message) {
    if (!botId || busy) return
    const request = ++revision
    polling = false
    status.textContent = ''
    showError(bodyError, '')
    busy = fields.disabled = picker.disabled = true
    for (const button of list.querySelectorAll('button')) button.disabled = true
    try {
      const { schedules } = await api(endpoint(botId, id), { method, body: JSON.stringify(data) })
      if (request !== revision) return
      if (method === 'POST' || method === 'PUT' || (method === 'DELETE' && editId === id)) loadForm(null)
      draw(schedules)
      showError(listError, '')
      status.textContent = message
    } catch (err) {
      if (request === revision) showError(bodyError, err.message)
    } finally {
      busy = fields.disabled = false
      picker.disabled = !botId
      for (const button of list.querySelectorAll('button')) button.disabled = false
    }
  }

  picker.addEventListener('change', () => {
    if (dirty && !confirm('Discard unsaved schedule changes?')) {
      picker.value = botId
      return
    }
    selectBot(picker.value)
    poll()
  })
  form.addEventListener('input', () => { dirty = true; toggleFields() })
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    if (editingWindow && !confirm('Change this uptime window? Changing its date, time or repeat interval replaces pending actions. Saving does not stop a running bot.')) return
    const data = Object.fromEntries(new FormData(form))
    data.commands = data.commands.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    mutate(editId ? 'PUT' : 'POST', editId, data, editId ? 'Schedule updated.' : 'Schedule added.')
  })
  $('schedule-cancel').addEventListener('click', () => loadForm(null))

  return {
    refresh(bots) {
      if ($('app-view').hidden || $('panel-schedules').hidden || busy) return
      const key = JSON.stringify(bots.map(({ id, name }) => [id, name]))
      if (key !== optionsKey) {
        optionsKey = key
        const id = bots.some((bot) => bot.id === botId) ? botId : bots[0]?.id || ''
        picker.replaceChildren(...(bots.length ? bots.map((bot) => el('option', { value: bot.id, text: bot.name }))
          : [el('option', { value: '', text: 'No bots yet' })]))
        picker.value = id
        picker.disabled = !id
        if (id !== botId) selectBot(id)
      }
      poll()
    },
    reset() {
      optionsKey = ''
      picker.replaceChildren()
      selectBot('')
    }
  }
}
