import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHalBudget, forwardHalRequest, halCostSummary, halEstimateUSD, recordHalUsage } from './hal-budget.mjs'
import { hash, listenSampler, makeTrialBudget } from './long-desktop-sampler.mjs'

test('a scoped desktop continuation verifies the session and retains the lookup ID on an incomplete stream', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-long-budget-'))
  const journal = join(directory, 'wire.ndjson')
  const recoveryJournal = join(directory, 'unsettled-response.ndjson')
  const state = { id: 'stream-loss', group: 'B', seed: 0, phase: 'regression', turn: 1, answers: new Map() }
  const global = { verifiedModel: 'gpt-6-luna', uncertain: false }
  const budget = makeTrialBudget(0.75, 2)
  let sampler
  let forwarded = 0
  try {
    const session = 'session-fixture'
    sampler = await listenSampler(state, { budget, global, maxRequests: 2, journal, recoveryJournal,
      expectedSessionHash: hash(session).slice(0, 12), requestOffset: 42, trialDeadline: Date.now() + 15_000, mock: () => {
        forwarded++
        return { status: 200, response: 'data: ' + JSON.stringify({
          type: 'response.created', response: { id: 'resp_interrupted_fixture' },
        }) + '\n\n' }
      } })
    const send = (sessionId = session) => fetch(sampler.baseURL + '/responses', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sampler.bearer,
        'x-dsh-lab-session': sessionId },
      body: JSON.stringify(body()),
    })
    const other = await send('different-session')
    assert.equal(other.status, 403)
    await other.text()
    assert.equal(forwarded, 0)
    assert.equal(budget.snapshot().requests, 0)
    const first = await send()
    assert.equal(first.status, 200)
    await first.text()
    const second = await send()
    assert.equal(second.status, 403)
    await second.text()
    assert.equal(forwarded, 1)
    assert.equal(global.uncertain, true)
    assert.equal(state.failure, 'Upstream response ended without verifiable usage')
    const interrupted = sampler.rows[1]
    assert.equal(interrupted.costUSD, null)
    assert.equal(budget.snapshot().heldUSD, interrupted.reserveUSD)
    const lookup = JSON.parse(await readFile(recoveryJournal, 'utf8'))
    assert.deepEqual(lookup, { request: 44, time: interrupted.time, responseId: 'resp_interrupted_fixture' })
    assert.ok(!(await readFile(journal, 'utf8')).includes(lookup.responseId))
  } finally {
    await sampler?.close()
    for (const file of [journal, recoveryJournal]) {
      await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error })
    }
    await rmdir(directory)
  }
})

const body = () => ({ model: 'gpt-6-luna', input: [{ role: 'user', content: '合成素材' }], max_output_tokens: 100 })
const route = '/v1/responses'
const usage = (input, output, read = 0, write = 0) => ({
  input_tokens: input, output_tokens: output, input_tokens_details: { cached_tokens: read, cache_write_tokens: write },
})

test('the HAL gate atomically reserves the final affordable request with its full incremental input', async () => {
  const gate = createHalBudget({
    capUSD: 0.000089, maxRequests: 5,
    countInput: async payload => {
      if (payload.previous_response_id === undefined) return 100
      assert.equal(payload.previous_response_id, 'resp_fixture')
      return 200
    },
  })
  assert.equal(await gate.reserve({ ...body(), previous_response_id: 'unknown' }, route), undefined)
  const first = await gate.reserve(body(), route)
  assert.equal(first(usage(20, 10), 'resp_fixture'), 0.000007)
  const request = { ...body(), previous_response_id: 'resp_fixture' }
  const settles = (await Promise.all(Array.from({ length: 3 }, () => gate.reserve({ ...request }, route)))).filter(Boolean)
  assert.equal(settles.length, 1)
  assert.equal(gate.snapshot().heldUSD, 0.000075)
  assert.equal(settles[0](usage(150, 50)), 0.00004)
  assert.equal(gate.snapshot().settledCostUSD, 0.000047)
  assert.equal(await gate.reserve(request, route), undefined)
})

test('unsettled terminal usage retains the entire reservation', async () => {
  for (const receipt of [undefined, { input_tokens: 3, output_tokens: 1 }, usage(2, 101), usage(3, 1, 3, 1)]) {
    const gate = createHalBudget({ capUSD: 1, maxRequests: 3 })
    assert.equal(await gate.reserve({ ...body(), model: 'another-model' }, route), undefined)
    assert.equal(await gate.reserve({ ...body(), tools: [{ type: 'web_search' }] }, route), undefined)
    const settle = await gate.reserve(body(), route)
    assert.equal(settle(receipt), null)
    assert.deepEqual(gate.snapshot(), { requests: 1, stopped: true, heldUSD: 0.262575, settledCostUSD: 0 })
    assert.equal(await gate.reserve(body(), route), undefined)
  }
})

