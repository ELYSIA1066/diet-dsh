/** Verify and retain a keyless protocol snapshot from the actual background desktop. */
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { repository } from './desktop-automation.mjs'

const directory = resolve(process.argv[2] ?? '.')
assert.equal(dirname(directory).toLowerCase(), join(repository, '.cache').toLowerCase())
assert.match(basename(directory), /^hub-optimization-[a-z0-9-]+$/)
const read = async (...parts) => JSON.parse(await readFile(join(directory, ...parts), 'utf8'))
const offline = await read('offline.json')
assert.ok(offline.pass && offline.optimization.combined)

const snapshots = []
for (const scenario of ['baseline', 'combined']) {
  const trial = offline.results.find(result => result.id.startsWith('mock-' + scenario + '-'))
  assert.ok(trial?.pass && trial.restart)
  const rows = await read(trial.id, 'requests.json')
  const phase = name => rows.filter(row => row.phase === name)
  const mounts = phase('mock_mount')
  assert.deepEqual(mounts.map(row => row.calls.map(call => call.method)), [
    ['hub_search'], ['playwright/browser_navigate'], ['playwright/browser_snapshot'], [],
  ])
  assert.ok(mounts.every(row => row.hasPrev && row.status === 200 && !row.toolError))
  const suggested = scenario === 'combined' && offline.optimization.enabled.includes('mount')
  assert.deepEqual(mounts.flatMap(row => row.additionalTools), [
    'ext__playwright__browser_navigate',
    ...(suggested ? [] : ['ext__playwright__browser_snapshot', 'ext__playwright__browser_click', 'ext__playwright__browser_type']),
  ])
  assert.deepEqual(phase('mock-invalid-previous').map(row => [row.status, row.hasPrev]), [[404, true], [200, false]])
  assert.equal(phase('mock-invalid-argument').length, 1)
  assert.ok(phase('manual_compaction').some(row => row.terminal === 'response.completed'))
  assert.ok(phase('mock_pressure').some(row => row.compaction && row.terminal === 'response.completed'))
  assert.deepEqual([...phase('mock_restart'), ...phase('mock_restart_followup')].map(row => row.hasPrev), [false, true])
  assert.ok(phase('mock_restart_followup').every(row => row.replayedOutputKB === 0 && row.replayedImageKB === 0))
  if (scenario === 'combined' && offline.optimization.enabled.includes('retention')) {
    for (const method of ['glob', 'grep', 'pwsh']) {
      assert.ok(trial.pressure['readback-' + method])
      assert.deepEqual(phase('mock_readback_' + method).flatMap(row => row.calls.map(call => call.name)), ['read'])
    }
  }
  snapshots.push({ scenario, trial: trial.id, restart: trial.restart, checks: trial.pressure,
    requests: rows.map(row => ({ phase: row.phase, linked: row.hasPrev, status: row.status,
      terminal: row.terminal, declarationDigest: row.toolDeclarations, additionalTools: row.additionalTools,
      calls: row.calls?.map(call => call.method), oldResultKB: row.replayedOutputKB, oldImageKB: row.replayedImageKB })),
  })
}
await writeFile(join(directory, 'keyless-snapshot.json'), JSON.stringify({ pass: true, snapshots }, null, 2) + '\n')
console.log(JSON.stringify({ verified: snapshots.map(entry => entry.trial), keyless: true }))
