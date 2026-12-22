'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { Client, createSerializer, states } = require('minecraft-protocol')
const protocolChat = require('minecraft-protocol/src/client/chat')
const mineflayerChat = require('mineflayer/lib/plugins/chat')
const registry = require('prismarine-registry')
const { installChatComponentNormalization, renderChatText } = require('../agent/chat-components')

const string = (value) => ({ type: 'string', value })
const compound = (value) => ({ type: 'compound', value })
const list = (value) => ({ type: 'list', value: { type: 'compound', value } })
const box = (value) => ({ '': value })
const coloredSuffix = list([box(string(' ')), { text: string('1 point'), color: string('yellow') }, box(string(' received!'))])
const nested = compound({ text: string(''), extra: list([box(string('You have')), box(coloredSuffix)]) })
const flat = compound({ text: string('You have'), extra: coloredSuffix })

function fixture(version = '1.21.8') {
  const wire = new Client(false, version)
  wire.state = states.PLAY
  wire.on('error', (err) => { throw err })
  const encoder = createSerializer({ isServer: true, version, state: states.PLAY })
  const bot = new EventEmitter()
  bot.registry = registry(version)
  bot.registry.chatFormattingById = [{ formatString: 'chat.type.text', parameters: ['sender', 'content'] }]
  bot.supportFeature = bot.registry.supportFeature
  bot._client = wire
  protocolChat(wire, {})
  mineflayerChat(bot, {})
  installChatComponentNormalization(wire, version)
  const seen = []
  bot.on('message', (message, position, sender) => {
    const shown = message.unsigned ?? message
    const text = position === 'game_info' ? shown.toString() : renderChatText(shown, bot.registry.language).text
    seen.push({ text, position, sender, original: message.toString() })
  })
  function receive(name, params) {
    wire.deserializer.write(encoder.createPacketBuffer({ name, params }))
    assert.equal(seen.length, 1, 'exactly one message event per decoded packet')
    return seen.pop()
  }
  return { wire, receive }
}

const { wire, receive } = fixture()
assert.equal(receive('system_chat', { content: nested, isActionBar: false }).text, 'You have 1 point received!')
assert.equal(wire._lastChatHistory.at(-1).message.decorated.value.extra.value.value[1][''].type, 'list')
assert.equal(receive('system_chat', { content: nested.value.extra, isActionBar: false }).text, 'You have 1 point received!')
assert.equal(receive('system_chat', { content: flat, isActionBar: false }).text, 'You have 1 point received!')
assert.equal(receive('system_chat', { content: compound({}), isActionBar: false }).text, '')
const overlay = receive('system_chat', { content: nested, isActionBar: true })
assert.equal(overlay.position, 'game_info')
assert.equal(overlay.text, 'You have')
const translated = compound({ translate: string('fixture.translation'), fallback: string('Result: %s'), with: list([box(coloredSuffix)]) })
assert.equal(receive('system_chat', { content: translated, isActionBar: false }).text, 'Result:  1 point received!')

const senderUuid = '11111111-1111-4111-8111-111111111111'
const player = receive('player_chat', {
  globalIndex: 0,
  senderUuid,
  index: 0,
  plainMessage: 'signed-body fixture',
  timestamp: 0n,
  salt: 0n,
  previousMessages: [],
  unsignedChatContent: nested,
  filterType: 0,
  type: { chatType: 0 },
  networkName: string('Tester')
})
assert.deepEqual(player, { text: '<Tester> You have 1 point received!', original: '<Tester> signed-body fixture', position: 'chat', sender: senderUuid })
assert.equal(wire._lastChatHistory.at(-1).message.plain, 'signed-body fixture')

const current = fixture('26.1.2')
function chain(chunks, tail) {
  return compound(chunks.reduceRight((child, text) => ({
    text: string(text), color: string('#aaaaaa'), ...(child ? { extra: list([child]) } : {})
  }), tail))
}
const prefix = ['Y', 'o', 'u', ' ', 'h', 'a', 'v', 'e', ' ']
const deep = chain([...prefix, '1 point', ' received!'])
const deepRow = current.receive('system_chat', { content: deep, isActionBar: false })
assert.equal(deepRow.original, 'You have ', 'fixture must exercise the upstream cutoff')
assert.equal(deepRow.text, 'You have 1 point received!')
assert.equal(current.receive('system_chat', { content: deep, isActionBar: true }).text, 'You have ')
const deepTranslation = chain(prefix, {
  translate: string('fixture.translation'), fallback: string('%2$s %1$s %%'),
  with: list([{ text: string('received!') }, { text: string('1 point') }])
})
assert.equal(current.receive('system_chat', { content: deepTranslation, isActionBar: false }).text, 'You have 1 point received! %')
const excessiveDepth = chain([...prefix, ...Array(65).fill('x')])
assert.equal(current.receive('system_chat', { content: excessiveDepth, isActionBar: false }).text, 'You have ')
const tooWide = chain(prefix, { text: string('not expanded'), extra: list(Array(257).fill({ text: string('x') })) })
assert.equal(current.receive('system_chat', { content: tooWide, isActionBar: false }).text, 'You have ')
const tooMuchText = chain([...prefix, 'x'.repeat(16_384)])
assert.equal(current.receive('system_chat', { content: tooMuchText, isActionBar: false }).text, 'You have ')
for (const placeholder of ['%1$s', '%1$%']) {
  const tooManySubstitutions = chain(prefix, {
    translate: string('fixture.translation'), fallback: string(placeholder.repeat(100)), with: list([{ text: string('x') }])
  })
  assert.equal(current.receive('system_chat', { content: tooManySubstitutions, isActionBar: false }).text, 'You have ', placeholder)
}
const longButAllowed = chain([...prefix, 'x'.repeat(5_000)])
assert.equal(current.receive('system_chat', { content: longButAllowed, isActionBar: false }).text.length, 4096)

const legacy = new EventEmitter()
installChatComponentNormalization(legacy, '1.20.2')
assert.equal(legacy.listenerCount('systemChat'), 0)
assert.equal(legacy.listenerCount('playerChat'), 0)
console.log('chat components tests passed')
