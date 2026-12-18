'use strict'

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key)
const BLOCKED_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const MIN_LOOP_DELAY_MS = 250
const loopDelay = (node) => Math.max(MIN_LOOP_DELAY_MS, Number.isFinite(node.config.delayMs) ? node.config.delayMs : MIN_LOOP_DELAY_MS)

class RunCancelled extends Error {
  constructor() {
    super('run cancelled')
    this.code = 'RUN_CANCELLED'
  }
}

class ToggleStopped extends Error {}

function ownValue(object, key, label) {
  if (!object || !hasOwn(object, key) || object[key] === undefined) {
    throw new Error(`missing ${label} variable: ${key}`)
  }
  return object[key]
}

function pathValue(object, path, label) {
  const parts = String(path).split('.')
  let value = object
  for (const part of parts) {
    if (!part || BLOCKED_KEYS.has(part) || !value || typeof value !== 'object' || !hasOwn(value, part)) {
      throw new Error(`missing ${label} value: ${path}`)
    }
    value = value[part]
  }
  if (value === undefined) throw new Error(`missing ${label} value: ${path}`)
  return value
}

function textOperand(value) {
  if (typeof value !== 'string') throw new Error('text condition operands must be strings')
  return value
}

function numberOperand(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('numeric condition operands must be finite numbers')
  }
  return value
}

function compare(operator, left, right) {
  switch (operator) {
    case 'eq': return left === right
    case 'neq': return left !== right
    case 'lt': return numberOperand(left) < numberOperand(right)
    case 'lte': return numberOperand(left) <= numberOperand(right)
    case 'gt': return numberOperand(left) > numberOperand(right)
    case 'gte': return numberOperand(left) >= numberOperand(right)
    case 'contains': return textOperand(left).includes(textOperand(right))
    case 'startsWith': return textOperand(left).startsWith(textOperand(right))
    case 'endsWith': return textOperand(left).endsWith(textOperand(right))
    case 'isTrue':
      if (typeof left !== 'boolean') throw new Error('isTrue operand must be boolean')
      return left
    case 'isFalse':
      if (typeof left !== 'boolean') throw new Error('isFalse operand must be boolean')
      return !left
    default: throw new Error(`unknown condition operator: ${operator}`)
  }
}

class AutomationEngine {
  constructor({ maxSteps = 500 } = {}) {
    this.maxSteps = maxSteps
  }

  check(run) {
    if (run.cancelled) throw new RunCancelled()
    if (run.stepCount > this.maxSteps) throw new Error(`run exceeded ${this.maxSteps} steps`)
  }

  log(run, message, data) {
    if (run.steps.length >= this.maxSteps) run.steps.shift()
    run.steps.push({ at: Date.now(), message: String(message).slice(0, 2000), ...(data ? { data } : {}) })
  }

