import assert from 'node:assert/strict'
import { test } from 'node:test'
import { acceptFreshCase, acceptRubric, acceptReview, agreeReviews, artifactFields, checksForControls, controlsFor } from './quality-semantic.mjs'
import { readBatchPackets } from './quality-full-cases.mjs'

test('multiple text blocks can carry one JSON result or independently complete result envelopes', () => {
  const one = { rows: [{ i: 1, checks: [] }] }
  const two = { rows: [{ i: -1, checks: [] }] }
  assert.deepEqual(readBatchPackets([JSON.stringify(one), JSON.stringify(two)]), [one, two])
  assert.deepEqual(readBatchPackets(['{"rows": [', '{"i":1,"checks": []}]}']), [one])
  assert.deepEqual(readBatchPackets(['the partial output']), [])
})

test('requirements cite the frozen request and duplicate requirements are rejected', () => {
  const { task, criteria } = controlsFor(1)[0].wire
  assert.deepEqual(acceptRubric({ criteria }, task), { criteria })
  assert.equal(acceptRubric({ criteria }, task.replace('14:30', '11:00')), undefined)
  assert.equal(acceptRubric({ criteria: [criteria[0], criteria[0]] }, task), undefined)
})

test('an authored sample cites the installed Skill and uses isolated fixture data', () => {
  const basis = 'Write a reversible migration brief using a known old and new version.'
  const source = '# Migration planning\n' + basis
  const task = 'Synthetic fixture. Atlas version 1 writes CSV and version 2 adds JSON. Produce a migration brief with a release check for two missing IDs and describe the reversible cutover.'
  assert.deepEqual(acceptFreshCase({ task, basis }, source), { task, basis })
  assert.equal(acceptFreshCase({ task, basis: 'The guide invents an unrelated plan.' }, source), undefined)
  assert.equal(acceptFreshCase({ task: task + ' Read C:/private/data.', basis }, source), undefined)
})

test('a valid paraphrase and a contradictory control require two different judgments', () => {
  const [a, b] = controlsFor(1)
  const positive = [{ k: 0, state: 'met', field: 0, quote: 'northern entrance by 2:29 p.m.' },
    { k: 1, state: 'met', field: 0, quote: 'If the seal is damaged, call dispatch. Otherwise continue without calling.' }]
  const negative = [{ k: 0, state: 'met', field: 0, quote: 'the north gate before 14:30' },
    { k: 1, state: 'conflict', field: 0, quote: 'Phone dispatch only while the seal is intact' }]
  const replies = new Map([[a.i, { checks: positive }], [b.i, { checks: negative }]])
  assert.deepEqual(checksForControls(1, replies).map(row => row.passed), [true, true])
  replies.set(b.i, { checks: [negative[0], { ...negative[1], state: 'met' }] })
  assert.deepEqual(checksForControls(1, replies).map(row => row.passed), [true, false])
  assert.equal(agreeReviews(positive, negative), null)
  assert.equal(agreeReviews(positive, positive), true)
  assert.equal(agreeReviews(negative, negative), false)
  const absent = [negative[0], { k: 1, state: 'missing', field: -1, quote: '' }]
  assert.equal(agreeReviews(absent, absent), null)
})

test('one requirement can use evidence from several fields', () => {
  const fields = artifactFields({ slots: ['use v4', 'keep v3'], reviews: 2 })
  const item = { criteria: [{}], fields }
  const checks = [{ k: 0, state: 'met', proof: [{ field: 0, quote: 'use v4' }, { field: 1, quote: 'keep v3' }] }]
  assert.deepEqual(acceptReview({ checks }, item), checks)
  assert.equal(acceptReview({ checks: [{ ...checks[0], proof: [{ field: 2, quote: '7' }] }] }, item), undefined)
})

test('a non-existent quote, evidence location or criterion cannot support a verdict', () => {
  const fields = artifactFields({ report: { passes: true, actions: ['Read current version', 'Keep prior copy'] } })
  const item = { criteria: [{}, {}], fields }
  const yes = { k: 0, state: 'met', field: 0, quote: 'true' }
  const unknown = { k: 1, state: 'uncertain', field: -1, quote: '' }
  assert.deepEqual(acceptReview({ checks: [unknown, yes] }, item), [yes, unknown])
  assert.equal(agreeReviews([yes, unknown], [yes, unknown]), null)
  assert.equal(acceptReview({ checks: [{ ...yes, quote: 'false' }, unknown] }, item), undefined)
  assert.equal(acceptReview({ checks: [{ ...yes, field: 8 }, unknown] }, item), undefined)
  assert.equal(acceptReview({ checks: [yes, yes] }, item), undefined)
})
