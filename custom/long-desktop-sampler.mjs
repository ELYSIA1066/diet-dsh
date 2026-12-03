/** The Responses wire ledger for isolated desktop comparisons. */
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { Transform, Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { createHalBudget, forwardHalRequest, halUsageUnits, recordHalUsage } from './hal-budget.mjs'
import { resumeResponseEvents } from './long-desktop-background.mjs'

export const MODEL = 'gpt-6-luna'
export const OUTPUT_LIMIT = 8192
const api = 'https://api.openai.com/v1/responses'
const route = '/v1/responses'
const kb = value => Buffer.byteLength(JSON.stringify(value ?? null), 'utf8') / 1000
export const hash = value => createHash('sha256').update(value).digest('hex')
export const unique = values => [...new Set(values)]

function imageParts(item) {
  return [item.content, item.output].flatMap(parts => Array.isArray(parts)
    ? parts.filter(part => part?.type === 'input_image') : [])
}

function analyzeRequest(body, row, trail) {
  const items = body.input ?? []
  const outputs = items.filter(item => item.type === 'function_call_output')
  const images = items.flatMap(item => imageParts(item).map(image => ({ image, callId: item.call_id })))
  const newTools = items.filter(item => item.type === 'additional_tools')
  row.tools = (body.tools ?? []).map(tool => tool.name)
  row.additionalTools = newTools.flatMap(item => (item.tools ?? []).map(tool => tool.name))
  row.toolKB = body.tools ? kb(body.tools) : 0
  row.toolDeclarations = hash(JSON.stringify(body.tools ?? []))
  row.pwshToolKB = (body.tools ?? []).filter(tool => tool.name === 'pwsh').reduce((sum, tool) => sum + kb(tool), 0)
  row.additionalToolsKB = newTools.length ? kb(newTools) : 0
  row.outputKB = outputs.length ? kb(outputs) : 0
  row.imageKB = images.length ? kb(images.map(({ image }) => image)) : 0
  row.imgCount = images.length
  row.imageRefs = images.filter(({ image }) => !String(image.image_url ?? '').startsWith('data:')).length
  row.replayedImageKB = 0
  row.replayedOutputKB = 0
  row.results = []
  for (const { image, callId } of images) {
    const attachment = image.file_id ?? hash(String(image.image_url ?? ''))
    const id = callId ? callId + ':' + attachment : attachment
    if (trail.images.has(id)) row.replayedImageKB += kb(image)
    trail.images.add(id)
  }
  for (const output of outputs) {
    const id = hash(JSON.stringify(output.output ?? null))
    const callId = typeof output.call_id === 'string' && output.call_id ? hash(output.call_id).slice(0, 16) : undefined
    const replayed = Boolean(callId && trail.results.has(callId))
    if (replayed) row.replayedOutputKB += kb(output)
    if (callId) trail.results.add(callId)
    row.results.push({ callId,
      digest: id.slice(0, 16), replayed, kb: kb(output),
      error: /"isError"\s*:\s*true|Invalid arguments|Tool failed|tool execution failed|invalid_type/i.test(JSON.stringify(output.output ?? null)) })
  }

  // When the wire request is incremental, the referenced accepted prefix is
  // included in this reconstruction. Provider input_tokens is the authority
  // for billed context size. This estimate does not sum previously billed units.
  const previous = trail.responses.get(body.previous_response_id)
  row.rehydratedInputKB = (previous?.inputKB ?? 0) + kb(items)
  row.hostInputKB = row.rehydratedInputKB + row.toolKB + (body.instructions ? kb(body.instructions) : 0)
  row.contextTokensEstimate = Math.round(row.hostInputKB * 250)
  row.hasPrev = Boolean(body.previous_response_id)
  row.previousHash = body.previous_response_id ? hash(body.previous_response_id).slice(0, 12) : ''
  row.compaction = row.purpose === 'compaction' || items.some(item =>
    JSON.stringify(item.content ?? null).includes('Output only the checkpoint text'))
  // Record coarse evidence markers, never save the tool replies or raw prompts.
  row.probeVideo = outputs.some(item => /(?:duration|duration_seconds|durationSec)/.test(JSON.stringify(item.output)))
  for (const output of outputs) {
    const content = JSON.stringify(output.output ?? null)
    row.toolError ||= /"isError"\s*:\s*true|Invalid arguments|Tool failed|tool execution failed|invalid_type/i.test(content)
    if (content.includes('Call a mounted alias directly')) {
      row.mountFull ||= /Mounted 0 tools\./i.test(content) && /hub_exec/.test(content)
      row.aliases = unique([...(row.aliases ?? []), ...(content.match(/\bext__[a-z0-9_-]+/gi) ?? [])])
    }
  }
}

function action(item) {
  let args
  try { args = JSON.parse(item.arguments ?? '{}') }
  catch (error) { if (!(error instanceof SyntaxError)) throw error }
  const method = item.name === 'hub_exec' ? args?.toolName ?? item.name : item.name
  const values = item.name === 'hub_exec' ? args?.arguments : args
  const stable = values && typeof values === 'object'
    ? Object.fromEntries(Object.entries(values).sort(([a], [b]) => a.localeCompare(b))) : values
  return {
    name: item.name,
    method,
    callId: hash(String(item.call_id ?? '')).slice(0, 16),
    digest: hash(JSON.stringify(stable ?? null)).slice(0, 16),
    argumentValid: args !== undefined,
    chineseSearch: item.name === 'hub_search' && typeof args?.query === 'string' && /\p{Script=Han}/u.test(args.query),
    spillRead: ['read', 'grep'].includes(item.name) && typeof (args?.file_path ?? args?.path) === 'string'
      && /(?:dsh-spill-|[\\/]spill[\\/])/.test(args.file_path ?? args.path),
  }
}

function acceptEvent(row, ev, parse, started) {
  if (['response.created', 'response.in_progress'].includes(ev.type) && /^resp_[A-Za-z0-9_-]+$/.test(ev.response?.id)) {
    parse.responseId = ev.response.id
  }
  if (!parse.firstMs && ['response.output_text.delta', 'response.function_call_arguments.delta'].includes(ev.type)) {
    parse.firstMs = Date.now() - started
  }
  if (ev.type === 'response.output_text.delta' && parse.answer.length < 64_000) parse.answer += ev.delta ?? ''
  if (ev.type === 'response.output_item.done' && ev.item?.type === 'function_call') {
    parse.calls.set(ev.item.call_id ?? ev.item.id, action(ev.item))
  }
  if (ev.type === 'response.failed' || ev.type === 'response.incomplete' || ev.type === 'response.completed') {
    parse.terminalKB = kb(ev.response?.output ?? [])
    row.terminal = ev.type
    row.incomplete = ev.response?.incomplete_details?.reason
    recordHalUsage(row, ev, route)
  }
}

function inspectStream(row, parse, started) {
  const decoder = new TextDecoder()
  let pending = ''
  function line(text) {
    if (!text.startsWith('data:') || text.slice(5).trim() === '[DONE]') return
    let event
    try { event = JSON.parse(text.slice(5)) }
    catch (error) { if (error instanceof SyntaxError) { parse.invalidSse = true; return } throw error }
    if (event && typeof event.type === 'string') acceptEvent(row, event, parse, started)
  }
  return new Transform({
    transform(chunk, _encoding, next) {
      pending += decoder.decode(chunk, { stream: true })
      const lines = pending.split('\n')
      pending = lines.pop()
      for (const value of lines) line(value)
      next(null, chunk)
    },
    flush(next) {
      pending += decoder.decode()
      if (pending) line(pending)
      next()
    },
  })
}

async function readBytes(req) {
  const chunks = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    if (length > 32_000_000) throw new RangeError('Sampler input exceeds local measurement capacity')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function supportedImages(body) {
  return body.input.every(item => item && imageParts(item).every(part =>
    typeof part.image_url === 'string' && /^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/]+=*$/i.test(part.image_url)))
}

export function makeTrialBudget(capUSD, maxRequests, allowBackground = false) {
  return createHalBudget({ capUSD, maxRequests, pinCache30m: true, allowBackground })
}

async function lookupTerminal(id, key, signal) {
  if (!/^resp_[A-Za-z0-9_-]+$/.test(id ?? '')) return undefined
  for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
    if (attempt) await delay(1_500, undefined, { signal }).catch(() => undefined)
    if (signal.aborted) break
    try {
      const response = await fetch(api + '/' + id, {
        headers: { authorization: 'Bearer ' + key }, redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
      })
      if (!response.ok) { await response.body?.cancel(); continue }
      const detail = await response.json()
      if (detail?.id === id && ['completed', 'failed', 'incomplete'].includes(detail.status)) return detail
    } catch (error) {
      if (!(error instanceof Error)) throw error
    }
  }
  return undefined
}