  resolveTemplate(run, template) {
    return String(template).replace(/\{([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\}/g, (_match, reference) => {
      const parts = reference.split('.')
      let value
      if (parts[0] === 'run') {
        if (parts.length !== 2) throw new Error(`invalid run variable reference: ${reference}`)
        value = ownValue(run.locals, parts[1], 'run-local')
      } else if (parts[0] === 'trigger') {
        value = pathValue(run.trigger, parts.slice(1).join('.'), 'trigger')
      } else {
        if (parts.length !== 1) throw new Error(`invalid saved variable reference: ${reference}`)
        value = ownValue(run.saved, parts[0], 'saved')
      }
      if (value === null || typeof value === 'object') throw new Error(`variable is not a primitive: ${reference}`)
      return String(value)
    })
  }

  resolveOperand(run, operand, effects) {
    switch (operand.source) {
      case 'constant': return operand.value
      case 'saved': return ownValue(run.saved, operand.name, 'saved')
      case 'run': return ownValue(run.locals, operand.name, 'run-local')
      case 'trigger': return pathValue(run.trigger, operand.path, 'trigger')
      case 'bot': return effects.botOperand(run, operand.path, operand.item)
      default: throw new Error(`unknown operand source: ${operand.source}`)
    }
  }

  evaluateCondition(run, condition, effects) {
    let result = null
    for (let index = 0; index < condition.rows.length; index += 1) {
      const row = condition.rows[index]
      let left = this.resolveOperand(run, row.left, effects)
      if (row.left.math) {
        left = numberOperand(left)
        left = row.left.math.operator === 'add' ? left + row.left.math.value : left - row.left.math.value
        numberOperand(left)
      }
      const right = row.operator === 'isTrue' || row.operator === 'isFalse'
        ? undefined
        : this.resolveOperand(run, row.right, effects)
      const value = compare(row.operator, left, right)
      if (index === 0) result = value
      else {
        const join = condition.connectors ? condition.connectors[index - 1] : condition.join
        result = join === 'or' ? result || value : result && value
      }
    }
    return Boolean(result)
  }

  elapsed(run, since) {
    return run.dryRun ? run.elapsed - since : Date.now() - since
  }

  async wait(run, milliseconds) {
    this.check(run)
    if (run.dryRun) {
      run.elapsed += milliseconds
      this.log(run, `Would wait ${milliseconds} ms`)
      return
    }
    if (milliseconds === 0) return Promise.resolve()
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        run.waiters.delete(cancel)
        resolve()
      }, milliseconds)
      const cancel = () => {
        clearTimeout(timer)
        run.waiters.delete(cancel)
        reject(new RunCancelled())
      }
      run.waiters.add(cancel)
    })
    this.check(run)
  }

  async execute(run, effects) {
    run.stepCount = 0
    run.elapsed = 0
    try {
      await this.executeNodes(run, run.automation.nodes, effects)
      return 'completed'
    } catch (err) {
      if (err instanceof ToggleStopped) return 'completed'
      throw err
    }
  }

  async executeNodes(run, nodes, effects) {
    for (const node of nodes) {
      this.check(run)
      if (node.disabled) continue
      run.stepCount += 1
      if (node.kind === 'action') {
        await effects.action(run, node)
      } else if (node.kind === 'custom') {
        await effects.custom(run, node)
      } else if (node.kind === 'if') {
        const matched = this.evaluateCondition(run, node.condition, effects)
        this.log(run, `If condition: ${matched ? 'true' : 'false'}`, { nodeId: node.id })
        await this.executeNodes(run, matched ? node.thenNodes : node.elseNodes, effects)
      } else if (node.kind === 'repeat') {
        await this.repeat(run, node, effects)
      } else if (node.kind === 'while') {
        await this.whileLoop(run, node, effects)
      } else if (node.kind === 'toggle') {
        await this.toggleLoop(run, node, effects)
      } else {
        throw new Error(`unknown node kind: ${node.kind}`)
      }
    }
  }

  async repeat(run, node, effects) {
    for (let iteration = 0; iteration < node.config.count; iteration += 1) {
      this.check(run)
      this.log(run, `Repeat ${iteration + 1}/${node.config.count}`, { nodeId: node.id })
      await this.executeNodes(run, node.body, effects)
      if (iteration + 1 < node.config.count) {
        await this.wait(run, loopDelay(node))
      }
    }
  }

  async whileLoop(run, node, effects) {
    const started = run.dryRun ? run.elapsed : Date.now()
    let iteration = 0
    while (true) {
      this.check(run)
      if (iteration >= node.config.maxIterations) {
        this.log(run, `While stopped at ${node.config.maxIterations} iterations`, { nodeId: node.id })
        return
      }
      if (this.elapsed(run, started) >= node.config.maxDurationMs) {
        this.log(run, `While stopped at ${node.config.maxDurationMs} ms`, { nodeId: node.id })
        return
      }
      if (!this.evaluateCondition(run, node.config.condition, effects)) {
        this.log(run, 'While condition is false', { nodeId: node.id })
        return
      }
      iteration += 1
      this.log(run, `While iteration ${iteration}`, { nodeId: node.id })
      await this.executeNodes(run, node.body, effects)
      if (iteration < node.config.maxIterations && this.elapsed(run, started) < node.config.maxDurationMs) {
        await this.wait(run, loopDelay(node))
      }
    }
  }

  async toggleLoop(run, node, effects) {
    const active = effects.toggleEnter(run, node)
    if (!active) {
      this.log(run, 'Toggle stopped by a new activation', { nodeId: node.id })
      throw new ToggleStopped()
    }
    const started = run.dryRun ? run.elapsed : Date.now()
    let iteration = 0
    try {
      while (iteration < node.config.maxIterations) {
        this.check(run)
        if (this.elapsed(run, started) >= node.config.maxDurationMs) {
          this.log(run, `Toggle stopped at ${node.config.maxDurationMs} ms`, { nodeId: node.id })
          return
        }
        iteration += 1
        this.log(run, `Toggle iteration ${iteration}`, { nodeId: node.id })
        await this.executeNodes(run, node.body, effects)
        if (iteration < node.config.maxIterations && this.elapsed(run, started) < node.config.maxDurationMs) {
          await this.wait(run, loopDelay(node))
        }
      }
      this.log(run, `Toggle stopped at ${node.config.maxIterations} iterations`, { nodeId: node.id })
    } finally {
      effects.toggleExit(run, node)
    }
  }
}

module.exports = {
  AutomationEngine,
  RunCancelled,
  compare,
  ownValue,
  pathValue
}
