/** Fixed retrieval and protocol checks for the Hub optimization trials. */
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { mockProvider } from './long-desktop-mock.mjs'

export const optimizationStages = ['retrieval', 'mount', 'declarations', 'retention']

export function evaluateRetrieval(engine, cases) {
  assert.equal(engine.items.length, engine.itemByKey.size)
  const expected = { zh: 36, en: 24, skill: 20, exact: 20, unsupported: 20 }
  assert.equal(new Set(cases.map(row => row.id)).size, 120)
  assert.equal(cases.length, 120)
  const evaluations = cases.map(row => {
    assert.ok(row.accept.every(key => engine.itemByKey.has(key)), row.id)
    const queryScope = /^mcp:([a-z0-9._-]+)\s/i.exec(row.query)?.[1]
    function run(improved) {
      const activeNative = improved ? new Set(['read', 'write', 'edit', 'glob', 'grep']) : undefined
      const result = engine.search(row.query, { limit: 4, maxPreMount: 0, improved, activeNative })
      const ids = result.shortCircuited ? result.nativeTools.map(name => 'native:' + name) : result.results.map(item => item.key)
      const first = row.accept.includes(ids[0])
      const within = queryScope === undefined || result.results.every(item => item.server === queryScope)
      return { ids, first, hit: ids.some(key => row.accept.includes(key)), within }
    }
    return { ...row, A: run(false), B: run(true) }
  })
  const stats = {}
  for (const [category, count] of Object.entries(expected)) {
    const rows = evaluations.filter(row => row.category === category)
    assert.equal(rows.length, count)
    stats[category] = Object.fromEntries(['A', 'B'].map(group => [group, {
      count, hit4: rows.filter(row => row[group].hit).length, first: rows.filter(row => row[group].first).length,
      returned: rows.filter(row => row[group].ids.length).length, within: rows.filter(row => row[group].within).length,
    }]))
  }
  return {
    pass: stats.zh.B.hit4 >= 27 && stats.zh.B.hit4 - stats.zh.A.hit4 >= 8 &&
      stats.en.B.hit4 >= stats.en.A.hit4 && stats.skill.B.hit4 >= stats.skill.A.hit4 &&
      stats.exact.B.first === 20 && stats.exact.B.within === 20 &&
      stats.unsupported.B.returned <= stats.unsupported.A.returned,
    stats, evaluations,
  }
}

const probes = {
  glob: ['glob', { pattern: 'retention-probe/*.txt' }],
  grep: ['grep', { pattern: 'PROBE_ROW_', path: 'retention-probe/long.log' }],
  pwsh: ['pwsh', { description: 'Print fixed output for the preview test',
    command: "1..44 | ForEach-Object { 'PROBE_ROW_{0:00} ' -f $_ + ('volume test segment ' * 5) }",
    timeoutMs: 15_000 }],
}
export const retentionMethods = Object.keys(probes)

export async function seedRetention(workspace) {
  const root = join(workspace, 'retention-probe')
  await mkdir(root)
  const rows = Array.from({ length: 44 }, (_, index) =>
    'PROBE_ROW_' + String(index + 1).padStart(2, '0') + ' ' + 'related-file inspection data '.repeat(5))
  await Promise.all([
    ...rows.map((_, index) => writeFile(join(root, 'frame-' + String(index + 1).padStart(2, '0') +
      '-' + 'proportional-contact-sheet-preview-candidate-entry-'.repeat(2) + '.txt'), 'preview\n')),
    writeFile(join(root, 'long.log'), rows.join('\n') + '\n'),
  ])
}

function toolText(body) {
  return body.input.filter(item => item.type === 'function_call_output').map(item =>
    typeof item.output === 'string' ? item.output : item.output?.map(part => part.text ?? '').join('') ?? '').join('\n')
}

export function optimizationMock(origin, root) {
  const steps = new Map()
  const locators = new Map()
  const confirmations = new Set()
  function mock(body, row) {
    const phase = row.phase
    const step = steps.get(phase) ?? 0
    steps.set(phase, step + 1)
    if (phase === 'mock_mount') {
      const calls = [
        ['hub_search', { query: 'mcp:playwright browser_navigate', limit: 1 }],
        ['hub_exec', { toolName: 'playwright/browser_navigate', arguments: { url: origin } }],
        ['hub_exec', { toolName: 'playwright/browser_snapshot', arguments: {} }],
      ]
      return mockProvider(body, row, calls[step] ?? null)
    }
    const prefix = 'mock_retention_'
    if (phase.startsWith(prefix)) {
      const tool = phase.slice(prefix.length)
      if (step === 1) {
        const path = /Full formatted result stored at: ([^\r\n]+?)\. Use read /.exec(toolText(body))?.[1]
        if (path) {
          const local = relative(root, path)
          assert.ok(isAbsolute(path) && local && !local.startsWith('..') && !isAbsolute(local), 'Spill escaped the trial')
          locators.set(tool, path)
        }
      }
      return mockProvider(body, row, step === 0 ? probes[tool] : null)
    }
    const readback = /^mock_readback_(glob|grep|pwsh)$/.exec(phase)?.[1]
    if (readback) {
      if (step === 1) {
        const marker = readback === 'glob' ? /frame-22-/ : /PROBE_ROW_22/
        if (marker.test(toolText(body))) confirmations.add(readback)
      }
      return mockProvider(body, row, step === 0 ? ['read', { file_path: locators.get(readback), offset: 1, limit: 80 }] : null)
    }
    return mockProvider(body, row)
  }
  return { mock, locators, confirmations }
}

export function stagesFromTrials(trials, retrieval, declarations) {
  const base = trials.baseline
  function compare(stage, phases, measure) {
    const summarize = trial => {
      const rows = trial.rows.filter(row => phases.includes(row.phase) && row.sent)
      return { requests: rows.length, kb: rows.reduce((sum, row) => sum + measure(row), 0),
        results: rows.filter(row => row.outputKB > 0).length, errors: rows.filter(row => row.toolError || row.status >= 400).length }
    }
    const A = summarize(base)
    const B = summarize(trials[stage])
    return { A, B, pass: base.pass && trials[stage].pass && B.requests === A.requests &&
      B.results === A.results && B.errors === A.errors && B.kb < A.kb }
  }
  const retention = retentionMethods.map(name => 'mock_retention_' + name)
  return {
    retrieval: { pass: base.pass && trials.retrieval.pass && retrieval.pass },
    mount: compare('mount', ['mock_mount'], row => row.additionalToolsKB),
    declarations: { ...declarations, pass: base.pass && trials.declarations.pass && declarations.B.kb < declarations.A.kb,
      wire: compare('declarations', ['probe', 'probe_followup'], row => row.toolKB) },
    retention: compare('retention', retention, row => row.outputKB),
  }
}
