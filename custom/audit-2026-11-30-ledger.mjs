import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const reportDir = fileURLToPath(new URL('.', import.meta.url))
const archive = process.env.DSH_LAB_ARCHIVE || join(reportDir, '..', '..', 'LocalMcpHub', 'tool-library', 'runs')
const runs = [
  ['fullstack', 'exp-hal-composite-sQdOHw/L1_fullstack_repair', 'Direct'],
  ['fullstack', 'exp-hal-composite-sQdOHw/L1_fullstack_repair', 'E'],
  ['multipage', 'exp-hal-composite-sQdOHw/L2_multipage_iter', 'Direct'],
  ['multipage', 'exp-hal-composite-sQdOHw/L2_multipage_iter', 'E'],
  ['cinema', 'exp-hal-cinema-qdNPUP', 'Direct'],
  ['cinema', 'exp-hal-cinema-qdNPUP', 'E'],
  ['cinema-repeat', 'exp-hal-cinema-k70iDN', 'E'],
]
const historicalRate = { input: 2.5, cached: 0.25, output: 10 }
const standardLunaRate = { input: 0.10, cached: 0.01, output: 0.50 }

const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
function toolTargets(calls) {
  return (calls ?? []).map(call => {
    if (call.name !== 'hub_exec') return call.name
    try {
      const key = JSON.parse(call.arguments).toolName
      if (typeof key === 'string' && /^[\w./:-]{1,120}$/.test(key)) return 'hub_exec>' + key
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
    return 'hub_exec>unknown'
  })
}
function phase(names) {
  if (names.length === 0) return 'unconfirmed_no_tool'
  if (names.every(name => name === 'hub_search')) return 'discovery'
  if (names.every(name => name.includes('skills__') || name.includes('>skills/'))) return 'skill_read'
  if (names.every(name => name.includes('playwright'))) return 'browser_validation_or_interaction'
  if (names.every(name => ['glob', 'grep', 'read', 'edit', 'write'].includes(name))) return 'workspace_inspect_or_edit'
  return 'business_or_mixed'
}
function money(usage, rates) {
  if (!usage) return {}
  const input = usage.input_tokens
  const cached = usage.input_tokens_details?.cached_tokens
  const output = usage.output_tokens
  const reasoning = usage.output_tokens_details?.reasoning_tokens
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output)) return {}
  if (!Number.isSafeInteger(cached) || cached < 0 || cached > input) return { input, output, reasoning }
  return {
    input, cached, uncached: input - cached, output, reasoning,
    uncachedUsd: (input - cached) * rates.input / 1e6,
    cachedUsd: cached * rates.cached / 1e6,
    outputUsd: output * rates.output / 1e6,
    estimatedUsd: ((input - cached) * rates.input + cached * rates.cached + output * rates.output) / 1e6,
  }
}
const fmtUsd = value => value === undefined ? '' : value.toFixed(8)

