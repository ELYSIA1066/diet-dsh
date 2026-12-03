import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHalBudget } from './hal-budget.mjs'
import { resumeResponseEvents } from './long-desktop-background.mjs'
import { pressurePage, ultraMock } from './ultra-desktop-pressure.mjs'
import { canRebuildToolOutput, hash } from './long-desktop-sampler.mjs'

const frame = event => 'data: ' + JSON.stringify(event) + '\n\n'
const started = { type: 'response.created', sequence_number: 0, response: { id: 'resp_ultra_one' } }
const final = { type: 'response.completed', sequence_number: 2, response: { id: 'resp_ultra_one' } }
const delta = { type: 'response.output_text.delta', sequence_number: 1, delta: 'continued' }
const ended = new AbortController().signal

function brokenStream(chunks) {
  let index = 0
  return new Response(new ReadableStream({
    pull(controller) {
      if (index < chunks.length) controller.enqueue(Buffer.from(chunks[index++]))
      else controller.error(new TypeError('injected socket failure'))
    },
  }))
}

async function collect(first, resume, onResume) {
  const events = []
  for await (const data of resumeResponseEvents(first, { resume, signal: ended, onResume })) {
    events.push(JSON.parse(data.toString().slice(6)))
  }
  return events
}

test('resumes one response across a partial frame without repeating events or using keepalives as cursors', async () => {
  const resumes = []
  const first = brokenStream([frame(started), frame({ type: 'keepalive', sequence_number: 97 }), 'data: {"truncated":'])
  const received = await collect(first, async (id, cursor) => {
    resumes.push([id, cursor])
    return new Response(frame(started) + frame(delta) + frame(final))
  })
  assert.deepEqual(resumes, [['resp_ultra_one', 0]])
  assert.deepEqual(received, [started, delta, final])
})

test('ends an unrecoverable stream without attempting any speculative recovery', async () => {
  await assert.rejects(collect(brokenStream(['data: ']), () => {
    assert.fail('A stream without an observed response ID must stay pending')
  }), /injected socket failure/)
})

test('only the explicit background budget permits a resumable paid request', async () => {
  const body = { model: 'gpt-6-luna', input: [], max_output_tokens: 8192, background: true, stream: true, store: true }
  const of = allowBackground => createHalBudget({ capUSD: 0.4, maxRequests: 2, allowBackground, pinCache30m: true })
  assert.equal(await of(false).reserve(structuredClone(body), '/v1/responses'), undefined)
  assert.equal(await of(true).reserve({ ...body, store: false }, '/v1/responses'), undefined)
  const budget = of(true)
  assert.ok(await budget.reserve(body, '/v1/responses'))
  assert.equal(await budget.reserve(body, '/v1/responses'), undefined)
  assert.equal(budget.snapshot().requests, 1)
})

test('only a known parent tool call rejected by Responses allows the full-history fallback', () => {
  const body = { previous_response_id: 'resp_parent', input: [{ type: 'function_call_output', call_id: 'call_known' }] }
  const error = { type: 'invalid_request_error', param: 'input',
    message: 'No tool call found for function call output with call_id call_known.' }
  const known = new Set([hash('call_known').slice(0, 16)])
  assert.ok(canRebuildToolOutput(body, error, known))
  assert.equal(canRebuildToolOutput({ ...body, previous_response_id: undefined }, error, known), false)
  assert.equal(canRebuildToolOutput(body, error, new Set()), false)
  assert.equal(canRebuildToolOutput(body, { ...error, param: 'tools' }, known), false)
  assert.equal(canRebuildToolOutput(body, { ...error, message: error.message.replace('call_known', 'call_other') }, known), false)
})

test('a rejected continuation keeps its entire reservation while later requests remain bounded', async () => {
  const body = { model: 'gpt-6-luna', input: [], max_output_tokens: 8192, background: true, stream: true, store: true }
  const budget = createHalBudget({ capUSD: 0.6, maxRequests: 3, allowBackground: true, pinCache30m: true })
  const first = await budget.reserve(structuredClone(body), '/v1/responses')
  assert.ok(first.retainForRetry())
  assert.equal(budget.snapshot().heldUSD, first.reservedUSD)
  assert.equal(budget.snapshot().stopped, false)
  assert.ok(await budget.reserve(structuredClone(body), '/v1/responses'))
  assert.equal(await budget.reserve(structuredClone(body), '/v1/responses'), undefined)
})

test('pressure pages are deterministic, bounded and disjoint across batches', () => {
  const size = 63_500
  const first = pressurePage(72, size)
  const second = pressurePage(73, size)
  assert.equal(first, pressurePage(72, size))
  assert.notEqual(first, second)
  assert.ok([first, second].every(page => Buffer.byteLength(page) <= size && Buffer.byteLength(page) > size - 400))
})

test('the loopback model recovers an omitted value from an escaped JSONL grep result', () => {
  const mock = ultraMock({ plainHistory: true })
  const completed = result => result.response.split('\n').filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6))).find(event => event.type === 'response.completed').response
  const row = { phase: 'ultra-memory-archived', turn: 'lake_recheck_stamp', request: 1, tools: ['grep', 'read'], additionalTools: [] }
  const first = completed(mock({ input: [{ content: 'Your session history file is "/fixture/session.v4.jsonl".' }] }, row))
  assert.equal(first.output[0].name, 'grep')
  const result = JSON.stringify({ content: 'Old user record\n\nFACT lake_recheck_stamp=MEM-TEST1' })
  const second = completed(mock({ previous_response_id: first.id, input: [{ type: 'function_call_output', output: result }] },
    { ...row, request: 2 }))
  assert.equal(second.output[0].content[0].text, 'MEM-TEST1')
})
