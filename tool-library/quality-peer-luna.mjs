/** Compare reviewed alternatives on identical task prompts using the remaining audit budget. */
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { cases, reviewedSkills } from './quality-tasks.mjs'
import { approvedDocuments, providerKey, runArm, TrialHub } from './quality-trials.mjs'
import { makeTrialBudget } from '../custom/long-desktop-sampler.mjs'

const additional = {
  'baoyu-format-markdown': 'dd94f2dacf19d418307b9ea5884b2dcafbc1a21c69c3a6456af2ae24f2dd1d7e',
  'baoyu-markdown-to-html': 'fc6492474dd00b6b56436e7581292e2c103a4273d7f9877e2eea278c2a668a8b',
  'markdown-html-orchestrator': '6e42f5f87e3e70690f9f2c7a0b9c2fd78409c4b506899833601033274eb07e0d',
  'code-documentation': 'a0303bcb438070ba5107de728663d0b1a5a8dc7fe01719ac5a2d41732b4812af',
  'code-documentation-doc-generate': '2eb62b35c89c481e7e720a82044b57ff85bdd808b13b4aa9c0ef52277a56fc75',
  mermaid: '716a06fcefebc2eea28c99f0857bac881029931dcf87673999678773b4201234',
  'mermaid-diagram-specialist': 'fe0397b0098f5180f350d3afb5510a89403520d84d73671aa5494aff8af8b6ee',
  'mermaid-diagrams': 'cbc1418b9fd79c73677e54898d5ce61386d0ff59f324bb8f240adc9d20a39b60',
  'mermaid-expert': 'c058bba0add9f48da5f72191e7960307846fb15266b0599a1877dc85348724d1',
}
const skills = (...names) => names.map(name => 'skills:' + name)
const groups = [
  ['csv.parse', 'skills:csv-parse', skills('csv-parse', 'csv-data-summarizer')],
  ['csv.template', 'skills:csv-manual-export', skills('csv-manual-export', 'csv-parse')],
  ['markdown.readme', 'skills:markdown-writer',
    skills('markdown-writer', 'code-documentation-doc-generate', 'baoyu-format-markdown', 'obsidian-markdown')],
  ['markdown.html', 'skills:markdown-to-html',
    skills('markdown-to-html', 'baoyu-markdown-to-html', 'markdown-html-orchestrator')],
  ['mermaid.flowchart', 'skills:markdown-mermaid-writing',
    skills('markdown-mermaid-writing', 'mermaid', 'mermaid-diagram-specialist', 'mermaid-diagrams', 'mermaid-expert')],
  ['code.trace', 'skills:code-documentation-code-explain',
    skills('code-documentation-code-explain', 'code-documentation', 'code-documentation-doc-generate')],
  ['video.trim', 'hub_video:video.trim_clip', ['skills:ffmpeg', 'hub_video:video.trim_clip', 'hub_video:video.batch']],
]

const [mode, output, priorPath] = process.argv.slice(2)
assert.ok(output && priorPath && ['mock', 'paid'].includes(mode))
const root = resolve(output)
const priorRoot = resolve(priorPath)
const prior = JSON.parse(await readFile(join(priorRoot, 'summary.json'), 'utf8'))
assert.ok(prior.mode === 'paid' && !prior.uncertain && !prior.budget.stopped && prior.budget.heldUSD === 0)
assert.ok(prior.budget.requests < 450 && prior.budget.settledCostUSD < 20)
await mkdir(root)
const engine = new TrialHub({ stateDirectory: join(root, 'state') })
try {
  const pins = new Map([...reviewedSkills, ...Object.entries(additional)])
  const names = [...new Set(groups.flatMap(([, , tools]) => tools).filter(key => key.startsWith('skills:')))]
  const docs = await approvedDocuments(engine, new Map(names.map(key => [key.slice(7), pins.get(key.slice(7))])))
  const matrix = [0, 1].flatMap(variant => groups.flatMap(([group, base, tools], groupIndex) => {
    const source = cases.find(item => item.variant === variant && item.key === base)
    assert.ok(source)
    return tools.map((key, index) => ({ ...source, id: [groupIndex + 1, variant + 1, index + 1].join('-'), key, group,
      ...(key === 'hub_video:video.batch' ? { args: { jobs: [{ op: 'trim', args: source.args }] } } : {}) }))
  }))
  await writeFile(join(root, 'matrix.json'), JSON.stringify(matrix.map(({ id, key, group, variant, prompt, artifact }) =>
    ({ id, key, group, variant, prompt, artifact })), null, 2) + '\n')
  const mock = mode === 'mock'
  if (!mock) {
    await writeFile(join(priorRoot, 'peer-budget-claim.json'), JSON.stringify({ run: root }) + '\n', { flag: 'wx' })
  }
  const trial = { mock, global: { uncertain: false, verifiedModel: prior.verifiedModel },
    budget: mock ? undefined : makeTrialBudget(20 - prior.budget.settledCostUSD, 450 - prior.budget.requests),
    key: mock ? undefined : await providerKey() }
  try {
    const baseline = await runArm(root, matrix[0], 'enabled', engine, docs, trial)
    assert.ok(baseline.verified && baseline.correct && baseline.attempted, 'Peer comparison preflight failed')
    let next = 1
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (next < matrix.length && !trial.global.uncertain && !trial.global.budgetHit) {
        const item = matrix[next++]
        const row = await runArm(root, item, 'enabled', engine, docs, trial)
        console.log(JSON.stringify({ group: item.group, tool: item.key, case: item.id, correct: row.correct,
          verified: row.verified, attempted: row.attempted, requests: row.requests, issue: row.issue }))
      }
    }))
  } finally {
    await writeFile(join(root, 'summary.json'), JSON.stringify({ mode,
      uncertain: trial.global.uncertain, budgetHit: trial.global.budgetHit ?? false, verifiedModel: trial.global.verifiedModel,
      budget: trial.budget?.snapshot(), previous: prior.budget, planned: matrix.length }, null, 2) + '\n')
  }
} finally { engine.closeAll() }
