'use strict'

const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const { AutomationManager } = require('../agent/automations')

const CUSTOM_LABEL = '{"text":"§aSell","extra":[{"text":" Now","bold":true}]}'

class FakeClient extends EventEmitter {
  constructor(window) {
    super()
    this.username = 'FakeBot'
    this.inventory = { slots: [], items: () => [], emptySlotCount: () => 36 }
    this.currentWindow = window
    this.transfers = []
    this.clicks = []
    this.failTransferAt = 0
    this.closeAfterTransfer = 0
    this.simpleClick = {
      leftMouse: async (slot) => { this.clicks.push(['left', slot]) },
      rightMouse: async (slot) => { this.clicks.push(['right', slot]) }
    }
  }

  async transfer(options) {
    this.transfers.push(options)
    if (this.onTransfer) this.onTransfer(this.transfers.length)
    if (this.failTransferAt === this.transfers.length) throw new Error('boom')
    if (this.closeAfterTransfer === this.transfers.length) this.currentWindow = null
  }
}

function item(name, type, count, extra = {}) {
  return { name, type, count, ...extra }
}

function makeWindow() {
  return {
    type: 'minecraft:chest',
    slots: [
      item('dirt', 2, 4),
      item('paper', 3, 1),
      null,
      item('stone', 1, 5),
      item('stone', 1, 10),
      item('apple', 4, 2)
    ],
    inventoryStart: 3,
    inventoryEnd: 6
  }
}

function action(id, name, config) {
  return { id, kind: 'action', action: name, config }
}

