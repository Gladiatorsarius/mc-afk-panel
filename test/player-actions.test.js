'use strict'

const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const { AutomationManager } = require('../agent/automations')
const { CATALOG } = require('../agent/automation-catalog')
const { botOperand } = require('../agent/mineflayer-automation')

const EXPECTED = ['left_click', 'right_click', 'toggle_sneak', 'toggle_sprint', 'jump', 'forward', 'backward', 'hold_sneak', 'ctrl', 'open_inventory', 'hotbar_slot', 'swap_offhand']

class FakeClient extends EventEmitter {
  constructor() {
    super()
    this.username = 'FakeBot'
    this.health = 20
    this.food = 20
    this.physicsEnabled = false
    this.controlState = { sneak: false, sprint: false, jump: false, forward: false, back: false }
    this.quickBarSlot = 0
    this.currentWindow = null
    this.inventory = { slots: [], items: () => [], emptySlotCount: () => 36 }
    this.calls = []
  }
  swingArm(hand) { this.calls.push(['swing', hand]) }
  activateItem(offhand) { this.calls.push(['activate', offhand]) }
  setControlState(control, state) { this.controlState[control] = state; this.calls.push(['control', control, state]) }
  clearControlStates() { for (const key of Object.keys(this.controlState)) this.controlState[key] = false }
  setQuickBarSlot(slot) { this.quickBarSlot = slot; this.calls.push(['slot', slot]) }
  getEquipmentDestSlot(destination) { return destination === 'hand' ? 36 : 45 }
  async moveSlotItem(source, destination) { this.calls.push(['moveSlot', source, destination]) }
  async closeWindow(window) { this.calls.push(['closeWindow', window]) }
}

function fixture() {
  const state = { settings: {}, automations: [], customNodes: [], bots: [{ id: 'bot', name: 'Bot', variables: {}, automationAttachments: [] }] }
  const client = new FakeClient()
  let id = 0
  const manager = new AutomationManager({
    state,
    save() {}, saveNow() {}, changed() {}, log() {}, emit() {}, logBot() {},
    newId: () => `id${++id}`,
    joinDelay: () => 0,
    command: () => [], reconnect() {}, stop() {}
  })
  manager.attach(state.bots[0], client)
  return { state, client, manager }
}

function playerNodes() {
  return [
    { id: 'left', kind: 'action', action: 'left_click', config: {} },
    { id: 'right', kind: 'action', action: 'right_click', config: {} },
    { id: 'sneak', kind: 'action', action: 'toggle_sneak', config: {} },
    { id: 'sprint', kind: 'action', action: 'toggle_sprint', config: {} },
    ...['jump', 'forward', 'backward', 'hold_sneak', 'ctrl'].map((action) => ({ id: action, kind: 'action', action, config: { durationMs: 250 } })),
    { id: 'inventory', kind: 'action', action: 'open_inventory', config: {} },
    { id: 'slot', kind: 'action', action: 'hotbar_slot', config: { slot: '9' } },
    { id: 'swap', kind: 'action', action: 'swap_offhand', config: {} }
  ]
}

async function waitFor(check, message) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(message)
}

async function finished(manager, id) {
  let result
  await waitFor(() => {
    result = manager.listRuns({ id: 'bot' }).find((item) => item.id === id)
    return result && result.status !== 'running'
  }, `run ${id} did not finish`)
  return result
}