test('one pricing table accounts for reads, writes, reasoning and whole-request long-context pricing', () => {
  assert.equal(halEstimateUSD(usage(100_000, 1_000)), 0.0105)
  assert.equal(halEstimateUSD({ ...usage(100_000, 1_000, 80_000, 10_000),
    output_tokens_details: { reasoning_tokens: 900 } }), 0.00355)
  assert.equal(halEstimateUSD(usage(272_000, 2)), 0.027201)
  assert.equal(halEstimateUSD(usage(272_001, 2)), 0.0544017)
  const summary = halCostSummary([{ costUSD: 0.0105 }, { costUSD: null }])
  assert.deepEqual([summary.costUSD, summary.knownCostUSD, summary.unsettledRequests], [null, 0.0105, 1])
  for (const [model, tier, expected] of [['gpt-6-luna-2026-11-01', 'default', true],
    ['gpt-6-luna', 'priority', false], ['some-other-model', 'default', false]]) {
    const row = {}
    recordHalUsage(row, { type: 'response.in_progress', response: { model, usage: usage(1, 1) } }, route)
    assert.equal(row.usage, undefined)
    recordHalUsage(row, { type: 'response.completed', response: { model, service_tier: tier, usage: usage(1, 1) } }, route)
    assert.equal(row.usageVerified, expected)
  }
})

test('the forwarding ledger equals the UTF-8 JSON received after sampler and budget mutations', async () => {
  let received
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    received = Buffer.concat(chunks)
    res.writeHead(204).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const payload = body()
    delete payload.max_output_tokens
    const ingress = Buffer.byteLength(JSON.stringify(payload))
    payload.reasoning = { effort: 'xhigh' }
    const gate = createHalBudget({ capUSD: 1, maxRequests: 1 })
    const settle = await gate.reserve(payload, route)
    const row = {}
    const response = await forwardHalRequest('http://127.0.0.1:' + server.address().port + route, 'fixture', payload, row)
    assert.equal(response.status, 204)
    assert.deepEqual(JSON.parse(received), { ...body(), reasoning: { effort: 'xhigh' }, max_output_tokens: 128_000, service_tier: 'default' })
    assert.equal(received.length, row.requestBytes)
    assert.notEqual(ingress, row.requestBytes)
    assert.equal(settle(usage(100_000, 1_000)), halEstimateUSD(usage(100_000, 1_000)))
    assert.equal(await gate.reserve(body(), route), undefined)
  } finally { await new Promise(resolve => server.close(resolve)) }
})

test('Matrix bounds single text Chat requests and charges its terminal usage only once', async () => {
  const gate = createHalBudget({ capUSD: 0.4, maxRequests: 3, allowChat: true })
  const path = '/v1/chat/completions'
  const payload = { model: 'gpt-6-luna', messages: [{ role: 'user', content: 'test' }] }
  assert.equal(await gate.reserve({ ...payload, n: 2 }, path), undefined)
  const settle = await gate.reserve(payload, path)
  assert.equal(typeof settle, 'function')
  assert.equal(await gate.reserve({ ...payload }, path), undefined)
  const row = {}
  recordHalUsage(row, { id: 'c', model: payload.model, choices: [], usage: { prompt_tokens: 20, completion_tokens: 2,
    prompt_tokens_details: { cached_tokens: 10, cache_write_tokens: 5 } } }, path)
  assert.equal(settle(row.usage, row.responseId), 0.000002225)
  assert.equal(settle(row.usage, row.responseId), undefined)
})

test('a reservation cancelled before forwarding releases the request slot and money once', async () => {
  assert.throws(() => createHalBudget({ capUSD: NaN, maxRequests: 1 }), RangeError)
  const gate = createHalBudget({ capUSD: 1, maxRequests: 1 })
  const pending = await gate.reserve(body(), route)
  pending.cancelBeforeSend()
  pending.cancelBeforeSend()
  assert.equal(pending(usage(10, 10)), undefined)
  assert.deepEqual(gate.snapshot(), { stopped: false, heldUSD: 0, settledCostUSD: 0, requests: 0 })
  const sent = await gate.reserve(body(), route)
  sent(usage(10, 10))
  sent.cancelBeforeSend()
  assert.deepEqual(gate.snapshot(), { stopped: false, heldUSD: 0, settledCostUSD: 0.000006, requests: 1 })
})

test('the 30-minute HAL gate rejects lifetime overrides and settles the verified write buckets', async () => {
  const request = body()
  const gate = createHalBudget({ capUSD: 0.50, maxRequests: 12, pinCache30m: true })
  assert.equal(await gate.reserve({ ...body(), prompt_cache_retention: '24h' }, route), undefined)
  assert.equal(await gate.reserve({ ...body(), prompt_cache_options: { mode: 'implicit', ttl: '12h' } }, route), undefined)
  assert.equal(await gate.reserve({ ...body(), input: [{ role: 'developer', content: [{
    type: 'input_text', text: 'fixture', prompt_cache_breakpoint: { mode: 'explicit', ttl: '12h' },
  }] }] }, route), undefined)
  const settle = await gate.reserve(request, route)
  assert.deepEqual(request.prompt_cache_options, { ttl: '30m' })
  assert.equal(settle.reservedUSD, 0.262575)
  const receipt = usage(1000, 20, 400, 300)
  receipt.input_tokens_details.cache_write_tokens_details = { ttl_30m_tokens: 300, ttl_12h_tokens: 0 }
  assert.equal(settle(receipt, 'resp_30m'), 0.0000815)
  const mixed = usage(1000, 20, 400, 300)
  mixed.input_tokens_details.cache_write_tokens_details = { ttl_30m_tokens: 100, ttl_12h_tokens: 200 }
  assert.equal(halEstimateUSD(mixed), 0.0001065)
  const next = await gate.reserve(body(), route)
  assert.equal(next(mixed), null)
  assert.equal(gate.snapshot().stopped, true)
  assert.equal(gate.snapshot().heldUSD, next.reservedUSD)
  mixed.input_tokens_details.cache_write_tokens_details.ttl_12h_tokens = 123
  assert.equal(halEstimateUSD(mixed), null)
})
