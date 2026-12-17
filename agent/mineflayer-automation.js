'use strict'

const { RunCancelled } = require('./automation-engine')

function reasonText(value) {
  if (value == null) return ''
  if (typeof value === 'string') return value
  try { return JSON.stringify(value) } catch { return String(value) }
}

function position(value) {
  if (!value) return null
  return { x: Number(value.x) || 0, y: Number(value.y) || 0, z: Number(value.z) || 0 }
}

function entityMeta(entity) {
  if (!entity) return {}
  return {
    entityId: entity.id,
    entityType: entity.name || entity.type || '',
    entityName: entity.username || entity.displayName || entity.name || '',
    position: position(entity.position)
  }
}

function itemMeta(item) {
  if (!item) return { item: null, itemCount: 0 }
  return { item: item.name || String(item.type || ''), itemCount: item.count || 0 }
}

function distance(client, point) {
  if (!client.entity || !client.entity.position || !point || typeof point.distanceTo !== 'function') return Infinity
  return client.entity.position.distanceTo(point)
}

function attachSession(manager, bot, client) {
  const session = {
    bot,
    client,
    listeners: [],
    timers: new Set(),
    waiters: new Set(),
    closed: false,
    spawned: false,
    died: false,
    thresholds: new Map(),
    areas: new Map(),
    cooldowns: new Map(),
    intervals: new Map(),
    lastTime: null,
    actionChain: Promise.resolve(),
    syntheticSound: false,
    toggleControls: new Set(),
    togglePhysicsPrevious: null
  }

  function on(event, handler) {
    const guarded = (...args) => {
      if (session.closed) return
      try {
        const result = handler(...args)
        if (result && typeof result.catch === 'function') {
          result.catch((err) => manager.logBot(bot, `automation event failed: ${err.message}`))
        }
      } catch (err) {
        manager.logBot(bot, `automation event failed: ${err.message}`)
      }
    }
    client.on(event, guarded)
    session.listeners.push([event, guarded])
  }

  session.cleanup = () => {
    if (session.closed) return
    session.closed = true
    for (const timer of session.timers) clearTimeout(timer)
    session.timers.clear()
    for (const [event, handler] of session.listeners) client.removeListener(event, handler)
    session.listeners.length = 0
  }

  session.enqueue = (run, action) => {
    const result = session.actionChain.catch(() => {}).then(() => {
      if (run.cancelled) throw new RunCancelled()
      if (session.closed || manager.sessions.get(bot.id) !== session) throw new Error('bot disconnected')
      return action()
    })
    session.actionChain = result.catch(() => {})
    return result
  }

  on('spawn', () => {
    if (!session.spawned) {
      session.spawned = true
      const timer = setTimeout(() => {
        session.timers.delete(timer)
        if (!session.closed) manager.dispatch(bot, session, 'bot_joined', { username: client.username || bot.name })
      }, manager.joinDelay())
      session.timers.add(timer)
      return
    }
    if (session.died) {
      session.died = false
      manager.dispatch(bot, session, 'post_death_spawn', { username: client.username || bot.name })
    }
  })

  on('death', () => {
    session.died = true
    manager.dispatch(bot, session, 'bot_died', { username: client.username || bot.name })
  })

  on('respawn', () => {
    if (!session.died) {
      manager.dispatch(bot, session, 'dimension_changed', {
        username: client.username || bot.name,
        dimension: client.game && client.game.dimension ? String(client.game.dimension) : ''
      })
    }
  })

  on('kicked', (reason) => {
    manager.dispatch(bot, session, 'bot_kicked', { reason: reasonText(reason).slice(0, 2000) })
  })

  on('end', (reason) => manager.clientEnded(bot, session, reasonText(reason)))

  on('chat', (username, message) => manager.chatEvent(bot, session, 'public', String(username || ''), String(message || '')))
  on('whisper', (username, message) => manager.chatEvent(bot, session, 'whisper', String(username || ''), String(message || '')))
  on('messagestr', (message, positionName) => {
    if (positionName === 'system') manager.dispatch(bot, session, 'system_message', { text: String(message) })
  })
  on('actionBar', (message) => manager.dispatch(bot, session, 'action_bar', {
    text: message && typeof message.toString === 'function' ? message.toString() : String(message || '')
  }))
  on('title', (message, kind) => manager.dispatch(bot, session, 'title_message', {
    text: message && typeof message.toString === 'function' ? message.toString() : String(message || ''),
    kind: kind || 'title'
  }))
  on('playerJoined', (player) => manager.dispatch(bot, session, 'player_joined', {
    player: player && player.username ? player.username : ''
  }))
  on('playerLeft', (player) => manager.dispatch(bot, session, 'player_left', {
    player: player && player.username ? player.username : ''
  }))
  on('entitySpawn', (entity) => {
    if (!entity || entity === client.entity || (client.entity && entity.id === client.entity.id)) return
    const entityDistance = client.entity && client.entity.position && entity.position
      ? client.entity.position.distanceTo(entity.position)
      : null
    manager.dispatch(bot, session, 'entity_nearby', {
      ...entityMeta(entity),
      distance: entityDistance
    })
  })
  on('health', () => {
    manager.thresholdEvent(bot, session, 'health', Number(client.health))
    manager.thresholdEvent(bot, session, 'food', Number(client.food))
  })
  on('breath', () => manager.thresholdEvent(bot, session, 'oxygen', Number(client.oxygenLevel)))
  on('playerCollect', (collector, collected) => {
    if (!client.entity || !collector || collector.id !== client.entity.id) return
    manager.dispatch(bot, session, 'item_collected', {
      ...entityMeta(collected),
      ...itemMeta(collected && collected.item)
    })
  })
  on('heldItemChanged', (item) => manager.dispatch(bot, session, 'held_item_changed', itemMeta(item)))
  on('blockUpdate', (oldBlock, newBlock) => manager.dispatch(bot, session, 'block_changed', {
    oldBlock: oldBlock && oldBlock.name ? oldBlock.name : null,
    newBlock: newBlock && newBlock.name ? newBlock.name : null,
    position: position(newBlock && newBlock.position ? newBlock.position : oldBlock && oldBlock.position)
  }))
  on('windowOpen', (window) => {
    let title = ''
    try { title = window && window.title ? JSON.stringify(window.title) : '' } catch {}
    manager.dispatch(bot, session, 'container_opened', {
      windowType: window && window.type ? String(window.type) : '',
      title
    })
  })
  on('move', () => manager.areaEvent(bot, session))
  on('forcedMove', () => manager.areaEvent(bot, session))

  on('soundEffectHeard', (name, point, volume, pitch) => {
    session.syntheticSound = true
    queueMicrotask(() => { session.syntheticSound = false })
    manager.soundEvent(bot, session, {
      sound: String(name || ''),
      soundId: null,
      category: null,
      position: position(point),
      distance: distance(client, point),
      volume: Number(volume),
      pitch: Number(pitch)
    })
  })
  on('hardcodedSoundEffectHeard', (id, category, point, volume, pitch) => {
    if (session.syntheticSound) return
    manager.soundEvent(bot, session, {
      sound: null,
      soundId: Number(id),
      category: String(category ?? ''),
      position: position(point),
      distance: distance(client, point),
      volume: Number(volume),
      pitch: Number(pitch)
    })
  })

  return session
}