async function waitFor(check, message) {
  const deadline = Date.now() + 3000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function perform(client, nodes, dryRun = false, cancelAfterTransfer = 0) {
  const state = { settings: {}, automations: [], customNodes: [], bots: [{ id: 'bot', name: 'Bot', variables: {}, automationAttachments: [] }] }
  let id = 0
  const manager = new AutomationManager({
    state,
    save() {}, saveNow() {}, changed() {}, log() {}, emit() {}, logBot() {},
    newId: () => `id${++id}`,
    joinDelay: () => 0,
    command: () => ['bot'], reconnect() {}, stop() {}
  })
  manager.attach(state.bots[0], client)
  try {
    const definition = { name: 'GUI actions', trigger: { type: 'run', config: {} }, nodes }
    if (dryRun) return await manager.dryRun(state.bots[0], definition, {})
    const automation = manager.createAutomation(definition)
    manager.attachAutomation(state.bots[0], automation, true)
    const started = manager.manualRun(state.bots[0], automation)
    if (cancelAfterTransfer) client.onTransfer = (count) => {
      if (count === cancelAfterTransfer) manager.cancelRun(state.bots[0], started.id)
    }
    await waitFor(() => manager.listRuns(state.bots[0]).some((run) => run.id === started.id && run.status !== 'running'), `run ${started.id} did not finish`)
    return manager.listRuns(state.bots[0]).find((run) => run.id === started.id)
  } finally {
    manager.shutdown()
  }
}

async function main() {
  {
    const client = new FakeClient(makeWindow())
    const run = await perform(client, [action('transfer', 'transfer_step', { direction: 'deposit', itemFilter: 'single', item: 'stone', amountMode: 'quantity', count: 3 })])
    assert.equal(run.status, 'succeeded', run.error)
    assert.equal(client.transfers.length, 1)
    const transfer = client.transfers[0]
    assert.equal(transfer.itemType, 1)
    assert.equal(transfer.count, 3)
    assert.equal(transfer.sourceStart, 3)
    assert.equal(transfer.sourceEnd, 4)
    assert.equal(transfer.destStart, 0)
    assert.equal(transfer.destEnd, 3)
  }

  {
    const client = new FakeClient(makeWindow())
    const run = await perform(client, [action('transfer', 'transfer_step', { direction: 'deposit', itemFilter: 'single', item: 'minecraft:stone', amountMode: 'all' })])
    assert.equal(run.status, 'succeeded', run.error)
    assert.deepEqual(client.transfers.map((transfer) => [transfer.sourceStart, transfer.count]), [[3, 5], [4, 10]])
  }

  {
    const window = makeWindow()
    window.slots[3].count = 64
    const client = new FakeClient(window)
    const run = await perform(client, [action('transfer', 'transfer_step', { direction: 'deposit', itemFilter: 'single', item: 'stone', amountMode: 'quantity', count: 70 })])
    assert.equal(run.status, 'succeeded', run.error)
    assert.deepEqual(client.transfers.map((transfer) => [transfer.sourceStart, transfer.count]), [[3, 64], [4, 6]], 'explicit quantities can span multiple stacks')
  }

  {
    const client = new FakeClient(makeWindow())
    const run = await perform(client, [action('transfer', 'transfer_step', { direction: 'withdraw', itemFilter: 'all', amountMode: 'all' })])
    assert.equal(run.status, 'succeeded', run.error)
    assert.deepEqual(client.transfers.map((transfer) => [transfer.itemType, transfer.sourceStart, transfer.count, transfer.destStart, transfer.destEnd]), [
      [2, 0, 4, 3, 6],
      [3, 1, 1, 3, 6]
    ])
  }

  {
    const client = new FakeClient(makeWindow())
    const run = await perform(client, [action('transfer', 'transfer_step', { direction: 'withdraw', itemFilter: 'single', item: 'dirt', amountMode: 'quantity', count: 5 })])
    assert.equal(run.status, 'failed')
    assert.match(run.error, /only 4 are available/)
    assert.equal(client.transfers.length, 0, 'insufficient quantity fails before moving anything')
  }

  {
    const client = new FakeClient(makeWindow())
    const run = await perform(client, [action('transfer', 'transfer_step', { direction: 'deposit', itemFilter: 'single', item: '§a', amountMode: 'all' })])
    assert.equal(run.status, 'failed')
    assert.match(run.error, /visible item name/)
    assert.equal(client.transfers.length, 0, 'a filter with no visible item name never falls back to all items')
  }

  {
    const client = new FakeClient(null)
    const run = await perform(client, [action('transfer', 'transfer_step', { direction: 'deposit', itemFilter: 'all', amountMode: 'all' })])
    assert.equal(run.status, 'failed')
    assert.match(run.error, /no open container or GUI/)
  }

  {
    const client = new FakeClient(makeWindow())
    const run = await perform(client, [action('transfer', 'transfer_step', { direction: 'deposit', itemFilter: 'single', item: 'stone', amountMode: 'all' })], false, 1)
    assert.equal(run.status, 'cancelled', run.error)
    assert.equal(client.transfers.length, 1, 'cancellation between slots starts no further transfer')
    assert.deepEqual(client.transfers.map((transfer) => [transfer.sourceStart, transfer.count]), [[3, 5]], 'only the completed move is recorded')
    assert.ok(run.steps.some((step) => step.message === 'deposit cancelled after moving 5/15 items (stone ×5)'), 'confirmed progress is reported')
  }

  {
    const client = new FakeClient(makeWindow())
    client.failTransferAt = 2
    const run = await perform(client, [action('transfer', 'transfer_step', { direction: 'deposit', itemFilter: 'single', item: 'stone', amountMode: 'all' })], false, 2)
    assert.equal(run.status, 'cancelled', run.error)
    assert.equal(client.transfers.length, 2)
    assert.ok(run.steps.some((step) => step.message === 'deposit cancelled after moving 5/15 items (stone ×5); slot 4 (stone) was in flight and its effects are unknown'), 'a rejected in-flight call is reported as unknown, not counted')
  }

  {
    const client = new FakeClient(makeWindow())
    const run = await perform(client, [action('transfer', 'transfer_step', { direction: 'deposit', itemFilter: 'single', item: 'stone', amountMode: 'all' })], false, 2)
    assert.equal(run.status, 'cancelled', run.error)
    assert.equal(client.transfers.length, 2)
    assert.deepEqual(client.transfers.map((transfer) => [transfer.sourceStart, transfer.count]), [[3, 5], [4, 10]])
    assert.ok(run.steps.some((step) => step.message === 'deposit cancelled after moving 15/15 items (stone ×15)'), 'a resolved final slot is included in the cancellation report')
  }

  {
    const client = new FakeClient(makeWindow())
    client.failTransferAt = 2
    const run = await perform(client, [action('transfer', 'transfer_step', { direction: 'deposit', itemFilter: 'single', item: 'stone', amountMode: 'all' })])
    assert.equal(run.status, 'failed')
    assert.match(run.error, /deposit failed after moving 5\/15 items \(stone ×5\): slot 4 \(stone\): boom/)
    assert.equal(client.transfers.length, 2)
  }

  {
    const client = new FakeClient(makeWindow())
    client.closeAfterTransfer = 1
    const run = await perform(client, [action('transfer', 'transfer_step', { direction: 'deposit', itemFilter: 'single', item: 'stone', amountMode: 'all' })])
    assert.equal(run.status, 'failed')
    assert.match(run.error, /after moving 5\/15 items \(stone ×5\): the window closed during transfer/)
  }

  for (const source of ['customName', 'nbt', 'components']) {
    const window = makeWindow()
    if (source === 'customName') window.slots[1].customName = CUSTOM_LABEL
    if (source === 'nbt') window.slots[1].nbt = { value: { display: { value: { Name: { value: CUSTOM_LABEL } } } } }
    if (source === 'components') window.slots[1].componentMap = new Map([['custom_name', { data: { text: '§aSell', extra: [{ text: ' Now', bold: true }] } }]])
    const client = new FakeClient(window)
    const run = await perform(client, [action('click', 'window_click_item', { item: 'Sell Now' })])
    assert.equal(run.status, 'succeeded', `${source}: ${run.error}`)
    assert.deepEqual(client.clicks, [['left', 1]], `${source} decodes the visible custom label`)
  }

  {
    const window = makeWindow()
    window.slots[0].displayName = 'Sell Now'
    window.slots[1].customName = CUSTOM_LABEL
    const client = new FakeClient(window)
    const run = await perform(client, [action('click', 'window_click_item', { item: 'Sell Now' })])
    assert.equal(run.status, 'succeeded', run.error)
    assert.deepEqual(client.clicks, [['left', 1]], 'generic registry display names do not collide with custom labels')
  }

  {
    const window = makeWindow()
    window.slots[1].customName = CUSTOM_LABEL
    window.slots[3].customName = CUSTOM_LABEL
    const client = new FakeClient(window)
    const run = await perform(client, [action('click', 'window_click_item', { item: 'Sell Now' })])
    assert.equal(run.status, 'succeeded', run.error)
    assert.deepEqual(client.clicks, [['left', 1]], 'the attached player inventory is ignored, not ambiguous')
  }

  {
    const window = makeWindow()
    window.slots[3].customName = CUSTOM_LABEL
    const client = new FakeClient(window)
    const run = await perform(client, [action('click', 'window_click_item', { item: 'Sell Now' })])
    assert.equal(run.status, 'failed')
    assert.match(run.error, /not found in the open GUI menu/)
    assert.deepEqual(client.clicks, [], 'a match only in the player inventory is never clicked')
  }

  {
    const window = makeWindow()
    window.slots[0].customName = CUSTOM_LABEL
    window.slots[1].customName = CUSTOM_LABEL
    const client = new FakeClient(window)
    const run = await perform(client, [action('click', 'window_click_item', { item: 'Sell Now' })])
    assert.equal(run.status, 'failed')
    assert.match(run.error, /ambiguous item.*slots 0, 1/)
    assert.deepEqual(client.clicks, [], 'ambiguity fails before clicking the first match')
  }

  {
    const client = new FakeClient(makeWindow())
    const run = await perform(client, [action('click', 'window_click_item', { item: 'dirt' })])
    assert.equal(run.status, 'succeeded', run.error)
    assert.deepEqual(client.clicks, [['left', 0]], 'item type names still match menu-owned slots')
  }

  {
    const client = new FakeClient(null)
    const run = await perform(client, [action('click', 'window_click_item', { item: 'Sell Now' })])
    assert.equal(run.status, 'failed')
    assert.match(run.error, /no open container or GUI/)
  }

  {
    const client = new FakeClient(makeWindow())
    const dry = await perform(client, [
      action('transfer', 'transfer_step', { direction: 'deposit', itemFilter: 'single', item: 'stone', amountMode: 'quantity', count: 3 }),
      action('click', 'window_click_item', { item: 'Sell Now' })
    ], true)
    assert.equal(dry.status, 'succeeded', dry.error)
    assert.ok(dry.steps.some((step) => step.message === 'Would deposit 3 stone'))
    assert.ok(dry.steps.some((step) => step.message === 'Would click Sell Now in the open GUI menu'))
    assert.deepEqual(client.transfers, [], 'dry run performs no transfers')
    assert.deepEqual(client.clicks, [], 'dry run performs no clicks')
  }

  console.log('friendly transfers, cancellation boundaries, partial-progress errors, named GUI labels, inventory exclusion, ambiguity, and dry-run tests passed')
}

main().catch((error) => { console.error(error); process.exit(1) })