/** Verify an orphaned output against the exact call observed on its accepted parent response. */
export function canRebuildToolOutput(body, detail, parentCalls) {
  if (!body.previous_response_id || (detail?.code ?? detail?.type) !== 'invalid_request_error' || detail.param !== 'input') return false
  const id = /^No tool call found for function call output with call_id (call_[A-Za-z0-9_-]+)\.?$/.exec(detail.message)?.[1]
  return Boolean(id && parentCalls?.has(hash(id).slice(0, 16)) &&
    body.input.some(item => item?.type === 'function_call_output' && item.call_id === id))
}

export async function listenSampler(state, {
  key, budget, global, maxRequests, journal, recoveryJournal, mock, trialDeadline, expectedSessionHash, requestOffset = 0, background = false, previousResults = [],
  outputLimit = OUTPUT_LIMIT, reasoningEffort = 'medium', admit,
}) {
  const rows = []
  const responseTrail = { images: new Set(), results: new Set(previousResults), responses: new Map() }
  const bearer = 'desktop-lab-' + randomUUID()
  const runAbort = new AbortController()
  const active = new Set()
  const journalRow = (kind, row) => appendFileSync(journal, JSON.stringify({ kind, ...row }) + '\n')
  const dispatched = new Set()
  const server = createServer((req, res) => {
    if (req.url !== route || req.method !== 'POST' || req.headers.authorization !== 'Bearer ' + bearer) {
      res.writeHead(404).end()
      return
    }
    const processing = handle(req, res).catch(error => {
      state.failure = error instanceof Error ? error.name : 'Unknown error'
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
    active.add(processing)
    void processing.then(() => active.delete(processing))
  })

  function stopBeforeSend(row, signal, res, reason) {
    row.status = 403
    row.blocked = reason
    state.blocked = reason
    journalRow('finished', row)
    if (!signal.aborted && !res.destroyed) {
      res.writeHead(row.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: reason } }))
    }
  }

  async function handle(req, res) {
    const start = Date.now()
    const signal = runAbort.signal
    const row = { trial: state.id, group: state.group, case: state.seed, turn: state.turn,
      phase: state.phase, request: requestOffset + rows.length + 1, time: new Date(start).toISOString(), sent: false }
    if (state.hubOptimization) row.hubOptimization = true
    const estimate = req.headers['x-dsh-lab-estimated-tokens']
    if (typeof estimate === 'string' && /^\d+$/.test(estimate)) row.hostInputTokens = Number(estimate)
    const session = req.headers['x-dsh-lab-session']
    if (typeof session === 'string') row.sessionHash = hash(session).slice(0, 12)
    row.purpose = req.headers['x-dsh-lab-purpose']
    rows.push(row)
    let settle
    const parse = { answer: '', calls: new Map(), firstMs: 0, terminalKB: 0, invalidSse: false }
    try {
      const raw = await readBytes(req)
      row.preparedKB = raw.length / 1000
      if (expectedSessionHash && (state.phase === 'restore' || row.sessionHash !== expectedSessionHash)) {
        stopBeforeSend(row, signal, res, 'Desktop request does not belong to the checkpoint session')
        return
      }
      const body = JSON.parse(raw.toString('utf8'))
      if (!body || !Array.isArray(body.input) || body.model !== MODEL || !supportedImages(body)) {
        stopBeforeSend(row, signal, res, 'Unverified model or input modality')
        return
      }
      if (admit && !admit(body, row)) {
        stopBeforeSend(row, signal, res, 'Request did not match an approved review batch')
        return
      }
      row.requestModel = body.model
      analyzeRequest(body, row, responseTrail)
      body.max_output_tokens = Math.min(body.max_output_tokens ?? outputLimit, outputLimit)
      if (reasoningEffort !== null) body.reasoning = { ...body.reasoning, effort: reasoningEffort }
      row.outputLimit = body.max_output_tokens
      row.reasoningEffort = body.reasoning?.effort ?? null
      body.stream = true
      if (background) {
        body.background = true
        body.store = true
      }
      if (body.reasoning?.mode && body.reasoning.mode !== 'standard') {
        stopBeforeSend(row, signal, res, 'Unverified reasoning mode')
        return
      }
      if (signal.aborted || res.destroyed || global.uncertain || Date.now() >= trialDeadline || dispatched.size >= maxRequests) {
        stopBeforeSend(row, signal, res, 'Time, request, or verified-usage limit')
        return
      }
      if (budget) settle = await budget.reserve(body, route)
      if ((budget && !settle) || signal.aborted || res.destroyed || global.uncertain || dispatched.size >= maxRequests) {
        if (settle) { settle.cancelBeforeSend(); settle = undefined }
        stopBeforeSend(row, signal, res, 'Request or reserved cost limit')
        return
      }
      row.requestKB = kb(body)
      row.reserveUSD = settle?.reservedUSD ?? 0
      row.sent = true
      dispatched.add(row.request)
      journalRow('dispatched', row)
      if (mock) {
        const { status, response } = mock(body, row)
        row.status = status
        res.writeHead(status, { 'content-type': status === 200 ? 'text/event-stream' : 'application/json' })
        await pipeline(Readable.from([Buffer.from(response)]), inspectStream(row, parse, start), res)
      } else {
        const response = await forwardHalRequest(api, key, body, row, signal)
        row.status = response.status
        const requestId = response.headers.get('x-request-id')
        if (requestId && /^[A-Za-z0-9_-]{1,120}$/.test(requestId)) parse.upstreamRequestId = requestId
        const headers = { 'content-type': response.headers.get('content-type') ?? 'application/json' }
        if (!response.ok) {
          const diagnostic = await response.text()
          if (/previous_response_not_found|invalid_previous_response_id|previous response.+not found/i.test(diagnostic)) {
            row.errorType = 'invalid_previous_response_id'
          } else {
            try {
              const detail = JSON.parse(diagnostic).error
              row.errorType = String(detail?.code ?? detail?.type ?? 'provider_error').slice(0, 100)
              row.errorParam = typeof detail?.param === 'string' ? detail.param.slice(0, 100) : undefined
              const safeMessage = typeof detail?.message === 'string' && ['invalid_request_error', 'unsupported_parameter'].includes(row.errorType)
              row.errorSummary = safeMessage ? detail.message.replaceAll(key, '[redacted]').slice(0, 180) : undefined
              const parent = responseTrail.responses.get(body.previous_response_id)
              if (background && response.status === 400 && canRebuildToolOutput(body, detail, parent?.calls) && settle?.retainForRetry()) {
                row.recoveryHeld = true
                row.downstreamStatus = 404
                res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: {
                  code: 'previous_response_not_found',
                  message: 'previous_response_not_found: linked response rejected its locally verified tool output',
                  type: 'invalid_request_error',
                } }))
                return
              }
            } catch (error) {
              if (!(error instanceof SyntaxError)) throw error
              row.errorType = 'provider_error'
            }
          }
          res.writeHead(response.status, headers).end(diagnostic)
          return
        }
        res.writeHead(response.status, headers)
        const payload = background ? Readable.from(resumeResponseEvents(response, {
          signal,
          resume: (id, cursor) => fetch(api + '/' + id + '?stream=true&starting_after=' + cursor,
            { headers: { authorization: 'Bearer ' + key }, redirect: 'error', signal }),
          onResume: attempt => { row.streamResumes = attempt },
        })) : Readable.fromWeb(response.body)
        await pipeline(payload, inspectStream(row, parse, start), res)
      }
    } catch (error) {
      row.errorType = signal.aborted ? 'cancelled' : error instanceof Error ? error.name : 'unknown'
      const code = error?.cause?.code ?? error?.code
      if (typeof code === 'string' && /^[A-Z0-9_]{2,64}$/.test(code)) row.errorCode = code
      if (!res.headersSent) res.writeHead(502)
      res.end()
      if (!row.sent) state.failure = row.errorType
    } finally {
      row.calls = [...parse.calls.values()]
      row.firstMs = parse.firstMs || null
      row.durationMs = Date.now() - start
      if (row.responseId && row.terminal === 'response.completed') {
        responseTrail.responses.set(row.responseId, { inputKB: row.rehydratedInputKB + parse.terminalKB,
          calls: new Set(row.calls.map(call => call.callId)) })
      }
      if (parse.answer) state.answers.set(row.turn, parse.answer)
      if (settle && row.sent && !row.recoveryHeld) {
        let verified = row.usageVerified && !parse.invalidSse && Boolean(halUsageUnits(row.usage))
        if (!verified && state.hubOptimization) {
          const detail = await lookupTerminal(parse.responseId ?? row.responseId, key, signal)
          if (detail) {
            recordHalUsage(row, { type: 'response.' + detail.status, response: detail }, route)
            verified = row.usageVerified && Boolean(halUsageUnits(row.usage))
            if (verified) {
              row.recoveredUsage = true
              row.providerTerminal = detail.status
              state.failure ??= 'Response usage recovered after the stream ended before desktop delivery was confirmed'
            }
          }
        }
        row.costUSD = settle(verified ? row.usage : undefined, row.responseId)
        if (row.costUSD == null) {
          global.uncertain = true
          state.failure ??= row.terminal ? 'Terminal usage or service tier could not be verified'
            : 'Upstream response ended without verifiable usage'
          const responseId = parse.responseId ?? row.responseId
          if (recoveryJournal && (responseId || parse.upstreamRequestId)) {
            appendFileSync(recoveryJournal, JSON.stringify({ request: row.request, time: row.time, responseId,
              upstreamRequestId: parse.upstreamRequestId }) + '\n')
          }
        }
        if (global.verifiedModel && row.actualModel && row.actualModel !== global.verifiedModel) {
          global.uncertain = true
          state.failure = 'Provider returned a different model from the preflight'
        }
      }
      row.units = halUsageUnits(row.usage)
      row.reasoning = row.usage?.output_tokens_details?.reasoning_tokens ?? null
      row.finished = true
      // The exported ledger uses only metadata and numeric usage.
      delete row.usage
      delete row.requestBytes
      delete row.responseId
      if (!row.blocked) journalRow('finished', row)
    }
  }

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    baseURL: 'http://127.0.0.1:' + server.address().port + '/v1', bearer, rows,
    async close() {
      runAbort.abort(new Error('Desktop trial closed'))
      const closing = new Promise(resolve => server.close(resolve))
      server.closeAllConnections()
      await Promise.all([closing, Promise.allSettled(active)])
    },
  }
}
