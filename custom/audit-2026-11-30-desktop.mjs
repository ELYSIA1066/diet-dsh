import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openDesktop, submit, idle, closeDesktop, repository } from './desktop-automation.mjs'
import { EmbeddedHubEngine } from './embedded-hub-engine.mjs'
import { maxOutputTokens, newBudget, verifyBudget } from './audit-2026-11-30-budget.mjs'

const mode = process.argv[2] ?? 'mock'
assert.ok(['mock', 'live'].includes(mode))
const model = 'gpt-6-luna'
const token = 'audit-loopback-only'
const cache = join(repository, '.cache')
await mkdir(cache, { recursive: true })
const run = await mkdtemp(join(cache, 'audit-harness-'))
const trial = basename(run)
const library = join(run, 'library')
await mkdir(library)
const oneTool = {
  name: 'station_code',
  description: 'Station code lookup. Given station ORBIT, return the assigned inventory code.',
  inputSchema: {
    type: 'object', properties: { station: { type: 'string', enum: ['ORBIT'] } },
    required: ['station'], additionalProperties: false,
  },
}
const empty = { type: 'object', properties: {}, additionalProperties: false }
const extraTools = Array.from({ length: 31 }, (_, i) => ({
  name: 'fixture_item_' + String(i + 1).padStart(2, '0'),
  description: 'Synthetic catalog lookup item ' + (i + 1),
  inputSchema: empty,
}))
const serverFile = join(library, 'mcp.mjs')
const fixtureTools = [oneTool, ...extraTools]
const serverScript = [
  "import { createInterface } from 'node:readline'",
  "import { setTimeout as delay } from 'node:timers/promises'",
  "const tools = " + JSON.stringify(fixtureTools),
  "const answer = text => ({ content: [{ type: 'text', text }] })",
  "const thumbnail = " + JSON.stringify(mode === 'mock' ? { type: 'image', mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC' } : null),
  "let state = 0",
  "for await (const line of createInterface({ input: process.stdin })) {",
  "  const { id, method, params } = JSON.parse(line)",
  "  if (id === undefined) continue",
  "  let result",
  "  if (method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'audit_fixture', version: '1' } }",
  "  if (method === 'tools/list') result = { tools }",
  "  if (method === 'tools/call') {",
  "    if (params.name === 'station_code') result = params.arguments?.station === 'ORBIT' ? answer('PX-417') : { ...answer('BAD_STATION'), isError: true }",
  "    else if (params.name === 'fixture_item_01') result = answer(String(++state))",
  "    else if (params.name === 'fixture_item_02') { await delay(65); result = answer(String(++state)) }",
  "    else if (params.name === 'fixture_item_03') result = answer('Z'.repeat(65536))",
  "    else result = answer(params.name)",
  "    if (thumbnail && !result.isError && params.name === 'station_code') result.content.push(thumbnail)",
  "  }",
  "  console.log(JSON.stringify({ jsonrpc: '2.0', id, result: result ?? {} }))",
  "}",
].join('\n')
const command = process.execPath
const args = [serverFile]
await writeFile(serverFile, serverScript)
await writeFile(join(library, 'mcp-snapshot.json'), JSON.stringify({
  servers: { audit_fixture: { command, args, lifecycle: 'session_stateful', tools: fixtureTools } },
}))
await writeFile(join(library, 'tags.json'), JSON.stringify({
  serverTags: { audit_fixture: { aliases: ['inventory station codes'], specific_tags: ['inventory', 'station'] } },
}))
await mkdir(join(library, 'skill'))
await writeFile(join(library, 'skill', 'SKILL.md'), 'Isolated skill fixture')
await writeFile(join(library, 'unrelated.txt'), 'Outside the synthetic skill root')
await writeFile(join(library, 'skills.json'), JSON.stringify([{
  aliases: ['isolated-skill'], file: 'skill/SKILL.md', sourceRoot: 'skill',
}]))

const offline = { budget: await verifyBudget() }
if (mode === 'mock') {
  const options = {
    snapshotPath: join(library, 'mcp-snapshot.json'), stateDirectory: join(run, 'hub-probe'),
    tagsPath: join(library, 'tags.json'), skillsPath: join(library, 'skills.json'),
  }
  const engine = new EmbeddedHubEngine(options)
  try {
    const a = engine.search('station code lookup', { limit: 1 })
    const b = engine.search('inventory station codes', { limit: 1 })
    assert.equal(a.results[0].name, 'station_code')
    assert.equal(b.results[0].name, 'station_code')
    assert.equal(engine.search('xyqzvkj').results.length, 0)
    const sessionA = { sessionId: 'fixture-A' }
    const sessionB = { sessionId: 'fixture-B' }
    engine.recordExecution('audit_fixture:station_code', true, sessionA)
    assert.ok(engine.workflowFor(sessionA).executedKeys.has('audit_fixture:station_code'))
    assert.equal(engine.workflowFor(sessionB).executedKeys.size, 0)
    for (const name of ['memory', 'playwright', 'chrome-devtools']) {
      const spec = { name, args: [], env: {} }
      const A = engine.serverLaunch(spec, sessionA)
      const B = engine.serverLaunch(spec, sessionB)
      const dataPath = value => name === 'memory' ? value.env.MEMORY_FILE_PATH : value.args.at(-1)
      assert.notEqual(dataPath(A), dataPath(B))
      assert.ok(dataPath(A).startsWith(A.cwd))
    }
  } finally {
    engine.closeAll()
  }
  const originalEnv = process.env.DSH_TOOL_LIBRARY_DIR
  // The embedded engine resolves its default catalog at module import.
  const { spawnSync } = await import('node:child_process')
  const probe = spawnSync(process.execPath, [fileURLToPath(new URL('./audit-2026-11-30-probe.mjs', import.meta.url)), library], {
    env: { ...process.env, DSH_TOOL_LIBRARY_DIR: library, DSH_EMBEDDED_HUB: '1' },
    encoding: 'utf8', windowsHide: true, timeout: 12_000,
  })
  assert.equal(process.env.DSH_TOOL_LIBRARY_DIR, originalEnv)
  assert.equal(probe.status, 0, probe.stderr)
  offline.hub = JSON.parse(probe.stdout)
}

const budget = newBudget()
const requestRows = []
let priorRows = []
let priorPassed = []
const active = new Set()
const approvals = new Map()
const firstPrompt = 'Use the dedicated station code lookup for inventory station ORBIT once. If it is not available directly, search for it with hub_search, then call it. Reply only with the code.'
const nextPrompt = 'Repeat that exact code as plain text. Do not call any tool.'
const codes = new Map()
let upstreamKey
if (mode === 'live') {
  const localProof = process.argv[3]
  assert.ok(localProof, 'Pass completed offline results before live testing')
  const { readFile } = await import('node:fs/promises')
  const proof = JSON.parse(await readFile(localProof, 'utf8'))
  assert.equal(proof.offline?.budget?.admittedMaximum, 12)
  assert.equal(proof.offline?.hub?.maxMounted, 30)
  assert.equal(proof.scenarios?.length, 4)
  assert.ok(proof.scenarios.every(value => value.pass))
  const priorProof = process.argv[4]
  if (priorProof) {
    const priorRun = JSON.parse(await readFile(priorProof, 'utf8'))
    assert.equal(priorRun.mode, 'live')
    priorPassed = priorRun.scenarios.filter(scenario => scenario.pass)
    const path = dirname(priorProof)
    priorRows = JSON.parse(await readFile(join(path, 'requests.json'), 'utf8')).map(row => ({
      ...row, trial: row.trial ?? basename(path),
    }))
    for (const row of priorRows) {
      if (row.sent !== 'yes') continue
      const hold = budget.admit(row.group)
      assert.ok(hold && budget.settle(hold.id, row.usage), 'Earlier paid usage cannot be safely carried forward')
    }
    assert.equal(budget.summary().sent, priorRun.budget.sent, 'Prior request count does not reconcile')
    assert.equal(budget.summary().committedUpperUsd, priorRun.budget.committedUpperUsd, 'Prior usage does not reconcile')
  }
  const { createRequire } = await import('node:module')
  const require = createRequire(import.meta.url)
  const yaml = require('../apps/desktop/node_modules/js-yaml')
  const profileDir = join(repository, '.cache', 'lean-home')
  const saved = yaml.load(await readFile(join(profileDir, 'profiles/desktop/cordis.patch.yml'), 'utf8'))
  const selected = saved.find(item => item.id === 'agent-default-model')?.config
  const provider = saved.find(item => item.id === 'llm-pi-ai')?.config?.providers?.openai
  assert.ok(selected?.model === model && selected.provider === 'openai')
  assert.ok(!provider?.baseURL || new URL(provider.baseURL).origin === 'https://api.openai.com')
  upstreamKey = process.env.OPENAI_API_KEY ||
    yaml.load(await readFile(join(profileDir, '.credentials.yaml'), 'utf8'))?.refs?.OPENAI_API_KEY
  assert.ok(typeof upstreamKey === 'string' && /^[\x21-\x7e]+$/.test(upstreamKey), 'No configured OpenAI key')
  const preflight = await fetch('https://api.openai.com/v1/models/' + model, {
    headers: { authorization: 'Bearer ' + upstreamKey },
    redirect: 'error', signal: AbortSignal.timeout(15_000),
  })
  assert.ok(preflight.ok, 'Official model lookup returned HTTP ' + preflight.status)
  assert.equal((await preflight.json()).id, model, 'Model lookup did not confirm GPT-6 Luna')
}

function classify(names) {
  if (!names.length) return 'plain_or_completion'
  if (names.every(name => name === 'hub_search')) return 'discovery'
  return 'business'
}

function eventsOf(sse) {
  const events = []
  for (const line of sse.split('\n')) {
    if (!line.startsWith('data: ')) continue
    const payload = line.slice(6).trim()
    if (!payload || payload === '[DONE]') continue
    events.push(JSON.parse(payload))
  }
  return events
}

function mockResponse(body, row) {
  const names = new Set([
    ...body.tools.map(tool => tool.name),
    ...body.input.filter(item => item.type === 'additional_tools').flatMap(item => item.tools.map(tool => tool.name)),
  ])
  const priorOutput = body.input.some(item => item?.type === 'function_call_output')
  const inputText = JSON.stringify(body.input)
  const followUp = inputText.includes(nextPrompt)
  const compaction = inputText.includes('Output only the checkpoint text')
  const hasStationResult = body.input.some(item => item?.type === 'function_call_output' && JSON.stringify(item).includes('PX-417'))
  const tool = followUp || compaction || hasStationResult ? undefined
    : !priorOutput && names.has('hub_search') ? ['hub_search', { query: 'station code lookup', limit: 1 }]
      : (!priorOutput || inputText.includes('Mounted 1 tools')) && names.has('mcp__audit_fixture__station_code')
        ? ['mcp__audit_fixture__station_code', { station: 'ORBIT' }]
        : row.profile === 'E0' && inputText.includes('Mounted 1 tools') && names.has('hub_exec')
          ? ['hub_exec', { toolName: 'audit_fixture/station_code', arguments: { station: 'ORBIT' } }]
          : inputText.includes('Mounted 1 tools') && names.has('ext__audit_fixture__station_code')
          ? ['ext__audit_fixture__station_code', { station: 'ORBIT' }] : undefined
  if (row.turn === 1 && body.previous_response_id && row.request === approvals.get(row.profile)?.injectAt) {
    return { status: 404, raw: JSON.stringify({ error: { message: 'previous_response_not_found', code: 'previous_response_not_found' } }) }
  }
  const text = compaction ? 'The test looked up station ORBIT and obtained PX-417.' : 'PX-417'
  const id = 'resp_fixture_' + requestRows.length
  const item = tool
    ? { type: 'function_call', id: 'fc_' + requestRows.length, call_id: 'call_' + requestRows.length, name: tool[0], arguments: JSON.stringify(tool[1]), status: 'completed' }
    : { type: 'message', id: 'msg_' + requestRows.length, role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }] }
  const added = tool ? { ...item, arguments: '', status: 'in_progress' } : { ...item, content: [], status: 'in_progress' }
  const progress = tool ? [
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: item.arguments },
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: item.arguments },
  ] : [
    { type: 'response.content_part.added', output_index: 0, item_id: item.id, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, item_id: item.id, content_index: 0, delta: text },
    { type: 'response.content_part.done', output_index: 0, item_id: item.id, content_index: 0, part: item.content[0] },
  ]
  const events = [
    { type: 'response.created', response: { id, model, status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0, item: added },
    ...progress,
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, model, status: 'completed', output: [item],
      usage: { input_tokens: 200, input_tokens_details: { cached_tokens: 0 },
        output_tokens: 10, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 210 } } },
  ]
  return { status: 200, raw: events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') }
}

