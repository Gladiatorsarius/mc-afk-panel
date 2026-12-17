'use strict'

const assert = require('node:assert')
const { AutomationEngine, RunCancelled, compare } = require('../agent/automation-engine')

const constant = (value) => ({ source: 'constant', value })
const engine = new AutomationEngine()

function fixture(nodes, options = {}) {
  return {
    automation: { nodes },
    saved: options.saved || { greeting: 'saved', count: 0 },
    locals: options.locals || { message: 'world', enabled: true },
    trigger: options.trigger || { sender: 'Steve', position: { x: 4 } },
    steps: [],
    waiters: new Set(),
    dryRun: options.dryRun !== false,
    cancelled: false,
    elapsed: 0
  }
}

function effects(run, action) {
  return {
    action,
    botOperand: (_run, path, item) => ({ health: 15, food: 18, heldItem: 'stone', 'inventory.count': 64, 'inventory.freeSlots': 3, 'inventory.freeCapacity': 192, item })[path],
    toggleEnter: () => true,
    toggleExit: () => {}
  }
}

async function main() {
  assert.equal(compare('eq', 1, 1), true)
  assert.equal(compare('neq', '1', 1), true)
  assert.equal(compare('lt', 1, 2), true)
  assert.equal(compare('lte', 2, 2), true)
  assert.equal(compare('gt', 3, 2), true)
  assert.equal(compare('gte', 2, 2), true)
  assert.equal(compare('contains', 'abcdef', 'cd'), true)
  assert.equal(compare('startsWith', 'abcdef', 'ab'), true)
  assert.equal(compare('endsWith', 'abcdef', 'ef'), true)
  assert.equal(compare('isTrue', true), true)
  assert.equal(compare('isFalse', false), true)
  assert.throws(() => compare('lt', '2', 3), /finite numbers/)
  assert.throws(() => compare('contains', 123, '2'), /strings/)

  const templateRun = fixture([])
  assert.throws(() => engine.resolveTemplate(templateRun, '{locals}'), /missing saved variable/)
  assert.equal(engine.resolveTemplate(templateRun, '{greeting} {run.message} {trigger.sender} {trigger.position.x}'), 'saved world Steve 4')
  assert.throws(() => engine.resolveTemplate(templateRun, '{missing}'), /missing saved variable/)
  assert.throws(() => engine.resolveTemplate(templateRun, '{run.missing}'), /missing run-local variable/)
  assert.throws(() => engine.resolveTemplate(templateRun, '{trigger.missing}'), /missing trigger value/)

  const dry = fixture([
    { id: 'set', kind: 'action', action: 'set', config: { value: 'hello {run.message}' } },
    { id: 'if', kind: 'if', condition: {
      join: 'and',
      rows: [
        { left: { source: 'saved', name: 'greeting' }, operator: 'eq', right: constant('saved') },
        { left: { source: 'run', name: 'enabled' }, operator: 'isTrue' },
        { left: { source: 'trigger', path: 'position.x' }, operator: 'eq', right: constant(4) },
        { left: { source: 'bot', path: 'inventory.freeCapacity', item: 'stone' }, operator: 'gt', right: constant(64) }
      ]
    }, thenNodes: [{ id: 'then', kind: 'action', action: 'mark', config: {} }], elseNodes: [] },
    { id: 'repeat', kind: 'repeat', config: { count: 2, delayMs: 25 }, body: [{ id: 'body', kind: 'action', action: 'increment', config: {} }] }
  ])
  const marked = []
  const result = await engine.execute(dry, effects(dry, async (run, node) => {
    if (node.action === 'set') run.locals.resolved = engine.resolveTemplate(run, node.config.value)
    if (node.action === 'mark') marked.push(run.locals.resolved)
    if (node.action === 'increment') run.saved.count += 1
  }))
  assert.equal(result, 'completed')
  assert.equal(dry.locals.resolved, 'hello world')
  assert.deepEqual(marked, ['hello world'])
  assert.equal(dry.saved.count, 2)
  assert.equal(dry.elapsed, 250, 'repeat dry runs enforce the 250 ms inter-iteration minimum')

  const bounded = fixture([
    { id: 'while', kind: 'while', config: {
      condition: { join: 'and', rows: [{ left: { source: 'saved', name: 'count' }, operator: 'lt', right: constant(3) }] },
      maxIterations: 10, maxDurationMs: 1000, delayMs: 10
    }, body: [{ id: 'increment', kind: 'action', action: 'increment', config: {} }] },
    { id: 'cap', kind: 'while', config: {
      condition: { join: 'and', rows: [{ left: constant(true), operator: 'isTrue' }] },
      maxIterations: 2, maxDurationMs: 1000, delayMs: 0
    }, body: [] },
    { id: 'time', kind: 'while', config: {
      condition: { join: 'and', rows: [{ left: constant(true), operator: 'isTrue' }] },
      maxIterations: 10, maxDurationMs: 120, delayMs: 50
    }, body: [] }
  ])
  await engine.execute(bounded, effects(bounded, async (run, node) => {
    if (node.action === 'increment') run.saved.count += 1
  }))
  assert.equal(bounded.saved.count, 3)
  assert.equal(bounded.elapsed, 1250, 'while/toggle dry runs clamp 0/10/50 ms delays to 250 ms between iterations')
  assert.ok(bounded.steps.some((step) => step.message.includes('stopped at 2 iterations')))
  assert.ok(bounded.steps.some((step) => step.message.includes('stopped at 120 ms')))

  let afterToggle = 0
  const stopped = fixture([
    { id: 'toggle', kind: 'toggle', config: { maxIterations: 10, maxDurationMs: 1000, delayMs: 10 }, body: [] },
    { id: 'after', kind: 'action', action: 'after', config: {} }
  ])
  const stoppedEffects = effects(stopped, async () => { afterToggle += 1 })
  stoppedEffects.toggleEnter = () => false
  stoppedEffects.toggleExit = () => { throw new Error('must not release an unowned toggle') }
  assert.equal(await engine.execute(stopped, stoppedEffects), 'completed')
  assert.equal(afterToggle, 0)

  const waiting = fixture([
    { id: 'toggle', kind: 'toggle', config: { maxIterations: 2, maxDurationMs: 10000, delayMs: 1000 }, body: [] }
  ], { dryRun: false })
  let exited = false
  const waitingEffects = effects(waiting, async () => {})
  waitingEffects.toggleExit = () => { exited = true }
  const execution = engine.execute(waiting, waitingEffects)
  await new Promise((resolve) => setTimeout(resolve, 20))
  waiting.cancelled = true
  for (const cancel of [...waiting.waiters]) cancel()
  await assert.rejects(execution, RunCancelled)
  assert.equal(exited, true)

  const tiny = new AutomationEngine({ maxSteps: 2 })
  const excessive = fixture([
    { id: 'repeat', kind: 'repeat', config: { count: 5, delayMs: 0 }, body: [{ id: 'noop', kind: 'action', action: 'noop', config: {} }] }
  ])
  await assert.rejects(tiny.execute(excessive, effects(excessive, async () => {})), /exceeded 2 steps/)

  console.log('automation template, condition, loop, toggle, and cancellation tests passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
