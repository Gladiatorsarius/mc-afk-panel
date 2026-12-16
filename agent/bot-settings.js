'use strict'

const STATE_VERSION = 2

function defaultBotSettings() {
  return {
    joinDelayMs: null,
    extraCommands: [],
    antiIdle: false,
    webhookUrl: '',
    detailedLogs: false
  }
}

function isNewerState(state) {
  return Number(state && state.version) > STATE_VERSION
}

function migrateBotSettings(state) {
  if (isNewerState(state)) return
  const legacy = state.settings || {}
  const defaults = defaultBotSettings()
  for (const bot of state.bots) {
    const current = bot.settings && typeof bot.settings === 'object' ? bot.settings : {}
    bot.settings = {
      ...current,
      joinDelayMs: current.joinDelayMs !== undefined ? current.joinDelayMs :
        (legacy.joinDelayMs !== undefined ? legacy.joinDelayMs : defaults.joinDelayMs),
      extraCommands: Array.isArray(current.extraCommands) ? [...current.extraCommands] :
        (Array.isArray(legacy.extraCommands) ? [...legacy.extraCommands] : []),
      antiIdle: current.antiIdle !== undefined ? current.antiIdle : legacy.antiIdle === true,
      webhookUrl: current.webhookUrl !== undefined ? current.webhookUrl :
        (typeof legacy.webhookUrl === 'string' ? legacy.webhookUrl : ''),
      detailedLogs: current.detailedLogs !== undefined ? current.detailedLogs : legacy.detailedLogs === true
    }
  }
  const settings = { ...legacy }
  for (const key of ['joinDelayMs', 'extraCommands', 'antiIdle', 'webhookUrl', 'detailedLogs']) delete settings[key]
  settings.staggerMs = legacy.staggerMs === undefined ? 2000 : legacy.staggerMs
  state.settings = settings
  state.version = STATE_VERSION
}

module.exports = { STATE_VERSION, defaultBotSettings, isNewerState, migrateBotSettings }
