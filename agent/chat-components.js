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

module.exports = { installChatComponentNormalization }
