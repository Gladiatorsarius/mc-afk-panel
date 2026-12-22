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

// minecraft-protocol supplies compact JSON. Prismarine preserves string
// boxes but drops unsupported empty-name values and rounds numeric boxes.
// Inspect the normalized form so successfully restored lists stay eligible.
function hasAmbiguousBox(message) {
  return typeof message === 'string' &&
    (message.length > MAX_RENDER_INPUT || /"":(?!")/.test(message))
}

function installChatComponentNormalization(client, version) {
  if (!client || !minecraftData(version)?.supportFeature('chatPacketsUseNbtComponents')) return
  let pending
  function track(position, complete) {
    const packet = { position, complete }
    pending = packet
    // Mineflayer emits 'message' synchronously from these packet listeners.
    // Drop a marker if the packet does not produce the expected message.
    queueMicrotask(() => { if (pending === packet) pending = null })
  }
  // These events carry formatted JSON after NBT conversion and before the
  // Mineflayer parser. Do not modify raw packets or signed/plain player text.
  client.prependListener('systemChat', (data) => {
    if (data.positionId === 1) {
      data.formattedMessage = restoreNestedLists(data.formattedMessage)
      track('system', !hasAmbiguousBox(data.formattedMessage))
    } else {
      pending = null
    }
  })
  client.prependListener('playerChat', (data) => {
    let complete = true
    for (const field of ['formattedMessage', 'unsignedContent', 'senderName', 'targetName']) {
      if (typeof data[field] === 'string') {
        data[field] = restoreNestedLists(data[field])
        if (hasAmbiguousBox(data[field])) complete = false
      }
    }
    track('chat', complete)
  })
  return (position) => {
    const complete = pending?.position === position && pending?.complete === true
    pending = null
    return complete
  }
}

const MAX_RENDER_DEPTH = 64
const MAX_RENDER_NODES = 256
const MAX_RENDER_INPUT = 16_384
const MAX_FORMAT_WORK = 262_144
const PRISMARINE_CHAT_LENGTH = 4096

function isParsedComponent(message) {
  return message?.json != null && typeof message.json === 'object' &&
    !Object.hasOwn(message, 'toString') && typeof message.toString === 'function' && message.toString !== Object.prototype.toString
}

// Prismarine caps every node's text, not just the final string. A short
// translated result can therefore hide a clipped argument. Check a bounded
// upper estimate before treating the render as a complete text identity.
function fitsTextLimit(nodes) {
  const lengths = new Map()
  for (let i = nodes.length - 1; i >= 0; i--) {
    const [node, format] = nodes[i]
    if (!isParsedComponent(node)) return false
    let length = 0
    if (typeof node.text === 'string' || typeof node.text === 'number') length = String(node.text).length
    else if (format !== undefined) {
      const args = node.with ?? []
      let next = 0
      length = format.length
      for (const part of format.matchAll(/%(?:(\d+)\$)?[s%]/g)) {
        const replacement = part[0] === '%%' ? 1 : lengths.get(args[part[1] ? Number.parseInt(part[1]) - 1 : next++]) ?? 0
        length += replacement - part[0].length
      }
    } else if (typeof node.selector === 'string') length = node.selector.length
    else if (typeof node.keybind === 'string') length = node.keybind.length
    else if (node.score?.name && node.score?.objective) {
      const { name, objective } = node.score
      if (![name, objective].every((value) => typeof value === 'string' || typeof value === 'number')) return false
      length = 9 + String(name).length + String(objective).length
    }
    for (const child of node.extra ?? []) length += lengths.get(child)
    if (length >= PRISMARINE_CHAT_LENGTH) return false
    lengths.set(node, length)
  }
  return true
}

function renderChatText(message, language) {
  const fallback = () => ({ text: message?.toString() ?? '', complete: false })
  if (!message?.extra?.length && !message?.with?.length) {
    const text = message?.toString() ?? ''
    return { text, complete: (typeof message === 'string' || isParsedComponent(message)) && text.length < PRISMARINE_CHAT_LENGTH }
  }
  if (!language) return fallback()

  // Keep Prismarine's own format, language and output limit. Only relax its
  // depth guard for a tree small enough to render safely. Its second argument
  // is the current recursion depth, not the maximum (pinned Prismarine 1.13).
  const pending = [[message, 0]]
  const nodes = []
  let depth = 0
  let available = MAX_RENDER_NODES - 1
  let input = MAX_RENDER_INPUT
  let formatWork = MAX_FORMAT_WORK
  while (pending.length) {
    const [node, level] = pending.pop()
    if (level > MAX_RENDER_DEPTH) return fallback()
    depth = Math.max(level, depth)
    for (const part of [node.text, node.translate, node.fallback, node.selector, node.keybind, node.score?.name, node.score?.objective]) {
      if (typeof part === 'string') input -= part.length
    }
    if (input < 0) return fallback()
    let format
    if (node.text == null && typeof node.translate === 'string') {
      format = (Object.hasOwn(language, node.translate) ? language[node.translate] : undefined) ?? node.fallback ?? node.translate
      if (typeof format !== 'string' || format.length > MAX_RENDER_INPUT) return fallback()
      formatWork -= format.length
      // Match Prismarine 1.13 format.js: only a bare %% is a literal percent.
      // Each other match can expand to a maximum-length upstream result.
      for (const part of format.matchAll(/%(?:\d+\$)?[s%]/g)) {
        if (part[0] !== '%%') formatWork -= PRISMARINE_CHAT_LENGTH
        if (formatWork < 0) return fallback()
      }
      if (formatWork < 0) return fallback()
    }
    nodes.push([node, format])
    for (const children of [node.extra, node.with]) {
      if (!children?.length) continue
      available -= children.length
      if (available < 0) return fallback()
      for (const child of children) pending.push([child, level + 1])
    }
  }
  const text = depth > MAX_CHAT_DEPTH ? message.toString(language, MAX_CHAT_DEPTH - depth) : message.toString()
  return { text, complete: text.length < PRISMARINE_CHAT_LENGTH && fitsTextLimit(nodes) }
}

module.exports = { installChatComponentNormalization, renderChatText }