function inventoryItem(client, name) {
  const wanted = String(name || '').replace(/^minecraft:/, '')
  return client.inventory && typeof client.inventory.items === 'function'
    ? client.inventory.items().find((item) => item && String(item.name).replace(/^minecraft:/, '') === wanted)
    : null
}

function registryItem(client, name) {
  const wanted = String(name || '').replace(/^minecraft:/, '')
  const registry = client.registry || {}
  const byName = registry.itemsByName || {}
  return byName[wanted] || byName[`minecraft:${wanted}`] || inventoryItem(client, wanted)
}

function botOperand(client, path, itemName) {
  if (!client) throw new Error(`live bot state unavailable: ${path}`)
  if (path === 'health') return Number(client.health)
  if (path === 'food') return Number(client.food)
  if (path === 'foodSaturation') return Number(client.foodSaturation)
  if (path === 'oxygenLevel') return Number(client.oxygenLevel)
  if (path === 'quickBarSlot') return Number(client.quickBarSlot)
  if (path === 'heldItem') return client.heldItem && client.heldItem.name ? client.heldItem.name : null
  if (path === 'inventoryOpen') {
    const window = client.currentWindow
    return Boolean(client.automationInventoryOpen || window === client.inventory || (window && ['inventory', 'minecraft:inventory', 'generic.inventory'].includes(String(window.type || ''))))
  }
  if (path === 'containerOpen') return Boolean(client.currentWindow && client.currentWindow !== client.inventory)
  if (path === 'inventory.freeSlots') {
    if (!client.inventory || typeof client.inventory.emptySlotCount !== 'function') throw new Error('inventory unavailable')
    return client.inventory.emptySlotCount()
  }
  const definition = registryItem(client, itemName)
  if (!definition) throw new Error(`unknown item: ${itemName}`)
  const wanted = String(itemName).replace(/^minecraft:/, '')
  const start = client.inventory && Number.isInteger(client.inventory.inventoryStart) ? client.inventory.inventoryStart : 9
  const end = client.inventory && Number.isInteger(client.inventory.inventoryEnd) ? client.inventory.inventoryEnd : 45
  const slots = client.inventory && Array.isArray(client.inventory.slots) ? client.inventory.slots.slice(start, end) : []
  const matching = slots.filter((item) => item && String(item.name).replace(/^minecraft:/, '') === wanted)
  if (path === 'inventory.count') return matching.reduce((sum, item) => sum + item.count, 0)
  if (path === 'inventory.freeCapacity') {
    const stackSize = Number(definition.stackSize || (matching[0] && matching[0].stackSize))
    if (!Number.isInteger(stackSize) || stackSize < 1) throw new Error(`stack size unavailable: ${itemName}`)
    return slots.reduce((sum, item) => {
      if (!item) return sum + stackSize
      if (String(item.name).replace(/^minecraft:/, '') !== wanted) return sum
      return sum + Math.max(0, stackSize - item.count)
    }, 0)
  }
  throw new Error(`unknown bot operand: ${path}`)
}

