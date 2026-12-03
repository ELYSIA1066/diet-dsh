/** Replay frozen artifact checks and relate decisions to their paid receipts. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { acceptCase, canScoreAutomatically, verifyArtifact } from './quality-grounded.mjs'

const path = process.argv[2]
assert.ok(path, 'Supply the original full audit directory')
const root = resolve(path)
const hash = text => createHash('sha256').update(text).digest('hex')
const read = async name => (await readFile(join(root, name), 'utf8').catch(error => {
  if (error.code === 'ENOENT' && name.startsWith('grounded-')) return ''
  throw error
})).split(/\r?\n/u).filter(Boolean).map(row => JSON.parse(row))
const [designs, reviews, artifacts, controls, archive, journal, submissions] = await Promise.all([
  'grounded-designs.ndjson', 'grounded-reviews.ndjson', 'grounded-artifacts.ndjson', 'grounded-controls.ndjson', 'skill-artifacts.ndjson',
  'luna-wire.ndjson', 'luna-submitted.ndjson',
].map(read))
const finished = journal.filter(row => row.kind === 'finished' && row.sent && row.phase.startsWith('grounded-'))
const requests = new Map(finished.map(row => [row.request, row]))
assert.equal(finished.length, requests.size)
const targets = new Map(submissions.map(row => [row.turn, row.ids]))
function requireReceipt(row, phase) {
  const request = requests.get(row.request)
  assert.ok(request?.phase === phase && request.actualModel === 'gpt-6-luna' && request.terminal === 'response.completed' &&
    Number.isFinite(request.costUSD) && targets.get(request.turn)?.includes(row.i))
  return request
}
const byDesign = new Map()
for (const row of designs) {
  assert.ok(!byDesign.has(row.i) && acceptCase(row.test))
  requireReceipt(row, 'grounded-design')
  byDesign.set(row.i, row)
}
const byReview = new Map()
for (const row of reviews) {
  assert.ok(!byReview.has(row.i) && row.design_request === byDesign.get(row.i)?.request && typeof row.valid === 'boolean')
  requireReceipt(row, 'grounded-review')
  byReview.set(row.i, row)
}
const prior = new Map(archive.map(row => [`${row.i}:${row.prompt_sha256}`, row]))
const byControl = new Map()
for (const row of controls) {
  assert.ok(!byControl.has(row.i) && row.design_request === byDesign.get(row.i)?.request)
  requireReceipt(row, 'grounded-control')
  assert.equal(row.passed, verifyArtifact(row.artifact, byDesign.get(row.i).test.checks).every(Boolean))
  byControl.set(row.i, row)
}
const seen = new Set()
const produced = artifacts.map(row => {
  assert.ok(!seen.has(row.i) && row.design_request === byDesign.get(row.i)?.request)
  seen.add(row.i)
  const checked = byReview.get(row.i)
  assert.ok(checked?.valid && checked.request === row.review_request)
  const { test } = byDesign.get(row.i)
  assert.equal(row.task_sha256, hash(JSON.stringify(test.task)))
  const request = requireReceipt(row, 'grounded-execute')
  const checks = verifyArtifact(row.artifact, test.checks)
  assert.deepEqual(row.checks_passed, checks)
  assert.equal(row.passed, checks.every(Boolean))
  const old = prior.get(`${row.i}:${hash(test.task)}`)
  const oldPassed = old && old.guide_sha256 === row.guide_sha256
    ? verifyArtifact(old.artifact, test.checks).every(Boolean) : null
  const control = byControl.get(row.i)
  return { ...row, control_request: control?.request ?? null, control_passed: control?.passed ?? null,
    archived_comparison_passed: oldPassed, request_kb: request.requestKB, request_cost_usd: request.costUSD,
    deterministic_checks: canScoreAutomatically(test),
    oracle: 'reviewed_artifact_rules_and_controls' }
})
const isVerified = row => row.deterministic_checks && row.control_passed === true
const verified = produced.filter(isVerified)
const provisional = produced.filter(row => !isVerified(row))
const writeRows = (name, rows) => writeFile(join(root, name), rows.map(row => JSON.stringify(row) + '\n').join(''))
await Promise.all([writeRows('grounded-verified.ndjson', verified), writeRows('grounded-provisional.ndjson', provisional)])
const summary = {
  designs: designs.length, usable_designs: designs.filter(row => row.test.task).length,
  reviewed: reviews.length, approved: reviews.filter(row => row.valid).length, produced: produced.length,
  controls: controls.length, controls_passed: controls.filter(row => row.passed).length, verified: verified.length, provisional: provisional.length,
  passed: verified.filter(row => row.passed).length, archived: verified.filter(row => row.archived_comparison_passed !== null).length,
  requests: finished.length, confirmedUSD: finished.reduce((sum, row) => sum + (row.costUSD ?? 0), 0),
  reservedUSD: finished.reduce((sum, row) => sum + (row.costUSD == null ? row.reserveUSD : 0), 0),
}
await writeFile(join(root, 'grounded-summary.json'), JSON.stringify(summary) + '\n')
console.log(JSON.stringify(summary))
