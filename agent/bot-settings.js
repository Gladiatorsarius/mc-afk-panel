'use strict'

const STATE_VERSION = 2
const LEGACY_SETTINGS = ['joinDelayMs', 'extraCommands', 'antiIdle', 'webhookUrl', 'detailedLogs']

function defaultBotSettings() {
  return {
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
      webhookUrl: current.webhookUrl !== undefined ? current.webhookUrl :
        (typeof legacy.webhookUrl === 'string' ? legacy.webhookUrl : defaults.webhookUrl),
      detailedLogs: current.detailedLogs !== undefined ? current.detailedLogs : legacy.detailedLogs === true
    }
    for (const key of ['joinDelayMs', 'extraCommands', 'antiIdle']) delete bot.settings[key]
    delete bot.joinCommand
  }
  const settings = { ...legacy }
  for (const key of LEGACY_SETTINGS) delete settings[key]
  settings.staggerMs = legacy.staggerMs === undefined ? 2000 : legacy.staggerMs
  state.settings = settings
  state.version = STATE_VERSION
}

module.exports = { STATE_VERSION, defaultBotSettings, isNewerState, migrateBotSettings }
