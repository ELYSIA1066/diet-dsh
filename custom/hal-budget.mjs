// Global Standard text-token rates, in integer nanodollars per token.
// https://developers.openai.com/api/docs/models/gpt-6-luna
const LUNA = { id: 'gpt-6-luna', context: 1_050_000, output: 128_000, longThreshold: 272_000,
  input: 100, read: 10, write: 125, write12h: 250, completion: 500 }
const count = n => Number.isSafeInteger(n) && n >= 0
const nanosPerDollar = 1e9
export const halPricingBasis = 'OpenAI GPT-6 Luna / global Standard / 2026-11-30'

function costNanos(input, output, read, write, write12h = 0) {
  const long = input > LUNA.longThreshold
  const prompt = (input - read - write - write12h) * LUNA.input + read * LUNA.read
    + write * LUNA.write + write12h * LUNA.write12h
  return prompt * (long ? 2 : 1) + output * LUNA.completion * (long ? 1.5 : 1)
}

export function halUsageUnits(usage) {
  const input = usage?.input_tokens ?? usage?.prompt_tokens
  const output = usage?.output_tokens ?? usage?.completion_tokens
  const detail = usage?.input_tokens_details ?? usage?.prompt_tokens_details
  const read = detail?.cached_tokens ?? (input === 0 ? 0 : undefined)
  const write = detail?.cache_write_tokens ?? (input === 0 || read === input ? 0 : undefined)
  if (![input, output, read, write].every(count) || read + write > input ||
      input > LUNA.context || output > LUNA.output) return null
  const lifetimes = detail?.cache_write_tokens_details
  const write30m = lifetimes === undefined ? write : lifetimes?.ttl_30m_tokens
  const write12h = lifetimes === undefined ? 0 : lifetimes?.ttl_12h_tokens
  if (!count(write30m) || !count(write12h) || write30m + write12h !== write) return null
  return { input, output, read, ordinary: input - read - write, write30m, write12h }
}

function measuredCost(usage) {
  const units = halUsageUnits(usage)
  return units === null ? null : costNanos(units.input, units.output, units.read, units.write30m, units.write12h)
}

export function halEstimateUSD(usage) {
  const nanos = measuredCost(usage)
  return nanos === null ? null : nanos / nanosPerDollar
}

export function halCostSummary(rows) {
  let known = 0, unsettledRequests = 0
  for (const row of rows) {
    if (row.costUSD == null) unsettledRequests++
    else known += Math.round(row.costUSD * nanosPerDollar)
  }
  const knownCostUSD = known / nanosPerDollar
  return { costUSD: unsettledRequests ? null : knownCostUSD, knownCostUSD, unsettledRequests,
    pricingBasis: halPricingBasis, requestBodyMeasurement: 'serialized_json_passed_to_fetch' }
}

export function halStandardResponse(model, tier) {
  return (model === LUNA.id || /^gpt-6-luna-\d{4}-\d{2}-\d{2}$/.test(model)) &&
    (tier === 'default' || tier === undefined || tier === null)
}

export function recordHalUsage(row, event, route) {
  const response = route === '/v1/responses'
    ? (['response.completed', 'response.incomplete', 'response.failed'].includes(event.type) ? event.response : undefined)
    : (event.usage && Array.isArray(event.choices) &&
      (!event.choices.length || event.choices.every(choice => choice.finish_reason != null)) ? event : undefined)
  if (!response) return
  row.actualModel = response.model ?? null
  row.serviceTier = response.service_tier ?? null
  row.usage = response.usage ?? null
  row.usageVerified = halStandardResponse(response.model, response.service_tier)
  row.responseId = response.id ?? null
}

export function forwardHalRequest(url, key, body, row, signal) {
  const encoded = Buffer.from(JSON.stringify(body), 'utf8')
  row.requestBytes = encoded.length
  return fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
    redirect: 'error', body: encoded, signal,
  })
}

const countFields = [
  'model', 'input', 'instructions', 'tools', 'previous_response_id', 'reasoning',
  'text', 'parallel_tool_calls', 'tool_choice', 'truncation', 'conversation',
]
const supportedFields = new Set([
  ...countFields, 'max_output_tokens', 'service_tier', 'stream', 'store',
  'prompt_cache_key', 'prompt_cache_retention', 'prompt_cache_options', 'include',
  'temperature', 'top_p', 'metadata', 'user', 'stream_options', 'safety_identifier', 'background',
])
const inputTypes = new Set([
  'message', 'function_call', 'function_call_output', 'reasoning', 'configuration_update',
  'additional_tools', 'tool_search_call', 'tool_search_output', 'item_reference',
])
const functionsOnly = tools => tools === undefined ||
  (Array.isArray(tools) && tools.every(tool => tool?.type === 'function'))

// The older Matrix sampler also accepts text-only Chat Completions. That endpoint
// has no input counter here, so admit it only at the model's full context bound.
const chatFields = new Set(['model', 'messages', 'tools', 'tool_choice', 'parallel_tool_calls',
  'max_completion_tokens', 'max_tokens', 'temperature', 'top_p', 'reasoning_effort', 'stream',
  'stream_options', 'service_tier', 'store', 'metadata', 'prompt_cache_key', 'user', 'n'])