async function main() {
  assert.deepEqual(CATALOG.playerActionTypes, EXPECTED)
  assert.deepEqual(CATALOG.logicActionTypes, ['set_variable', 'increment_variable', 'clear_variable', 'cancel_run'])
  assert.equal(CATALOG.playerActionTypes.length, 12)
  for (const type of EXPECTED) assert.ok(CATALOG.actions.some((action) => action.type === type), `${type} missing from validation catalog`)
  assert.ok(CATALOG.actions.some((action) => action.type === 'dig'), 'full backend catalog remains available')

  const { state, client, manager } = fixture()
  try {
    const automation = manager.createAutomation({ name: 'Player controls', trigger: { type: 'run', config: {} }, nodes: playerNodes() })
    manager.attachAutomation(state.bots[0], automation, true)

    const dry = await manager.dryRun(state.bots[0], { name: 'Player controls', trigger: { type: 'run', config: {} }, nodes: playerNodes() }, {})
    assert.equal(dry.status, 'succeeded', dry.error)
    assert.equal(dry.steps.filter((step) => step.message === 'Would wait 250 ms').length, 5, 'five press/hold actions use their bounded 250 ms durations in dry-run time')
    assert.deepEqual(client.calls, [], 'dry run must not invoke player controls')
    assert.equal(client.automationInventoryOpen, undefined)

    const first = await finished(manager, manager.manualRun(state.bots[0], automation).id)
    assert.equal(first.status, 'succeeded', first.error)
    assert.ok(client.calls.some((call) => call[0] === 'swing' && call[1] === 'right'))
    assert.ok(client.calls.some((call) => call[0] === 'activate' && call[1] === false))
    assert.equal(client.controlState.sneak, true)
    assert.equal(client.controlState.sprint, true)
    assert.equal(client.controlState.jump, false)
    assert.equal(client.controlState.forward, false)
    assert.equal(client.controlState.back, false)
    assert.equal(client.physicsEnabled, true, 'active toggles keep physics enabled')
    assert.equal(client.automationInventoryOpen, true)
    assert.equal(botOperand(client, 'inventoryOpen'), true)
    assert.equal(client.quickBarSlot, 8)
    assert.ok(client.calls.some((call) => call[0] === 'moveSlot' && call[1] === 36 && call[2] === 45))

    manager.updateAutomation(automation, {
      name: 'Release toggles', trigger: { type: 'run', config: {} },
      nodes: [
        { id: 'sneak', kind: 'action', action: 'toggle_sneak', config: {} },
        { id: 'sprint', kind: 'action', action: 'toggle_sprint', config: {} },
        { id: 'close', kind: 'action', action: 'close_window', config: {} }
      ]
    })
    const second = await finished(manager, manager.manualRun(state.bots[0], automation).id)
    assert.equal(second.status, 'succeeded', second.error)
    assert.equal(client.controlState.sneak, false)
    assert.equal(client.controlState.sprint, false)
    assert.equal(client.physicsEnabled, false, 'releasing the last toggle restores prior physics state')
    assert.equal(client.automationInventoryOpen, false)

    const hiddenAction = manager.createAutomation({
      name: 'Hidden backend action remains valid', trigger: { type: 'run', config: {} },
      nodes: [{ id: 'dig', kind: 'action', action: 'dig', config: { x: 0, y: 64, z: 0, timeoutMs: 1000 } }]
    })
    assert.equal(hiddenAction.nodes[0].action, 'dig')
  } finally {
    manager.shutdown()
  }

  {
    const { state, client, manager } = fixture()
    try {
      const makeForward = (name) => manager.createAutomation({
        name, trigger: { type: 'run', config: {} },
        nodes: [{ id: 'forward', kind: 'action', action: 'forward', config: { durationMs: 250 } }]
      })
      const firstAutomation = makeForward('Forward A')
      const secondAutomation = makeForward('Forward B')
      manager.attachAutomation(state.bots[0], firstAutomation, true)
      manager.attachAutomation(state.bots[0], secondAutomation, true)
      const firstStarted = manager.manualRun(state.bots[0], firstAutomation)
      await waitFor(() => client.controlState.forward === true, 'first Forward pulse did not become active')
      const secondStarted = manager.manualRun(state.bots[0], secondAutomation)
      const [first, second] = await Promise.all([finished(manager, firstStarted.id), finished(manager, secondStarted.id)])
      assert.equal(first.status, 'succeeded', first.error)
      assert.equal(second.status, 'succeeded', second.error)
      assert.equal(client.controlState.forward, false, 'queued Forward must restore the state present when its serial operation starts')
      assert.equal(client.physicsEnabled, false, 'queued Forward must not restore stale physics state')
    } finally {
      manager.shutdown()
    }
  }

  console.log('12 player actions, hidden backend validation, dry-run isolation, and overlapping movement cleanup tests passed')
}

main().catch((error) => { console.error(error); process.exit(1) })
