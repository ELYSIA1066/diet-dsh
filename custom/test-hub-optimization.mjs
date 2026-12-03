import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { EmbeddedHubEngine } from './embedded-hub-engine.mjs'
import { evaluateRetrieval } from './hub-optimization-lab.mjs'

test('independent retrieval gates preserve service scope and capability availability', async () => {
  const engine = new EmbeddedHubEngine()
  const queries = JSON.parse(await readFile(new URL('./hub-retrieval-cases.json', import.meta.url), 'utf8'))
  const result = evaluateRetrieval(engine, queries)
  assert.ok(result.pass, JSON.stringify(result.stats))
  assert.deepEqual(engine.search('mcp:unknown-server video trim', { improved: true }).results, [])
  assert.deepEqual(engine.search('mcp:playwright openspacegimbal2000', { improved: true }).results, [])
  assert.ok(!engine.search('pwsh', { improved: true, activeNative: new Set(['read']) }).nativeTools.includes('pwsh'))
  const knowledge = 'Playwright 页面交互最佳实践'
  assert.deepEqual(engine.search(knowledge, { improved: true }).results, engine.search(knowledge).results)
})

test('predictions remain callable at the 30-alias cap and agent scopes retain their mounts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-opt-hub-'))
  const prior = process.env.DSH_HUB_OPTIMIZATION
  process.env.DSH_HUB_OPTIMIZATION = 'retrieval,mount'
  const entries = new Set()
  const handlers = new Map()
  let close
  const get = agent => [...entries.values()].filter(entry => !entry.when || entry.when({ agent }))
  const ctx = {
    tools: {
      register(tool, options) {
        const entry = { tool, when: options?.when }
        entries.add(entry)
        return () => entries.delete(entry)
      },
      definitions(agent) { return get(agent).map(e => e.tool) },
    },
    get(key) { return key === 'workingDirectory' ? { get: () => root } : undefined },
    effect(apply) { close = apply() },
    on(name, handler) { handlers.set(name, handler) },
  }
  const a = { ctx, session: { id: 'A' } }
  const b = { ctx, session: { id: 'B' } }
  const run = async (name, agent, args) => {
    const tool = ctx.tools.definitions(agent).find(tool => tool.name === name)
    assert.ok(tool, name)
    return tool.execute(args, { agent, signal: new AbortController().signal })
  }
  const search = async (agent, query) => (await run('hub_search', agent, { query, limit: 1 })).content[0].text
  const aliases = agent => ctx.tools.definitions(agent).map(tool => tool.name).filter(name => name.startsWith('ext__'))
  try {
    const { apply } = await import('./embedded-hub-plugin.mjs')
    await apply(ctx)
    await writeFile(join(root, 'result.txt'), 'scope proof')

    const nav = await search(a, 'mcp:playwright browser_navigate')
    assert.match(nav, /Suggested next via hub_exec: playwright\/browser_snapshot/)
    assert.deepEqual(aliases(a), ['ext__playwright__browser_navigate'])
    assert.deepEqual(aliases(b), [])

    const click = await search(b, 'mcp:playwright browser_click')
    assert.match(click, /Order: ext__playwright__browser_navigate -> ext__playwright__browser_snapshot -> ext__playwright__browser_click/)
    assert.equal(aliases(b).length, 3)
    const engine = new EmbeddedHubEngine()
    const fileTools = engine.items.filter(item => item.server === 'hub_file' && item.name !== 'file.sha256')
    for (const item of fileTools.slice(0, 29)) await search(a, 'hub_file/' + item.name)
    assert.equal(aliases(a).length, 30)
    const previous = aliases(a)
    assert.match(await search(a, 'hub_file/file.sha256'), /hub_file\/file\.sha256.*\[via hub_exec\]/)
    assert.deepEqual(aliases(a), previous)

    const exact = args => run('hub_exec', a, { toolName: 'hub_file/file.sha256', arguments: args })
    await assert.rejects(exact({ src: 42 }), /validation|invalid|must be string/i)
    const valid = await exact({ src: 'result.txt' })
    assert.match(valid.content[0].text, /[a-f0-9]{64}/)
    handlers.get('agent/disposed')({ agent: a })
    assert.equal(aliases(b).length, 3)
  } finally {
    close?.()
    if (prior === undefined) delete process.env.DSH_HUB_OPTIMIZATION
    else process.env.DSH_HUB_OPTIMIZATION = prior
    await rm(root, { recursive: true, force: true })
  }
})
