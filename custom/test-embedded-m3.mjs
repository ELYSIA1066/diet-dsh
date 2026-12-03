/** M3 Gate: Stateful MCP keepalive (same PID across turns) & degraded circuit-breaker isolation. */
import assert from 'node:assert/strict'
import { EmbeddedHubEngine } from './embedded-hub-engine.mjs'

const engine = new EmbeddedHubEngine()

try {
  // 1. Stateful Playwright keepalive across interleaved calls
  await engine.execute('playwright:browser_navigate', { url: 'about:blank' })
  const pid1 = engine.processes.get('playwright')?.proc?.pid
  assert.ok(Number.isInteger(pid1) && pid1 > 0, 'Playwright PID should be active')

  // Interleave another server call
  const dbml = await engine.execute('schemasketch:get_dbml_syntax_guide', {})
  assert.ok(dbml.content[0].text.includes('TABLES'), 'Schemasketch should succeed')

  // Call Playwright again -> must reuse exact same PID & session state
  const snap = await engine.execute('playwright:browser_snapshot', {})
  const pid2 = engine.processes.get('playwright')?.proc?.pid
  assert.equal(pid2, pid1, 'Stateful Playwright PID must stay identical across turns')
  assert.ok(!snap.isError, 'Playwright snapshot should succeed')
  console.log('M3 Stateful keepalive PASSED: playwright PID =', pid1, 'preserved across turns')

  // 2. Inject a broken MCP server -> must trip degraded circuit breaker without affecting others
  engine.servers.set('bad_mcp', {
    name: 'bad_mcp',
    command: 'nonexistent_binary_for_m3_test_12345',
    args: [],
    env: {},
    lifecycle: 'stateless',
    prewarm: false,
  })
  engine.items.push({
    key: 'bad_mcp:ping',
    origin: 'mcp',
    server: 'bad_mcp',
    name: 'ping',
    description: 'Broken test tool',
    inputSchema: { type: 'object', properties: {} },
    schemaHash: 'bad',
    shadowedByNative: false,
    mcpTags: ['mcp:bad_mcp'],
    specificTags: [],
    broadTags: [],
    aliases: [],
  })
  engine.itemByKey.set('bad_mcp:ping', engine.items.at(-1))

  await assert.rejects(() => engine.execute('bad_mcp:ping', {}), /ENOENT|spawn/i)
  assert.equal(engine.processes.get('bad_mcp')?.degraded, true, 'bad_mcp must be marked degraded')

  await assert.rejects(() => engine.execute('bad_mcp:ping', {}), /degraded/i, '2nd call must fail fast via circuit breaker')

  // Healthy servers remain unaffected
  const dbml2 = await engine.execute('schemasketch:get_dbml_syntax_guide', {})
  assert.ok(dbml2.content[0].text.includes('TABLES'), 'Healthy server unaffected by bad_mcp')
  console.log('M3 Degraded circuit-breaker PASSED: bad_mcp isolated, schemasketch unaffected')
} finally {
  engine.closeAll()
  assert.equal(engine.processes.size, 0, 'All processes cleaned up on closeAll()')
  console.log('M3 Cleanup PASSED: processes =', engine.processes.size)
}
