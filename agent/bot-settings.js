'use strict'

function defaultBotSettings() {
  return {
    joinDelayMs: null,
    extraCommands: [],
    antiIdle: false,
    webhookUrl: '',
    detailedLogs: false
  }
}

function migrateBotSettings(state) {
  const legacy = state.settings || {}
  const defaults = defaultBotSettings()
  for (const bot of state.bots) {
    const current = bot.settings && typeof bot.settings === 'object' ? bot.settings : {}
    bot.settings = {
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
  state.settings = { staggerMs: legacy.staggerMs === undefined ? 2000 : legacy.staggerMs }
  state.version = 2
}

module.exports = { defaultBotSettings, migrateBotSettings }