function normalize(raw, options) {
  const { dataset, task, group, rates, costBasis, bodyPoint } = options
  const tools = toolTargets(raw.toolCalls)
  const { input, cached, uncached, output, reasoning, uncachedUsd, cachedUsd, outputUsd, estimatedUsd } = money(raw.usage, rates)
  return {
    dataset, task, group, trial: raw.trial, turn: raw.turn, request: raw.request, status: raw.status,
    sent: raw.sent ?? 'yes', finished: raw.finished, phase: raw.phase ?? phase(tools),
    phase_evidence: raw.phaseEvidence ?? (raw.sent === 'no' ? 'local_sampler_status' : 'outgoing_tool_request_only'),
    body_kb: (raw.requestBytes / 1000).toFixed(3), body_point: raw.sent === 'no' ? 'prepared_not_forwarded' : bodyPoint, model: raw.model ?? 'gpt-6-luna',
    model_evidence: raw.model ? 'upstream_response' : raw.sent === 'no' ? 'locally_blocked' : 'configured_in_experiment',
    reasoning_effort: raw.reasoningEffort, previous_response: raw.hasPrevResp, tool_definitions: raw.toolDefsCount,
    added_tools_in_input: raw.inputAddedTools?.join(' | '),
    fixture_tools_in_top_level: raw.topLevelFixtureNames?.join(' | '),
    tool_results_in_request: raw.toolOutputsInInput, tool_errors_in_request: raw.toolErrorsInInput,
    requested_tools: tools.join(' | '), input_tokens: input, cached_input_tokens: cached,
    cache_write_tokens: raw.usage?.input_tokens_details?.cache_write_tokens,
    uncached_input_tokens: uncached, output_tokens: output, reasoning_tokens: reasoning,
    uncached_usd: fmtUsd(uncachedUsd), cached_usd: fmtUsd(cachedUsd), output_usd: fmtUsd(outputUsd),
    estimated_usd: fmtUsd(estimatedUsd), cost_basis: costBasis,
    usage_status: estimatedUsd !== undefined ? 'complete_for_estimate' : raw.sent === 'no' ? 'blocked_before_send' : 'unsettled',
    first_full_or_reason: raw.request === 1 && !raw.hasPrevResp ? 'first_full' : !raw.hasPrevResp ? 'full_cause_unconfirmed' : '',
    reserve_usd: fmtUsd(raw.reserveUsd),
  }
}
function summarize(rows) {
  const sum = (subset, field) => subset.reduce((total, row) => total + (Number(row[field]) || 0), 0)
  return {
    requests: rows.length, sent: rows.filter(row => row.sent === 'yes').length, settled: rows.filter(row => row.usage_status === 'complete_for_estimate').length,
    non200: rows.filter(row => row.status !== 200).length,
    full: rows.filter(row => !row.previous_response).map(row => row.request),
    totalKB: sum(rows, 'body_kb').toFixed(3),
    cachePct: (100 * sum(rows, 'cached_input_tokens') / sum(rows, 'input_tokens')).toFixed(2),
    input: sum(rows, 'input_tokens'), cache: sum(rows, 'cached_input_tokens'),
    output: sum(rows, 'output_tokens'), reasoning: sum(rows, 'reasoning_tokens'),
    usd: fmtUsd(sum(rows, 'estimated_usd')),
    categories: Object.fromEntries([...new Set(rows.map(row => row.phase))].map(phaseName => {
      const selected = rows.filter(row => row.phase === phaseName)
      return [phaseName, [selected.length, fmtUsd(sum(selected, 'estimated_usd'))]]
    })),
  }
}

const outputRows = []
for (const [task, run, group] of runs) {
  const subdir = task.startsWith('cinema') ? join(run, group) : run + '_' + group
  const data = readJson(join(archive, subdir, 'requests.json'))
  const rows = data.map(raw => normalize(task.startsWith('cinema') ? { turn: 1, ...raw } : raw, {
    dataset: 'historical', task, group, rates: historicalRate,
    costBasis: 'legacy_script_rates', bodyPoint: 'sampler_incoming_before_forward',
  }))
  assert.deepEqual(rows.map(row => row.request), rows.map((_, index) => index + 1))
  const summary = summarize(rows)
  if (summary.settled === rows.length) {
    assert.ok(Math.abs(Number(summary.usd) - data.at(-1).cumCostUSD) <= 0.000051)
  }
  console.log(JSON.stringify({ task, group, ...summary }))
  outputRows.push(...rows)
}
if (process.argv[2]) {
  const live = process.argv.slice(2).flatMap(path => readJson(path).map(row => ({
    ...row, trial: row.trial ?? basename(dirname(path)),
  })))
  for (const group of [...new Set(live.map(raw => raw.group))]) {
    const data = live.filter(raw => raw.group === group)
    const rows = data.map(raw => normalize(raw, {
      dataset: 'live', task: 'synthetic_state_lookup', group, rates: standardLunaRate,
      costBasis: 'official_standard_short_text_estimate', bodyPoint: 'exact_serialized_body_given_to_fetch',
    }))
    outputRows.push(...rows)
    console.log(JSON.stringify({ task: 'synthetic_state_lookup', group, ...summarize(rows) }))
  }
}

function cell(value) {
  const str = String(value ?? '')
  return '"' + str.replaceAll('"', '""') + '"'
}
const columns = Object.keys(outputRows[0])
const csv = [columns.join(','), ...outputRows.map(row => columns.map(col => cell(row[col])).join(','))]
writeFileSync(join(reportDir, 'AUDIT-2026-11-30-requests.csv'), '\uFEFF' + csv.join('\r\n') + '\r\n', 'utf8')