function boundedChat(body) {
  return Object.keys(body).every(key => chatFields.has(key)) && (body.n ?? 1) === 1 &&
    Array.isArray(body.messages) && body.messages.every(msg => msg && !msg.audio &&
      (msg.content == null || typeof msg.content === 'string' ||
       (Array.isArray(msg.content) && msg.content.every(part => part?.type === 'text')))) &&
    !(body.max_tokens != null && body.max_completion_tokens != null)
}

function hasSupportedCacheLifetime(body) {
  if (body.prompt_cache_retention != null && body.prompt_cache_retention !== 'in_memory') return false
  const settings = body.prompt_cache_options
  if (settings != null && (typeof settings !== 'object' || Array.isArray(settings) ||
      (settings.ttl != null && settings.ttl !== '30m'))) return false
  const pending = [body.input]
  while (pending.length) {
    const item = pending.pop()
    if (!item || typeof item !== 'object') continue
    const breakpoint = item.prompt_cache_breakpoint
    if (breakpoint != null && (typeof breakpoint !== 'object' || Array.isArray(breakpoint) ||
        (breakpoint.ttl != null && breakpoint.ttl !== '30m'))) return false
    for (const value of Object.values(item)) if (value && typeof value === 'object') pending.push(value)
  }
  return true
}

export function createHalBudget({ capUSD, maxRequests, countInput, allowChat = false, pinCache30m = false, allowBackground = false }) {
  const cap = Math.floor(capUSD * nanosPerDollar)
  if (!count(cap) || !count(maxRequests)) throw new RangeError('Invalid HAL budget or request limit')
  let spent = 0
  let held = 0
  let requests = 0
  let stopped = false
  const responses = new Set()

  return {
    async reserve(body, route) {
      if (stopped || requests >= maxRequests) return
      if (body?.model !== LUNA.id || !functionsOnly(body.tools)) return
      const chat = allowChat && route === '/v1/chat/completions'
      if (chat) {
        if (!boundedChat(body)) return
      } else if (route !== '/v1/responses' || !Array.isArray(body.input) || body.input.some(item => !item ||
        !inputTypes.has(item.type ?? (item.role && 'message')) || !functionsOnly(item.tools)) ||
        Object.keys(body).some(field => !supportedFields.has(field)) || body.conversation != null ||
        (body.previous_response_id != null && !responses.has(body.previous_response_id)) ||
        (body.background !== undefined && !(allowBackground && body.background === true && body.store === true && body.stream === true))) return
      const output = (chat ? body.max_completion_tokens ?? body.max_tokens : body.max_output_tokens) ?? LUNA.output
      if (!count(output) || output < 1 || output > LUNA.output) return

      if (!hasSupportedCacheLifetime(body)) return
      body.service_tier = 'default'
      if (!chat) {
        body.max_output_tokens = output
        if (pinCache30m) {
          delete body.prompt_cache_retention
          body.prompt_cache_options = { ...body.prompt_cache_options, ttl: '30m' }
        }
      } else if (body.max_tokens == null) body.max_completion_tokens = output
      let input = LUNA.context
      if (spent + held + costNanos(input, output, 0, input) > cap && !chat && countInput) {
        const request = Object.fromEntries(countFields.filter(key => key in body).map(key => [key, body[key]]))
        const measured = await countInput(request)
        if (count(measured) && measured <= LUNA.context) input = measured
      }
      const reserve = costNanos(input, output, 0, input)
      if (stopped || requests >= maxRequests || spent + held + reserve > cap) return
      held += reserve
      requests++

      let settled = false
      const settle = (usage, responseId) => {
        if (settled) return
        settled = true
        const inputUsed = chat ? usage?.prompt_tokens : usage?.input_tokens
        const outputUsed = chat ? usage?.completion_tokens : usage?.output_tokens
        const units = halUsageUnits(usage)
        const charged = units && costNanos(units.input, units.output, units.read, units.write30m, units.write12h)
        if (charged === null || units?.write12h !== 0 || !count(inputUsed) || !count(outputUsed) ||
            inputUsed > input || outputUsed > output || charged > reserve) {
          stopped = true
          return null
        }
        held -= reserve
        spent += charged
        if (typeof responseId === 'string' && responseId) responses.add(responseId)
        return charged / nanosPerDollar
      }
      settle.reservedUSD = reserve / nanosPerDollar
      settle.retainForRetry = () => {
        if (settled || !allowBackground) return false
        settled = true
        return true
      }
      settle.cancelBeforeSend = () => {
        if (settled) return
        settled = true
        held -= reserve
        requests--
      }
      return settle
    },
    snapshot() { return { requests, stopped, heldUSD: held / nanosPerDollar, settledCostUSD: spent / nanosPerDollar } },
  }
}

export async function countHalInput(upstream, key, payload) {
  try {
    const response = await fetch(new URL('/v1/responses/input_tokens', upstream), {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      redirect: 'error', body: JSON.stringify(payload), signal: AbortSignal.timeout(8_000),
    })
    if (response.ok) return (await response.json()).input_tokens
    await response.body?.cancel()
  } catch (error) {
    if (!(error instanceof Error)) throw error
  }
}
