import assert from 'node:assert/strict'
import { test } from 'node:test'
import { acceptCase, canScoreAutomatically, verifyArtifact } from './quality-grounded.mjs'

const task = 'Summarize six receipts as total=6 and report the unresolved receipt as North Pier.'
const reference = { total: 6, detail: 'North Pier still needs a receipt.' }
const checks = [
  { path: ['total'], op: 'equal', value: 6 },
  { path: ['detail'], op: 'contains_any', value: ['North Pier', 'Northern Pier'] },
]
const input = { task, reference, checks, bad: { ...reference, total: 5 } }

test('the fixed artifact test accepts its reference and rejects a content mismatch', () => {
  assert.ok(acceptCase(input, task))
  assert.deepEqual(verifyArtifact({ total: 6, detail: 'Filed at NORTHERN  PIER.' }, checks), [true, true])
  assert.deepEqual(verifyArtifact({ total: '6', detail: 'Filed at South Pier.' }, checks), [false, false])
  assert.deepEqual(verifyArtifact({ total: 6, detail: 'Filed at North Pierwood.' }, checks), [true, false])
  assert.equal(acceptCase({ ...input, bad: reference }, task), undefined)
  assert.equal(acceptCase({ ...input, task: task + ' Metadata.' }, task), undefined)
})

test('a positive control matching prose fragments does not qualify the rule for scoring', () => {
  assert.equal(canScoreAutomatically(acceptCase(input, task)), false)
  assert.equal(canScoreAutomatically({ skip: 'No deterministic answer' }), false)
  assert.equal(canScoreAutomatically({ checks: [checks[0], { path: ['complete'], op: 'equal', value: false }] }), true)
})

test('inherited paths, duplicate checks, and secret-like values are rejected', () => {
  assert.equal(acceptCase({ ...input, checks: [checks[0], checks[0]] }), undefined)
  assert.equal(acceptCase({ ...input, checks: [checks[0], { ...checks[1], path: ['__proto__'] }] }), undefined)
  assert.equal(acceptCase({ ...input, task: task + ' password: fictionalSecret123456789' }), undefined)
  const inherited = Object.create({ total: 6 }); inherited.detail = reference.detail
  assert.deepEqual(verifyArtifact(inherited, checks), [false, true])
})