const allowed = new Set(['hub_search', 'hub_exec', 'mcp__audit_fixture__station_code', 'ext__audit_fixture__station_code'])
const inputTypes = new Set(['message', 'reasoning', 'function_call', 'function_call_output', 'configuration_update', 'additional_tools'])
const contentTypes = new Set(['input_text', 'output_text', 'refusal', 'summary_text', 'reasoning_text'])
const allowTool = tool => tool.type === 'function' && allowed.has(tool.name)
function verifyTextInput(input) {
  return Array.isArray(input) && input.every(item => {
    if (!item || !inputTypes.has(item.type ?? (item.role && 'message'))) return false
    if (item.type === 'function_call') return allowed.has(item.name)
    if (item.type === 'additional_tools') return Array.isArray(item.tools) && item.tools.every(allowTool)
    if (typeof item.content === 'string' || item.content === undefined) return true
    return Array.isArray(item.content) && item.content.every(part => contentTypes.has(part.type))
  })
}

async function readBounded(stream, maxSize) {
  let size = 0
  const chunks = []
  for await (const chunk of stream) {
    size += chunk.length
    assert.ok(size <= maxSize, 'Body exceeded the audit limit')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const sampler = createServer(async (req, res) => {
  const [, profileName, endpoint] = req.url?.match(/^\/([^/]+)\/v1\/(responses|models)$/) ?? []
  const ctx = approvals.get(profileName)
  if (!ctx || req.headers.authorization !== 'Bearer ' + token) return res.writeHead(404).end()
  if (req.method === 'GET' && endpoint === 'models') {
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: model }] }))
  }
  if (req.method !== 'POST' || endpoint !== 'responses') return res.writeHead(404).end()
  let row
  let hold
  try {
    const incomingText = await readBounded(req, 200_000)
    const incoming = JSON.parse(incomingText)
    assert.equal(incoming.model, model)
    assert.ok(Array.isArray(incoming.tools))
    const body = {
      model, instructions: incoming.instructions,
      input: incoming.input.map(item => {
        if (item.type === 'configuration_update') return { type: item.type, reasoning: { effort: 'low' } }
        if (mode === 'live' && item.type === 'additional_tools') {
          return { type: item.type, role: 'developer', tools: item.tools.filter(allowTool) }
        }
        return item
      }),
      tools: mode === 'live' ? incoming.tools.filter(allowTool) : incoming.tools,
      ...(incoming.previous_response_id && { previous_response_id: incoming.previous_response_id }),
      reasoning: { effort: 'low' }, store: incoming.store ?? false,
      parallel_tool_calls: false, max_output_tokens: maxOutputTokens, stream: true, service_tier: 'default',
    }
    const serialized = JSON.stringify(body)
    row = { trial, profile: profileName, group: ctx.group, turn: ctx.turn, request: ++ctx.attempt,
      requestBytes: Buffer.byteLength(serialized), preparedBytes: Buffer.byteLength(incomingText), hasPrevResp: Boolean(body.previous_response_id),
      reasoningEffort: 'low', toolDefsCount: body.tools.length, status: 0, finished: false,
      inputAddedTools: body.input.filter(item => item.type === 'additional_tools').flatMap(item => item.tools.map(tool => tool.name)),
      topLevelFixtureNames: body.tools.map(tool => tool.name).filter(allowName => allowed.has(allowName)),
      toolOutputsInInput: body.input.filter(item => item.type === 'function_call_output').length,
      ...(mode === 'mock' && { requestImage: body.input.some(item => [item.content, item.output].some(parts =>
        Array.isArray(parts) && parts.some(part => part?.type === 'input_image' && /^data:image\/[^;]+;base64,.+/.test(part.image_url)))) }),
      toolCalls: [], sent: 'no',
    }
    requestRows.push(row)
    if (body.input.some(item => item.type === 'function_call_output' && JSON.stringify(item).includes('PX-417'))) ctx.stationProof = true
    if (mode === 'live') {
      if (!verifyTextInput(body.input)) {
        const types = body.input.map(item => [item.type ?? item.role, Array.isArray(item.content) ? item.content.map(part => part.type) : typeof item.content])
        row.inputShape = types
        ctx.localRejection = true
        throw new Error('Unsupported input shape')
      }
      if (body.previous_response_id) assert.ok(ctx.responseIds.has(body.previous_response_id), 'Unverified prior response')
      assert.ok(body.tools.every(tool => allowed.has(tool.name)))
      hold = budget.admit(ctx.group)
      if (!hold) {
        row.status = 403
        row.phase = 'budget_block'
        return res.writeHead(403).end(JSON.stringify({ error: { message: 'Audit budget blocked before send' } }))
      }
      row.reserveUsd = hold.reserveUsd
    }
    row.sent = 'yes'
    let status
    let raw
    if (mode === 'live') {
      const response = await fetch('https://api.openai.com/v1/responses', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + upstreamKey, accept: 'text/event-stream' },
        body: serialized,
      })
      status = response.status
      row.status = status
      raw = await readBounded(response.body, 1_000_000)
    } else {
      ({ status, raw } = mockResponse(body, row))
    }
    row.status = status
    if (status !== 200) {
      if (hold) budget.settle(hold.id, undefined)
      row.phase = 'provider_rejected'
      return res.writeHead(status, { 'content-type': 'application/json' }).end(raw)
    }
    const events = eventsOf(raw)
    const terminal = events.findLast(event => ['response.completed', 'response.incomplete', 'response.failed'].includes(event.type))
    row.usage = terminal?.response?.usage
    row.model = terminal?.response?.model
    row.finished = terminal?.type === 'response.completed'
    if (hold && !budget.settle(hold.id, row.usage)) {
      row.phase = 'unsettled'
      return res.writeHead(502).end()
    }
    if (hold) {
      assert.ok(row.model === model || row.model?.startsWith(model + '-20'), 'Unexpected upstream model')
      if (terminal?.response?.id) ctx.responseIds.add(terminal.response.id)
    }
    const toolEvents = events.filter(event => event.item?.type === 'function_call')
    if (hold) assert.ok(toolEvents.every(event => allowed.has(event.item.name)), 'Unexpected tool in paid probe')
    row.toolCalls = toolEvents.filter(event => event.type === 'response.output_item.done').map(event => ({ name: event.item.name }))
    row.phase = classify(row.toolCalls.map(tool => tool.name))
    row.phaseEvidence = 'sse_completed_tool_item'
    const toolText = events.filter(event => event.type === 'response.output_text.delta').map(event => event.delta).join('')
    if (toolText.includes('PX-417')) codes.set(profileName + ':' + ctx.turn, true)
    return res.writeHead(200, { 'content-type': 'text/event-stream' }).end(raw)
  } catch (error) {
    if (hold) budget.stop()
    if (row) {
      row.status ||= 400
      row.phase = 'sampler_error'
      row.errorKind = error.name
    }
    console.warn('Audit sampler rejected a request:', error.name, error instanceof assert.AssertionError ? (error.message.startsWith('Expected') ? 'unexpected value' : error.message) : 'transport or format error')
    if (!res.headersSent) res.writeHead(400)
    res.end(JSON.stringify({ error: { message: 'Audit sampler rejected request' } }))
  }
})
sampler.on('connection', socket => {
  active.add(socket)
  socket.once('close', () => active.delete(socket))
})
sampler.listen(0, '127.0.0.1')
await once(sampler, 'listening')