function point(client, x, y, z) {
  const base = client.entity && client.entity.position
    ? client.entity.position
    : client.spawnPoint
  if (!base || typeof base.clone !== 'function') throw new Error('bot position unavailable')
  const result = base.clone()
  if (typeof result.set === 'function') result.set(x, y, z)
  else { result.x = x; result.y = y; result.z = z }
  return result
}

function blockAt(client, config) {
  const block = client.blockAt(point(client, config.x, config.y, config.z))
  if (!block) throw new Error('block not found or not loaded')
  return block
}

function nearestEntity(client, name, maxDistance = 16) {
  const wanted = String(name || '').toLowerCase()
  const entity = client.nearestEntity((candidate) => {
    if (!candidate || candidate === client.entity) return false
    if (client.entity && client.entity.position && candidate.position && candidate.position.distanceTo(client.entity.position) > maxDistance) return false
    if (!wanted) return true
    return [candidate.username, candidate.displayName, candidate.name, candidate.type]
      .some((value) => String(value || '').toLowerCase() === wanted)
  })
  if (!entity) throw new Error(`entity not found${name ? `: ${name}` : ''}`)
  return entity
}

function withActionTimeout(manager, run, session, promise, milliseconds, cleanup) {
  if (run.dryRun) return Promise.resolve()
  let timer
  let cancel
  const timeout = new Promise((resolve, reject) => {
    const fail = (err) => {
      try { if (cleanup) cleanup() } catch {}
      reject(err)
    }
    timer = setTimeout(() => fail(new Error(`action timed out after ${milliseconds} ms`)), milliseconds)
    cancel = () => {
      clearTimeout(timer)
      fail(new RunCancelled())
    }
    run.cleanup.add(cancel)
  })
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    clearTimeout(timer)
    run.cleanup.delete(cancel)
  })
}

