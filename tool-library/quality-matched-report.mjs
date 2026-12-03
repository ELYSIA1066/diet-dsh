/** Check matched Skill artifacts against the same fixtures and settled request ledger. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { matchedSuites } from './quality-matched-cases.mjs'

const directory = process.argv[2]
assert.ok(directory, 'Supply the full audit directory')
const root = resolve(directory)
const hash = text => createHash('sha256').update(text).digest('hex')
const records = async name => (await readFile(join(root, name), 'utf8')).split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line))
const [artifacts, journal, submissions, cards] = await Promise.all([
  'matched-skill-artifacts.ndjson', 'luna-wire.ndjson', 'luna-submitted.ndjson', 'cards.ndjson',
].map(records))
const matched = journal.filter(row => row.kind === 'finished' && row.sent && row.phase.startsWith('matched-') &&
  !row.phase.startsWith('matched-artifacts'))
const requests = new Map(matched.map(row => [row.request, row]))
const targets = new Map(submissions.map(row => [row.turn, row]))
const names = new Map(cards.map(card => [card.i, card.name]))
assert.equal(requests.size, matched.length)
const seen = new Set()
const outcomes = artifacts.map(row => {
  const suite = matchedSuites[row.suite]
  const fixture = suite?.cases.find(test => test.id === row.scenario) ?? suite?.archivedCases?.find(test => test.id === row.scenario)
  const request = requests.get(row.request)
  const target = targets.get(request?.turn)
  assert.ok(fixture && row.prompt_sha256 === hash(fixture.request) && ['1', '2'].includes(String(row.round)))
  assert.ok(request?.actualModel === 'gpt-6-luna' && request.terminal === 'response.completed' && Number.isFinite(request.costUSD))
  assert.equal(request.phase, `matched-${row.suite}-${row.round}`)
  assert.deepEqual(target?.ids, [row.i])
  assert.deepEqual(target?.scenarios, [row.scenario])
  assert.ok(row.i === 0 ? row.name === 'without-skill' && row.guide_sha256 === null
    : names.get(row.i) === row.name && suite.names.includes(row.name) && /^[a-f0-9]{64}$/u.test(row.guide_sha256))
  const key = `${row.suite}:${row.i}:${row.scenario}:${row.round}`
  assert.ok(!seen.has(key), 'A matched arm recorded the same fixture twice')
  seen.add(key)
  const evaluation = fixture.evaluate?.(row.artifact)
  const passed = fixture.reason ? null : evaluation?.passed ?? fixture.verify(row.artifact)
  return { ...row, initial_passed: row.passed, passed, ...(fixture.reason && { fixture_exclusion: fixture.reason }),
    ...(evaluation && { evaluation }), request_kb: request.requestKB, cost_usd: request.costUSD }
})
const result = { artifacts: outcomes.length, regraded: outcomes.filter(row => row.initial_passed !== row.passed).length,
  requests: matched.length, confirmedUSD: matched.reduce((sum, row) => sum + (row.costUSD ?? 0), 0),
  unsettled: matched.filter(row => !Number.isFinite(row.costUSD)).length }
await writeFile(join(root, 'matched-skill-verified.ndjson'), outcomes.map(row => JSON.stringify(row)).join('\n') + '\n')
console.log(JSON.stringify(result))