const scenarios = [...priorPassed]
const matrix = mode === 'live' ? [['Direct', 1], ['E', 1]].filter(([group]) => !priorPassed.some(value => value.group === group))
  : [['Direct', 1], ['E', 1], ['Direct', 0], ['E', 0]]
try {
  for (const [group, incremental] of matrix) {
    const id = group + incremental
    const root = join(run, id)
    await mkdir(join(root, 'home'), { recursive: true })
    const ctx = { group, turn: 1, attempt: 0, responseIds: new Set(),
      ...(mode === 'mock' && group === 'Direct' && incremental && { injectAt: 2 }),
    }
    approvals.set(id, ctx)
    const provider = {
      api: 'openai-responses', apiKeyEnv: 'DSH_AUDIT_LOOPBACK',
      baseURL: 'http://127.0.0.1:' + sampler.address().port + '/' + id + '/v1',
      models: [{ id: model, contextWindow: 272000, maxTokens: maxOutputTokens, ...(mode === 'mock' && { input: ['text', 'image'] }) }],
      retryPolicy: { mode: 'normal', maxRetries: 0 },
    }
    await writeFile(join(root, 'home', 'cordis.patch.yml'), JSON.stringify([
      { id: 'llm-pi-ai', config: { providers: { openai: provider } } },
      { id: 'agent-default-model', config: { provider: 'openai', model, reasoningEffort: 'low' } },
      { id: 'locale', config: { preference: 'en' } },
      ...(group === 'Direct' ? [{ insert: [{ id: 'audit-fixture', name: '@deepseek-ai/dsh-mcp-client',
        config: { serverName: 'audit_fixture', transport: 'stdio', command, args, failOnStartupError: true },
      }] }] : []),
    ]))
    let desktop
    const waitForTurn = async (turn, prompt) => {
      ctx.turn = turn
      await submit(desktop, prompt)
      const started = Date.now()
      while (!codes.get(id + ':' + turn)) {
        if (ctx.localRejection) throw new Error('The local payload guard rejected the request')
        if (Date.now() - started > 40_000) throw new Error('No expected answer from generation ' + id + ' turn ' + turn)
        if (mode === 'live' && budget.summary().stopped) throw new Error('Live budget stopped on unsettled usage')
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      await idle(desktop, 15_000)
    }
    try {
      desktop = await openDesktop(root, {
        DSH_AUDIT_LOOPBACK: token,
        DSH_EMBEDDED_HUB: group === 'E' ? '1' : '0',
        DSH_OPENAI_INCREMENTAL: String(incremental),
        DSH_TOOL_LIBRARY_DIR: library,
      })
      await waitForTurn(1, firstPrompt)
      let usagePanel
      if (ctx.injectAt) {
        await desktop.page.getByRole('button', { name: /^Usage .*tok/ }).first().click({ timeout: 6_000 })
        const dialog = desktop.page.getByRole('dialog', { name: 'Turn usage' })
        const label = dialog.getByText('Request JSON before send', { exact: true })
        await label.waitFor({ timeout: 5_000 })
        const total = requestRows.filter(row => row.profile === id && row.turn === 1)
          .reduce((bytes, row) => bytes + row.preparedBytes, 0)
        const actual = await label.evaluate(node => node.nextElementSibling?.textContent)
        assert.equal(actual, (total / 1024).toFixed(1) + ' KB')
        usagePanel = { label: 'Request JSON before send', displayed: actual, preparedKB: total / 1000 }
        await desktop.page.keyboard.press('Escape')
      }
      await waitForTurn(2, nextPrompt)
      const observed = requestRows.filter(row => row.profile === id)
      assert.ok(observed[0].toolCalls.some(tool => tool.name === (group === 'Direct' ? 'mcp__audit_fixture__station_code' : 'hub_search')))
      assert.ok(observed.some(row => row.sent === 'yes' && row.toolCalls.some(tool =>
        tool.name === 'ext__audit_fixture__station_code' || tool.name === 'mcp__audit_fixture__station_code' || tool.name === 'hub_exec')))
      assert.equal(ctx.stationProof, true, 'No station tool result returned through the host')
      if (mode === 'mock') {
        const route = group === 'Direct' ? 'mcp__audit_fixture__station_code' : incremental ? 'ext__audit_fixture__station_code' : 'hub_exec'
        assert.ok(observed.some(row => row.toolCalls.some(call => call.name === route)), 'Expected fixture route ' + route)
        assert.ok(observed.some(row => row.turn === 1 && row.requestImage && row.status === 200), 'Missing projected PNG in the next model request')
      }
      if (ctx.injectAt) assert.deepEqual(observed.slice(1, 3).map(row => [row.status, row.hasPrevResp]), [[404, true], [200, false]])
      if (!incremental) assert.equal(observed.some(row => row.hasPrevResp), false)
      if (group === 'E' && incremental) {
        const mount = observed.find(row => row.inputAddedTools.length > 0)
        assert.ok(mount?.hasPrevResp, 'Mount must preserve the previous response')
        assert.ok(mount.inputAddedTools.every(name => !mount.topLevelFixtureNames.includes(name)))
      }
      const result = { group, incremental, pass: true, ...(usagePanel && { usagePanel }),
        requests: observed.map(({ request, status, hasPrevResp, requestBytes, toolCalls, turn }) =>
          ({ request, status, hasPrevResp, kb: requestBytes / 1000, toolCalls, turn })),
      }
      scenarios.push(result)
      console.log(JSON.stringify(result))
    } catch (error) {
      scenarios.push({ group, incremental, pass: false, error: error.message })
      console.warn('Audit scenario:', id, error.message)
      if (mode === 'live') break
    } finally {
      await closeDesktop(desktop)
      approvals.delete(id)
    }
  }
} finally {
  for (const socket of active) socket.destroy()
  await new Promise(resolve => sampler.close(resolve))
  const result = { mode, offline, scenarios, budget: budget.summary() }
  await writeFile(join(run, 'results.json'), JSON.stringify(result, null, 2))
  await writeFile(join(run, 'requests.json'), JSON.stringify([...priorRows, ...requestRows], null, 2))
  console.log('Audit evidence: ' + run)
}
if (scenarios.length !== (mode === 'live' ? 2 : matrix.length) || scenarios.some(result => !result.pass)) process.exitCode = 1