async function coreAction(manager, run, node, session) {
  const { action, config } = node
  const client = session && session.client
  const resolved = (value) => manager.engine.resolveTemplate(run, String(value ?? ''))
  const dry = (text) => manager.engine.log(run, `Would ${text}`, { nodeId: node.id, action })
  const physical = async (description, operation) => {
    const summary = resolved(description)
    if (run.dryRun) return dry(summary)
    if (!client) throw new Error(`${action} requires an online bot`)
    await session.enqueue(run, operation)
  }
  const toggleControl = (control) => physical(`toggle ${control}`, async () => {
    const next = !(client.controlState && client.controlState[control])
    if (session.toggleControls.size === 0) session.togglePhysicsPrevious = client.physicsEnabled
    if (next) session.toggleControls.add(control)
    else session.toggleControls.delete(control)
    client.setControlState(control, next)
    client.physicsEnabled = session.toggleControls.size ? true : session.togglePhysicsPrevious
  })
  const pulseControl = (control, durationMs) => {
    const previous = client && client.physicsEnabled
    const previousControl = client && client.controlState ? Boolean(client.controlState[control]) : false
    if (run.dryRun) return manager.engine.wait(run, durationMs).then(() => dry(`${control} for ${durationMs} ms`))
    return physical(`${control} for ${durationMs} ms`, async () => {
      client.physicsEnabled = true
      try {
        client.setControlState(control, true)
        await manager.engine.wait(run, durationMs)
      } finally {
        try { client.setControlState(control, previousControl) } catch {}
        client.physicsEnabled = previous
      }
    })
  }

  switch (action) {
    case 'chat': {
      const text = resolved(config.text)
      manager.validateChat(text)
      if (text.startsWith('/')) manager.authorizeCommand(run, config, config.text, text)
      if (run.dryRun) return dry(`send chat: ${text}`)
      if (!client) throw new Error('chat requires an online bot')
      client.chat(text)
      manager.engine.log(run, `Sent chat: ${text}`, { nodeId: node.id })
      return
    }
    case 'whisper': {
      const target = resolved(config.target)
      const text = resolved(config.text)
      manager.validateChat(text)
      if (!target) throw new Error('whisper target is required')
      if (run.dryRun) return dry(`whisper ${target}: ${text}`)
      if (!client) throw new Error('whisper requires an online bot')
      client.whisper(target, text)
      manager.engine.log(run, `Whispered ${target}: ${text}`, { nodeId: node.id })
      return
    }
    case 'command': return manager.commandAction(run, node, session)
    case 'look':
      return physical(`look at ${config.target === 'entity' ? config.entity : `${config.x},${config.y},${config.z}`}`, async () => {
        if (config.target === 'entity') {
          const entity = nearestEntity(client, resolved(config.entity), config.maxDistance)
          await client.lookAt(entity.position, true)
        } else {
          await client.lookAt(point(client, config.x, config.y, config.z), true)
        }
      })
    case 'random_look':
      return physical('look in a random direction', () => client.look(Math.random() * Math.PI * 2, (Math.random() - 0.5) * Math.PI, true))
    case 'left_click':
      return physical('swing right arm', () => client.swingArm('right'))
    case 'right_click':
      return physical('activate held item', () => client.activateItem(false))
    case 'toggle_sneak':
      return toggleControl('sneak')
    case 'toggle_sprint':
      return toggleControl('sprint')
    case 'jump':
      return pulseControl('jump', config.durationMs)
    case 'forward':
      return pulseControl('forward', config.durationMs)
    case 'backward':
      return pulseControl('back', config.durationMs)
    case 'hold_sneak':
      return pulseControl('sneak', config.durationMs)
    case 'ctrl':
      return pulseControl('sprint', config.durationMs)
    case 'open_inventory':
      return physical('open player inventory screen', async () => {
        // Java has no serverbound open-inventory packet; track the headless screen locally.
        client.automationInventoryOpen = true
      })
    case 'hotbar_slot':
      return physical(`select hotbar slot ${config.slot}`, () => client.setQuickBarSlot(Number(config.slot) - 1))
    case 'swap_offhand':
      return physical('swap held item with off-hand item', async () => {
        const hand = client.getEquipmentDestSlot('hand')
        const offhand = client.getEquipmentDestSlot('off-hand')
        await client.moveSlotItem(hand, offhand)
      })
    case 'move': {
      const previous = client && client.physicsEnabled
      if (run.dryRun) await manager.engine.wait(run, config.durationMs)
      return physical(`move ${config.control} for ${config.durationMs} ms`, async () => {
        client.physicsEnabled = true
        try {
          client.setControlState(config.control, true)
          await manager.engine.wait(run, config.durationMs)
        } finally {
          try { client.clearControlStates() } catch {}
          client.physicsEnabled = previous
        }
      })
    }
    case 'select_slot':
      return physical(`select hotbar slot ${config.slot}`, () => client.setQuickBarSlot(config.slot))
    case 'equip':
      return physical(`equip ${config.item}`, async () => {
        const item = inventoryItem(client, resolved(config.item))
        if (!item) throw new Error(`item not in inventory: ${config.item}`)
        await client.equip(item, config.destination)
      })
    case 'unequip':
      return physical(`unequip ${config.destination}`, () => client.unequip(config.destination))
    case 'drop_item':
      return physical(`drop ${config.count} × ${config.item}`, async () => {
        const item = inventoryItem(client, resolved(config.item))
        if (!item) throw new Error(`item not in inventory: ${config.item}`)
        await client.toss(item.type, null, Math.min(config.count, item.count))
      })
    case 'window_click':
      return physical(`${config.button}-click window slot ${config.slot}`, async () => {
        if (!client.currentWindow) throw new Error('no open container or GUI')
        if (client.simpleClick && typeof client.simpleClick[config.button === 'left' ? 'leftMouse' : 'rightMouse'] === 'function') {
          await client.simpleClick[config.button === 'left' ? 'leftMouse' : 'rightMouse'](config.slot)
        } else {
          await client.clickWindow(config.slot, config.button === 'left' ? 0 : 1, 0)
        }
      })
    case 'activate_block':
      return physical(`activate block at ${config.x},${config.y},${config.z}`, () => client.activateBlock(blockAt(client, config)))
    case 'open_container':
      return physical(`open container at ${config.x},${config.y},${config.z}`, async () => {
        const operation = Promise.resolve().then(() => client.openContainer(blockAt(client, config)))
        await withActionTimeout(manager, run, session, operation, config.timeoutMs, () => {
          if (client.currentWindow) client.closeWindow(client.currentWindow)
        })
      })
    case 'transfer_items':
      return physical(`transfer ${config.count} × ${config.item}`, async () => {
        const item = inventoryItem(client, resolved(config.item)) || registryItem(client, resolved(config.item))
        if (!item) throw new Error(`unknown item: ${config.item}`)
        const window = client.currentWindow || client.inventory
        await client.transfer({
          window,
          itemType: item.type || item.id,
          metadata: null,
          count: config.count,
          sourceStart: config.sourceStart,
          sourceEnd: config.sourceEnd,
          destStart: config.destStart,
          destEnd: config.destEnd
        })
      })
    case 'close_window':
      return physical('close current container or GUI', async () => {
        client.automationInventoryOpen = false
        if (client.currentWindow) await client.closeWindow(client.currentWindow)
      })
    case 'swing_arm':
      return physical(`swing ${config.hand} arm`, () => client.swingArm(config.hand))
    case 'activate_item':
      return physical(`activate ${config.offhand ? 'off-hand' : 'held'} item`, () => client.activateItem(config.offhand))
    case 'respawn':
      return physical('respawn', () => client.respawn())
    case 'sleep':
      return physical(`sleep in bed at ${config.x},${config.y},${config.z}`, async () => {
        await withActionTimeout(manager, run, session, client.sleep(blockAt(client, config)), config.timeoutMs, () => client.wake())
      })
    case 'wake':
      return physical('wake', () => client.wake())
    case 'resource_pack':
      return physical(`${config.decision} latest resource pack`, () => {
        if (config.decision === 'accept') client.acceptResourcePack()
        else client.denyResourcePack()
      })
    case 'dig':
      return physical(`dig block at ${config.x},${config.y},${config.z}`, async () => {
        await withActionTimeout(manager, run, session, client.dig(blockAt(client, config)), config.timeoutMs, () => client.stopDigging())
      })
    case 'place':
      return physical(`place against block at ${config.x},${config.y},${config.z}`, async () => {
        const face = point(client, config.faceX, config.faceY, config.faceZ)
        await withActionTimeout(manager, run, session, client.placeBlock(blockAt(client, config), face), config.timeoutMs)
      })
    case 'attack':
      return physical(`attack ${config.entity || 'nearest entity'}`, () => client.attack(nearestEntity(client, resolved(config.entity), config.maxDistance)))
    case 'consume':
      return physical('consume held item', async () => {
        await withActionTimeout(manager, run, session, client.consume(), config.timeoutMs, () => client.deactivateItem())
      })
    case 'fish':
      return physical('fish', async () => {
        await withActionTimeout(manager, run, session, client.fish(), config.timeoutMs, () => client.deactivateItem())
      })
    case 'pathfinder_go_to':
      return physical(`pathfind to ${config.x},${config.y},${config.z}`, async () => {
        const { goals } = manager.optionalPlugin('mineflayer-pathfinder', client)
        if (!client.pathfinder) throw new Error('mineflayer-pathfinder is not loaded on this bot')
        await withActionTimeout(manager, run, session,
          client.pathfinder.goto(new goals.GoalNear(config.x, config.y, config.z, config.range)), config.timeoutMs,
          () => client.pathfinder.stop())
      })
    case 'pathfinder_follow':
      return physical(`follow ${config.entity || 'nearest entity'}`, async () => {
        const { goals } = manager.optionalPlugin('mineflayer-pathfinder', client)
        if (!client.pathfinder) throw new Error('mineflayer-pathfinder is not loaded on this bot')
        const entity = nearestEntity(client, resolved(config.entity), config.maxDistance)
        client.pathfinder.setGoal(new goals.GoalFollow(entity, config.distance), true)
      })
    case 'pathfinder_patrol': {
      const points = String(config.points).split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
        const values = line.split(',').map(Number)
        if (values.length !== 3 || values.some((value) => !Number.isFinite(value))) throw new Error(`invalid patrol point: ${line}`)
        return values
      })
      if (!points.length) throw new Error('at least one patrol point is required')
      return physical(`patrol ${points.length} points for at most ${config.maxIterations} passes`, async () => {
        const { goals } = manager.optionalPlugin('mineflayer-pathfinder', client)
        if (!client.pathfinder) throw new Error('mineflayer-pathfinder is not loaded on this bot')
        for (let pass = 0; pass < config.maxIterations; pass += 1) {
          for (const [x, y, z] of points) {
            if (run.cancelled) throw new RunCancelled()
            await withActionTimeout(manager, run, session,
              client.pathfinder.goto(new goals.GoalNear(x, y, z, config.range)), config.timeoutMs,
              () => client.pathfinder.stop())
          }
        }
      })
    }
    case 'collect_block':
      return physical(`collect block at ${config.x},${config.y},${config.z}`, async () => {
        manager.optionalPlugin('mineflayer-collectblock', client)
        if (!client.collectblock) throw new Error('mineflayer-collectblock is not loaded on this bot')
        await withActionTimeout(manager, run, session, client.collectblock.collect(blockAt(client, config)), config.timeoutMs,
          () => { if (typeof client.collectblock.cancelTask === 'function') client.collectblock.cancelTask() })
      })
    default: return false
  }
  return true
}

module.exports = {
  attachSession,
  botOperand,
  coreAction,
  entityMeta,
  itemMeta,
  position,
  reasonText
}
