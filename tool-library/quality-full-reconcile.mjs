/** Confirm terminal prompt rejections while retaining their full outstanding reserves. */
import assert from 'node:assert/strict'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { providerKey } from './quality-trials.mjs'

const directory = process.argv[2]
assert.ok(directory)
const root = resolve(directory)
const ledger = (await readFile(join(root, 'luna-wire.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse)
const receipts = (await readFile(join(root, 'luna-unsettled.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse)
const confirmed = join(root, 'confirmed-rejections.json')
const prior = await readFile(confirmed, 'utf8').then(JSON.parse, error => {
  if (error.code === 'ENOENT') return []
  throw error
})
const done = new Map(ledger.filter(row => row.kind === 'finished' && row.sent).map(row => [row.request, row]))
const confirmedIds = new Set(prior.map(row => row.request))
const lookedUp = receipts.filter(row => !confirmedIds.has(row.request) &&
  done.get(row.request)?.terminal === 'response.failed' && typeof done.get(row.request)?.costUSD !== 'number')
if (lookedUp.length) {
  const key = await providerKey()
  async function get(path) {
    const response = await fetch('https://api.openai.com/v1/responses/' + path,
      { headers: { authorization: 'Bearer ' + key }, redirect: 'error', signal: AbortSignal.timeout(15_000) })
    assert.ok(response.ok, 'Existing response lookup failed with HTTP ' + response.status)
    return response.json()
  }
  for (const receipt of lookedUp) {
    assert.match(receipt.responseId, /^resp_[a-f0-9]+$/u)
    const response = await get(receipt.responseId)
    assert.ok(response.status === 'failed' && response.error?.code === 'invalid_prompt' && response.usage == null,
      'A receipt requires separate reconciliation')
    const input = await get(receipt.responseId + '/input_items?limit=20')
    const items = input.data.filter(item => item.role === 'user').flatMap(item => item.content)
    assert.equal(items.length, 1)
    const ids = JSON.parse(items[0].text).map(row => {
      assert.ok(row.i === undefined || row.card?.i === undefined || row.i === row.card.i, 'Conflicting review target IDs')
      return row.i ?? row.card?.i
    })
    assert.ok(ids.length && ids.every(Number.isSafeInteger) && new Set(ids).size === ids.length)
    prior.push({ request: receipt.request, terminal: 'failed', code: 'invalid_prompt', ids })
    console.log(JSON.stringify({ request: receipt.request, code: 'invalid_prompt', affected: ids.length }))
  }
  const temporary = confirmed + '.pending'
  await writeFile(temporary, JSON.stringify(prior) + '\n', { flag: 'wx' })
  await rename(temporary, confirmed)
}
