'use strict'

const minecraftData = require('minecraft-data')

// The Prismarine renderer stops at depth 8. Match that limit here so deeply
// nested components do not add unbounded traversal to the packet handler.
const MAX_CHAT_DEPTH = 8

function unboxLists(component, depth = 0) {
  if (depth > MAX_CHAT_DEPTH || !component || typeof component !== 'object') return false
  let changed = false
  if (Array.isArray(component)) {
    for (let i = 0; i < component.length; i++) {
      const item = component[i]
      // A heterogeneous NBT compound list boxes its non-compound members
      // under the empty name. Prismarine already handles primitive boxes, but
      // its sanitizer drops boxed lists before constructing the child message.
      if (Array.isArray(item?.['']) && Object.keys(item).length === 1) {
        component[i] = item['']
        changed = true
      }
      if (unboxLists(component[i], depth + 1)) changed = true
    }
  } else {
    for (const children of [component.extra, component.with]) {
      if (Array.isArray(children) && unboxLists(children, depth)) changed = true
    }
  }
  return changed
}

function restoreNestedLists(message) {
  // minecraft-protocol's NBT conversion emits compact JSON. Leave ordinary
  // messages on Mineflayer's normal path without a second JSON parse.
  if (typeof message !== 'string' || !message.includes('"":[')) return message
  let component
  try { component = JSON.parse(message) } catch { return message }
  return unboxLists(component) ? JSON.stringify(component) : message
}

function installChatComponentNormalization(client, version) {
  if (!client || !minecraftData(version)?.supportFeature('chatPacketsUseNbtComponents')) return
  // These events carry formatted JSON after NBT conversion and before the
  // Mineflayer parser. Do not modify raw packets or signed/plain player text.
  client.prependListener('systemChat', (data) => {
    if (data.positionId === 1) data.formattedMessage = restoreNestedLists(data.formattedMessage)
  })
  client.prependListener('playerChat', (data) => {
    for (const field of ['formattedMessage', 'unsignedContent', 'senderName', 'targetName']) {
      if (typeof data[field] === 'string') data[field] = restoreNestedLists(data[field])
    }
  })
}

const MAX_RENDER_DEPTH = 64
const MAX_RENDER_NODES = 256
const MAX_RENDER_INPUT = 16_384
const MAX_FORMAT_WORK = 262_144

function renderChatText(message, language) {
  if (!message?.extra?.length && !message?.with?.length) return message?.toString() ?? ''
  if (!language) return message.toString()

  // Keep Prismarine's own format, language and output limit. Only relax its
  // depth guard for a tree small enough to render safely. Its second argument
  // is the current recursion depth, not the maximum (pinned Prismarine 1.13).
  const pending = [[message, 0]]
  let depth = 0
  let available = MAX_RENDER_NODES - 1
  let input = MAX_RENDER_INPUT
  let formatWork = MAX_FORMAT_WORK
  while (pending.length) {
    const [node, level] = pending.pop()
    if (level > MAX_RENDER_DEPTH) return message.toString()
    depth = Math.max(level, depth)
    for (const part of [node.text, node.translate, node.fallback, node.selector, node.keybind, node.score?.name, node.score?.objective]) {
      if (typeof part === 'string') input -= part.length
    }
    if (input < 0) return message.toString()
    if (node.text == null && typeof node.translate === 'string') {
      const format = (Object.hasOwn(language, node.translate) ? language[node.translate] : undefined) ?? node.fallback ?? node.translate
      if (typeof format !== 'string' || format.length > MAX_RENDER_INPUT) return message.toString()
      formatWork -= format.length
      // Match Prismarine 1.13 format.js: only a bare %% is a literal percent.
      // Each other match can expand to a maximum-length upstream result.
      for (const part of format.matchAll(/%(?:\d+\$)?[s%]/g)) {
        if (part[0] !== '%%') formatWork -= 4096
        if (formatWork < 0) return message.toString()
      }
      if (formatWork < 0) return message.toString()
    }
    for (const children of [node.extra, node.with]) {
      if (!children?.length) continue
      available -= children.length
      if (available < 0) return message.toString()
      for (const child of children) pending.push([child, level + 1])
    }
  }
  return depth > MAX_CHAT_DEPTH ? message.toString(language, MAX_CHAT_DEPTH - depth) : message.toString()
}

module.exports = { installChatComponentNormalization, renderChatText }
