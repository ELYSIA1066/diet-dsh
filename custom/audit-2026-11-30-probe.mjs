import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { apply } from './embedded-hub-plugin.mjs'

const registered = new Map()
const add = (tool, options) => {
  const entries = registered.get(tool.name) ?? []
  entries.push({ tool, options })
  registered.set(tool.name, entries)
  return () => entries.splice(entries.findIndex(entry => entry.tool === tool), 1)
}
const agentA = { ctx: { tools: { register: add } } }
const agentB = { ctx: { tools: { register: add } } }
let close
const ctx = { tools: { register: add }, effect: fn => { close = fn() } }
const find = (name, agent) => registered.get(name)?.find(entry => !entry.options || entry.options.when({ agent }))?.tool
const call = async (name, arguments_, agent = agentA, signal) => {
  const tool = find(name, agent)
  assert.ok(tool, 'No fixture tool registered as ' + name)
  const result = await tool.execute(arguments_, { agent, signal })
  return result.content[0].text
}
const search = async (query, agent) => call('hub_search', { query, limit: 1 }, agent)
const exec = async (name, input = {}, agent, signal) => call('hub_exec', {
  toolName: 'audit_fixture/' + name, arguments: input,
}, agent, signal)
try {
  await apply(ctx)
  assert.match(await search('station_code'), /ext__audit_fixture__station_code/)
  assert.equal(find('ext__audit_fixture__station_code', agentB), undefined)
  const accepted = await call('ext__audit_fixture__station_code', { station: 'ORBIT' })
  assert.equal(accepted, 'PX-417')
  await assert.rejects(() => exec('station_code', { station: 'WRONG' }), /Invalid arguments/)
  await assert.rejects(() => call('ext__audit_fixture__station_code', { station: 'WRONG' }), /Invalid arguments/)
  const stateA = await exec('fixture_item_01', {}, agentA)
  const stateB = await exec('fixture_item_01', {}, agentB)
  assert.deepEqual([stateA, stateB], ['1', '1'])
  const controller = new AbortController()
  const delayed = exec('fixture_item_02', {}, agentA, controller.signal)
  const cancelled = assert.rejects(delayed, /cancelled; result unknown/)
  await delay(16)
  controller.abort()
  await cancelled
  const stateAfterAbort = await exec('fixture_item_01', {}, agentB)
  assert.equal(stateAfterAbort, '2')
  assert.equal(await exec('fixture_item_01', {}, agentA), '1')
  assert.match(await call('hub_exec', { toolName: 'skills/isolated-skill' }), /Isolated skill fixture/)
  await assert.rejects(() => call('hub_exec', {
    toolName: 'skills/isolated-skill', arguments: { file: '../unrelated.txt' },
  }), /outside the skill directory/)
  const large = await exec('fixture_item_03')
  assert.equal(large.length, 65536)
  for (let index = 1; index <= 31; index++) {
    await search('fixture_item_' + String(index).padStart(2, '0'))
  }
  const maxMounted = [...registered.keys()].filter(name => name.startsWith('ext__') && find(name, agentA)).length
  assert.equal(maxMounted, 30)
  const saturated = await search('fixture_item_31')
  assert.match(saturated, /Mounted 0 tools/)
  assert.match(saturated, /audit_fixture\/fixture_item_31.*via hub_exec/)
  const repeated = await search('fixture_item_31')
  assert.equal(repeated, saturated)
  assert.equal(await exec('fixture_item_31'), 'fixture_item_31')
  console.log(JSON.stringify({
    maxMounted, saturatedSearchWithTarget: true, exactFallbackWorks: true,
    crossSessionState: [stateA, stateB], abortedCallRejected: true,
    secondSessionStateAfterAbort: stateAfterAbort, largeEngineResultKB: Buffer.byteLength(large) / 1000,
    invalidArgumentError: 'Invalid arguments', mountedAliasLocalToSession: true,
  }))
} finally {
  close?.()
}
