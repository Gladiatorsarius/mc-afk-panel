'use strict'

const STATE_VERSION = 4

function defaultBotSettings() {
  return {
    joinDelayMs: null,
    extraCommands: [],
    antiIdle: false,
    webhookUrl: '',
    earningsEnabled: false,
    earningsCommand: '',
    earningsPattern: '',
    earningsIntervalSeconds: 300,
    version: null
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
      earningsEnabled: current.earningsEnabled === true,
      earningsCommand: typeof current.earningsCommand === 'string' ? current.earningsCommand : '',
      earningsPattern: typeof current.earningsPattern === 'string' ? current.earningsPattern : '',
      earningsIntervalSeconds: Number.isInteger(current.earningsIntervalSeconds) ? current.earningsIntervalSeconds : 300,
      version: current.version !== undefined ? current.version : defaults.version
    }
    delete bot.settings.detailedLogs
  }
  // The per-server accepted-version probe snapshot is gone; bots pick their own
  // version now, so nothing about a server's history decides what they may use.
  for (const server of state.servers || []) delete server.versionCheck
  const settings = { ...legacy }
  for (const key of ['joinDelayMs', 'extraCommands', 'antiIdle', 'webhookUrl', 'detailedLogs']) delete settings[key]
  settings.staggerMs = legacy.staggerMs === undefined ? 2000 : legacy.staggerMs
  state.settings = settings
  state.version = STATE_VERSION
}

module.exports = { STATE_VERSION, defaultBotSettings, isNewerState, migrateBotSettings }
