import assert from 'node:assert/strict'

const capMicros = 1_000_000
const maxInputTokens = 1_050_000
export const maxOutputTokens = 2048
// Microdollars per token. Cover long-context input plus a possible cache
// write, output, and a margin above the documented Standard regional rates.
const inputUpper = 0.50
const outputUpper = 1.00
const bound = (input, output) => Math.ceil(input * inputUpper + output * outputUpper)
const reserve = bound(maxInputTokens, maxOutputTokens)

export function newBudget() {
  let committed = 0
  const holds = new Map()
  const counts = new Map()
  let sent = 0
  let stopped = false
  const groupIds = new Set(['Direct', 'E'])
  return {
    admit(group) {
      if (!groupIds.has(group) || stopped || sent >= 12 || (counts.get(group) ?? 0) >= 6) return
      const total = committed + [...holds.values()].reduce((sum, value) => sum + value, 0)
      if (total + reserve > capMicros) return
      const id = ++sent
      counts.set(group, (counts.get(group) ?? 0) + 1)
      holds.set(id, reserve)
      return { id, reserveUsd: reserve / 1_000_000 }
    },
    settle(id, usage) {
      assert.ok(holds.has(id), 'Invalid budget settlement')
      if (!validUsage(usage)) {
        stopped = true
        return false
      }
      holds.delete(id)
      committed += bound(usage.input_tokens, usage.output_tokens)
      return true
    },
    stop() { stopped = true },
    summary() {
      return {
        sent, stopped, committedUpperUsd: committed / 1_000_000,
        heldUsd: [...holds.values()].reduce((sum, value) => sum + value, 0) / 1_000_000,
      }
    },
  }
}

export function validUsage(usage) {
  return Number.isSafeInteger(usage?.input_tokens) && usage.input_tokens >= 0
    && usage.input_tokens <= maxInputTokens
    && Number.isSafeInteger(usage?.output_tokens) && usage.output_tokens >= 0
    && usage.output_tokens <= maxOutputTokens
}

export async function verifyBudget() {
  const budget = newBudget()
  const pending = await Promise.all(['Direct', 'E'].map(async group => budget.admit(group)))
  assert.equal(pending.filter(Boolean).length, 1, 'Concurrent requests could oversubscribe $1')
  assert.equal(budget.summary().heldUsd, reserve / 1_000_000)
  const one = pending.find(Boolean)
  assert.equal(budget.settle(one.id, { input_tokens: maxInputTokens, output_tokens: maxOutputTokens }), true)
  assert.equal(budget.admit('E'), undefined, 'Request must be blocked before its maximum would exceed $1')
  const unknown = newBudget()
  assert.equal(unknown.settle(unknown.admit('Direct').id, undefined), false)
  assert.equal(unknown.summary().heldUsd, reserve / 1_000_000)
  assert.equal(unknown.admit('E'), undefined)
  const count = newBudget()
  for (const group of ['Direct', 'E']) {
    for (let index = 0; index < 6; index++) {
      assert.equal(count.settle(count.admit(group).id, { input_tokens: 4000, output_tokens: 100 }), true)
    }
    assert.equal(count.admit(group), undefined)
  }
  assert.equal(count.summary().sent, 12)
  return { reserveUsd: reserve / 1_000_000, concurrentAllowed: 1, admittedMaximum: 12 }
}
