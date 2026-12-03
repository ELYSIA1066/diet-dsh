/** Reconstruct semantic verdicts using the frozen tasks, evidence quotations and paid receipts. */
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { artifactHash, artifactFields, acceptFreshCase, acceptRubric, acceptReview, agreeReviews, checksForControls, sampleSource } from './quality-semantic.mjs'

const directory = process.argv[2]
assert.ok(directory, 'Supply the original audit directory')
const root = resolve(directory)
const names = ['semantic-rubrics', 'semantic-artifacts', 'semantic-reviews', 'semantic-controls', 'luna-wire', 'luna-submitted',
  'plans', 'skill-artifacts', 'fixture-audits', 'semantic-cases', 'guides', 'cards', 'semantic-task-exclusions']
const read = async name => (await readFile(join(root, name + '.ndjson'), 'utf8').catch(error => {
  if (error.code === 'ENOENT' && name.startsWith('semantic-')) return ''
  throw error
})).split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line))
const [rubrics, artifacts, reviews, controls, wire, submissions, plans, archived, audited, cases, guides, cards, exclusions] =
  await Promise.all(names.map(read))
const actual = wire.filter(row => row.kind === 'finished' && row.sent && row.phase.startsWith('semantic-'))
const requests = new Map(actual.map(row => [row.request, row]))
assert.equal(requests.size, actual.length)
const input = new Map(submissions.map(row => [row.turn, row]))
const tasks = new Map(plans.map(row => [row.i, row.request]))
const original = new Map(archived.map(row => [row.i, row]))
const priorReview = new Map(audited.map(row => [row.i, row.valid]))
const sourceGuides = new Map(guides.map(row => [row.i, row]))
const sourceCards = new Map(cards.map(row => [row.i, row]))

function receipt(number, phase, ids) {
  const row = requests.get(number)
  assert.ok(row?.phase === phase && row.actualModel === 'gpt-6-luna' && row.terminal === 'response.completed' &&
    Number.isFinite(row.costUSD) && ids.every(i => input.get(row.turn)?.ids.includes(i)), `Unverified ${phase} receipt`)
  return row
}

const authored = new Map()
for (const row of cases) {
  const guide = sourceGuides.get(row.i)
  assert.ok(!authored.has(row.i) && !original.has(row.i) && guide?.guide_sha256 === row.guide_sha256 &&
    acceptFreshCase(row, sampleSource(guide, sourceCards.get(row.i), row.basis_source)), 'Work sample does not match its frozen Skill')
  receipt(row.request, 'semantic-case', [row.i])
  authored.set(row.i, row)
  if (row.task) tasks.set(row.i, row.task)
}

const fixed = new Map()
for (const row of rubrics) {
  const task = tasks.get(row.i)
  assert.ok(!fixed.has(row.i) && task && acceptRubric(row, task) && row.task_sha256 === artifactHash(task) &&
    (authored.get(row.i)?.task === task || priorReview.get(row.i)), 'Semantic rubric does not match an audited fixed task')
  receipt(row.request, 'semantic-rubric', [row.i])
  fixed.set(row.i, row)
}

const excluded = new Map()
for (const row of exclusions) {
  const task = authored.get(row.i)?.task
  assert.ok(task && row.task_sha256 === artifactHash(task) && !excluded.has(row.i) &&
    typeof row.evidence === 'string' && row.evidence.trim().length >= 16 && task.includes(row.evidence) &&
    row.reason === 'expected_result_in_task', 'Exclusion must identify the exact authored task and its quoted answer')
  excluded.set(row.i, row)
}

const produced = new Map()
for (const row of artifacts) {
  const source = authored.get(row.i) ?? original.get(row.i)
  const scenario = authored.has(row.i) ? 'semantic-new-v1' : 'semantic-v1'
  assert.ok(!produced.has(row.i) && row.scenario === scenario && row.guide_sha256 === source?.guide_sha256 && fixed.get(row.i)?.criteria &&
    row.task_sha256 === fixed.get(row.i).task_sha256 && row.rubric_sha256 === artifactHash(fixed.get(row.i).criteria))
  receipt(row.request, 'semantic-execute', [row.i])
  produced.set(row.i, row)
}

const controlResults = new Map()
for (const row of controls) {
  assert.ok([1, 2].includes(row.round) && !controlResults.has(row.request))
  receipt(row.request, `semantic-review-${row.round}`, [-1, -2])
  const checked = checksForControls(row.round, new Map(Object.entries(row.replies).map(([i, value]) => [Number(i), value])))
  assert.deepEqual(row.checks, checked)
  assert.equal(row.passed, checked.every(control => control.passed))
  controlResults.set(row.request, row)
}

const graded = new Map()
for (const row of reviews) {
  const result = produced.get(row.i)
  const key = `${row.i}:${row.round}`
  assert.ok(!graded.has(key) && result && row.execution_request === result.request && row.rubric_sha256 === result.rubric_sha256 &&
    row.artifact_sha256 === artifactHash(result.artifact) && controlResults.get(row.request)?.passed &&
    controlResults.get(row.request)?.round === row.round)
  receipt(row.request, `semantic-review-${row.round}`, [row.i])
  const work = { criteria: fixed.get(row.i).criteria, fields: artifactFields(result.artifact) }
  assert.ok(Array.isArray(row.checks))
  assert.deepEqual(acceptReview(row, work), row.checks)
  graded.set(key, row)
}

const outcomes = artifacts.map(row => {
  const rounds = [1, 2].map(n => graded.get(`${row.i}:${n}`))
  const exclusion = excluded.get(row.i)
  const passed = exclusion ? null : agreeReviews(...rounds.map(review => review?.checks))
  let status = passed ? 'passed' : 'artifact_mismatch'
  if (passed === null) {
    status = !rounds.every(Boolean) ? 'review_pending' : rounds[0].checks.some((check, i) => check.state !== rounds[1].checks[i].state) ?
      'review_disagreement' : 'review_evidence_incomplete'
  }
  if (exclusion) status = 'fixture_excluded'
  const { artifact, ...identity } = row
  return { ...identity, artifact_sha256: artifactHash(artifact), review_requests: rounds.map(review => review?.request ?? null),
    passed, status, ...(exclusion && { fixture_exclusion: exclusion.reason }) }
})
const values = outcomes.filter(row => row.passed !== null)
const summary = { rubric_cases: rubrics.length, rubric_skips: rubrics.filter(row => row.skip).length,
  sampled_guides: cases.length, new_tasks: cases.filter(row => row.task).length, sample_skips: cases.filter(row => row.skip).length,
  new_artifacts: artifacts.filter(row => authored.has(row.i)).length, new_verdicts: values.filter(row => authored.has(row.i)).length,
  artifacts: artifacts.length, review_records: reviews.length, calibrated_requests: controls.filter(row => row.passed).length,
  uncalibrated_requests: controls.filter(row => !row.passed).length, verified: values.length, passed: values.filter(row => row.passed).length,
  disagreement: outcomes.filter(row => row.status === 'review_disagreement').length,
  incomplete_evidence: outcomes.filter(row => row.status === 'review_evidence_incomplete').length,
  pending: outcomes.filter(row => row.status === 'review_pending').length,
  excluded: outcomes.filter(row => row.status === 'fixture_excluded').length, sent: actual.length,
  confirmedUSD: actual.reduce((sum, row) => sum + (row.costUSD ?? 0), 0),
  reservedUSD: actual.reduce((sum, row) => sum + (row.costUSD == null ? row.reserveUSD : 0), 0) }
await Promise.all([
  writeFile(join(root, 'semantic-verified.ndjson'), outcomes.map(row => JSON.stringify(row) + '\n').join('')),
  writeFile(join(root, 'semantic-summary.json'), JSON.stringify(summary) + '\n'),
])
console.log(JSON.stringify(summary))
