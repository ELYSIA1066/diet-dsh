/** Test the actual Windows Electron renderer and Host with a loopback model and stdio MCP. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareDevelopmentProject } from '../apps/desktop/scripts/development-project.ts'
import { resolveDesktopBuildTarget } from '../apps/desktop/scripts/desktop-build-paths.mjs'
import { DESKTOP_HOST_PROTOCOL_VERSION } from '../apps/desktop/src/host-protocol.ts'
import { DEFAULT_WORKSPACE_DIRECTORY } from '../packages/api/workspace-controller/src/default-workspace.ts'
import { assertBackground } from './desktop-automation.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const require = createRequire(import.meta.url)
const { _electron } = require('../node_modules/.pnpm/node_modules/playwright')
const executablePath = require('../apps/desktop/node_modules/electron')
const desktop = join(repo, 'apps/desktop')
const cache = join(repo, '.cache')
await mkdir(cache, { recursive: true })
const dir = await mkdtemp(join(cache, 'lean-desktop-smoke-'))
const home = join(dir, 'home')
const userData = join(dir, 'electron-user-data')
const projectDir = join(dir, 'project')
const workspace = join(home, 'documents', 'deepseek-harness', DEFAULT_WORKSPACE_DIRECTORY)
await mkdir(workspace, { recursive: true })
await writeFile(join(workspace, 'proof.txt'), 'LEAN_FILE_PROOF')
const catalog = join(dir, 'tool-library')
const skillRoot = join(dir, 'pagination-skill')
const skillName = 'lean_pagination_skill'
const attachment = 'pages.txt'
const tail = 'LEAN_PAGE_TAIL'
await Promise.all([mkdir(catalog), mkdir(skillRoot)])
await Promise.all([
  writeFile(join(catalog, 'mcp-snapshot.json'), '{"servers":{}}'),
  writeFile(join(catalog, 'tags.json'), '{}'),
  writeFile(join(catalog, 'skills.json'), JSON.stringify([{
    file: join(skillRoot, 'SKILL.md'), sourceRoot: skillRoot, aliases: [skillName],
  }])),
  writeFile(join(skillRoot, 'SKILL.md'), '# Pagination fixture\nOpen the pages.txt attachment.'),
  writeFile(join(skillRoot, attachment), 'a'.repeat(11_999) + '🌙' + 'b'.repeat(11_999) + '\n' + tail),
])
const fixtureEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(DSH_|ELECTRON_RUN_AS_NODE$)|KEY|TOKEN|SECRET|PASSWORD/iu.test(name))),
  DSH_HOME: home,
  DSH_AGENTS_HOME: join(dir, 'agents'),
  DSH_DESKTOP_LEAN_PATCH: join(repo, 'custom/lean.patch.yml'),
  DSH_DESKTOP_USER_DATA_DIR: userData,
  DSH_DESKTOP_DSH_DIR: projectDir,
  DSH_DESKTOP_OPEN_DEVTOOLS: '0',
  DSH_DESKTOP_TEST_BACKGROUND: '1',
  DSH_TOOL_LIBRARY_DIR: catalog,
  DSH_HUB_OPTIMIZATION: process.env.DSH_HUB_OPTIMIZATION ?? '',
  DSH_TELEMETRY_DISABLED: '1',
  DSH_PERMISSION_MODE: 'workspace-write',
  DSH_LEAN_FIXTURE_KEY: 'loopback-fixture',
}
const version = async path => JSON.parse(await readFile(path, 'utf8')).version
prepareDevelopmentProject({
  projectDir,
  cliDir: join(repo, 'apps/cli'),
  hostDir: join(repo, 'apps/desktop-host'),
  dependencyDir: join(repo, 'node_modules/.pnpm/node_modules'),
  release: {
    schemaVersion: 1,
    version: await version(join(desktop, 'package.json')),
    pnpmVersion: await version(join(desktop, 'node_modules/pnpm/package.json')),
    nodeVersion: execFileSync(executablePath, ['-p', 'process.versions.node'], {
      env: { ...fixtureEnv, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', windowsHide: true,
    }).trim(),
    hostProtocolVersion: DESKTOP_HOST_PROTOCOL_VERSION,
  },
  target: resolveDesktopBuildTarget(),
})

const requests = []
const paginationOffsets = []
const addTool = 'mcp__lean_probe__add'
const oldReceipt = 'LEAN_HISTORICAL_RECEIPT=ORBIT-76'
const logRoot = join(home, 'sessions-jsonl')
const mock = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
    res.writeHead(404).end()
    return
  }
  try {
    const raw = Buffer.concat(await Array.fromAsync(req)).toString('utf8')
    const body = JSON.parse(raw)
    requests.push({ body, bytes: Buffer.byteLength(raw) })
    assert.equal(body.model, 'lean-mock')
    const memoryIndex = body.messages.findLastIndex(message =>
      message.role === 'user' && JSON.stringify(message.content).includes('OWN_LOG_TEST'))
    const paginationIndex = body.messages.findLastIndex(message =>
      message.role === 'user' && JSON.stringify(message.content).includes('SKILL_PAGINATION_TEST'))
    const probeIndex = Math.max(memoryIndex, paginationIndex)
    const userIndex = probeIndex >= 0 ? probeIndex : body.messages.findLastIndex(message => message.role === 'user')
    const user = JSON.stringify(body.messages[userIndex]?.content ?? '')
    const compacting = user.includes('Output only the checkpoint text')
    const results = body.messages.slice(userIndex + 1).filter(message => message.role === 'tool')
    const result = results.length > 0
    const tools = new Set(body.tools?.map(entry => entry.function.name) ?? [])
    const memory = memoryIndex >= 0 && userIndex === memoryIndex
    const pagination = paginationIndex >= 0 && userIndex === paginationIndex
    let memoryRead
    if (memory && !result) {
      assert.ok(!JSON.stringify(body.messages).includes(oldReceipt), 'The original value survived in the model context')
      const context = body.messages.filter(message => message.role === 'user').flatMap(({ content }) =>
        typeof content === 'string' ? [content] : content.map(part => part.text)).join('\n')
      const match = /Your session history file is ("[^"\n]+")\./.exec(context)
      assert.ok(match, 'Current session path was missing')
      const file = JSON.parse(match[1])
      const fromLogRoot = relative(logRoot, file)
      assert.ok(!isAbsolute(fromLogRoot) && fromLogRoot.split(sep).length === 3 &&
        !fromLogRoot.startsWith('..') && file.endsWith('.jsonl'),
        'Model was not given this fixture’s plaintext session path')
      memoryRead = { name: 'read', arguments: JSON.stringify({ file_path: file, offset: 1, limit: 60 }) }
    }
    let skillCall
    if (pagination) {
      const latest = JSON.stringify(results.at(-1)?.content ?? '')
      if (results.length === 0) {
        skillCall = { name: 'hub_search', arguments: JSON.stringify({ query: skillName, limit: 1 }) }
      } else if (results.length === 1) {
        const alias = /ext__skills__lean_pagination_skill/.exec(latest)?.[0]
        assert.ok(tools.has(alias), 'The Skill did not mount in the active session')
        skillCall = { name: alias, arguments: JSON.stringify({ file: attachment }) }
      } else if (results.length <= 3) {
        assert.match(latest, /Skill page truncated/)
        const offset = Number(/nextOffset \((\d+)\)/.exec(latest)?.[1])
        assert.equal(offset, results.length === 2 ? 11_999 : 23_999)
        if (results.length === 3) assert.match(latest, /🌙/)
        paginationOffsets.push(offset)
        skillCall = { name: 'hub_exec', arguments: JSON.stringify({
          toolName: 'skills/' + skillName, arguments: { file: attachment, offset },
        }) }
      } else {
        assert.equal(results.length, 4)
        assert.ok(latest.includes(tail), 'The final Skill page did not reach the model')
        assert.doesNotMatch(latest, /Skill page truncated|nextOffset/)
      }
    }
    const tool = memoryRead ?? skillCall ?? (tools.has('read') && !result && user.includes('FILE_TEST')
      ? { name: 'read', arguments: JSON.stringify({ file_path: join(workspace, 'proof.txt') }) }
      : tools.has(addTool) && !result && user.includes('MCP_TEST')
        ? { name: addTool, arguments: JSON.stringify({ a: 19, b: 23 }) }
        : undefined)
    const chunk = (delta, finish_reason) => 'data: ' + JSON.stringify({
      id: 'fixture-' + requests.length, object: 'chat.completion.chunk', created: 1, model: 'lean-mock',
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n'
    const delta = tool
      ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + requests.length, type: 'function', function: tool }] }
      : { role: 'assistant', content: compacting ? 'The test read a synthetic file and received 42 from the stdio tool.'
        : memory ? 'LEAN_MEMORY_OK' : pagination ? 'LEAN_SKILL_PAGINATION_OK' : 'LEAN_MOCK_OK' }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(chunk(delta, null) + chunk({}, tool ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n')
  } catch (error) {
    console.error('Loopback model rejected a test request:', error.message)
    res.writeHead(400).end(String(error))
  }
})
mock.listen(0, '127.0.0.1')
await once(mock, 'listening')

const config = join(home, 'cordis.patch.yml')
await writeFile(config, JSON.stringify([
  { id: 'locale', config: { preference: 'en' } },
  { id: 'llm-pi-ai', config: { providers: {
    'lean-mock': { apiKeyEnv: 'DSH_LEAN_FIXTURE_KEY', api: 'openai-completions',
      baseURL: 'http://127.0.0.1:' + mock.address().port + '/v1', models: [{ id: 'lean-mock' }] },
  } } },
  { id: 'agent-default-model', config: { provider: 'lean-mock', model: 'lean-mock' } },
  { insert: [{
    id: 'lean-mcp-proof', name: '@deepseek-ai/dsh-mcp-client', config: {
      serverName: 'lean_probe', transport: 'stdio', command: process.execPath,
      args: [join(repo, 'packages/mcp/mcp-client/tests/fixture-server.ts')],
      failOnStartupError: true,
    },
  }] },
]))

let app
const errors = []
const externalOrigins = new Set()
const reporter = text => console.log(`[desktop smoke] ${text}`)
async function openDesktop() {
  const instance = await _electron.launch({
    executablePath, args: [`--user-data-dir=${userData}`, desktop], cwd: desktop, env: fixtureEnv, timeout: 35_000,
  })
  instance.process().stderr?.setEncoding('utf8')
  instance.process().stderr?.on('data', text => {
    for (const line of text.split('\n')) {
      if (/desktop (quit|host):/.test(line)) reporter(line.trim())
    }
  })
  app = instance
  const page = await instance.firstWindow({ timeout: 35_000 })
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', request => {
    const url = new URL(request.url())
    if (['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) && url.hostname !== '127.0.0.1') externalOrigins.add(url.origin)
  })
  await page.waitForURL('dsh-app://app/', { timeout: 35_000 })
  await page.locator('[data-composer-input][contenteditable="true"]').first().waitFor({ timeout: 35_000 })
  await assertBackground(instance)
  return page
}

async function closeDesktop() {
  const instance = app
  const exiting = once(instance.process(), 'exit', { signal: AbortSignal.timeout(20_000) })
  await instance.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find(candidate => candidate.webContents.getURL() === 'dsh-app://app/')
    if (window === undefined) throw new Error('The workspace window was not found')
    setTimeout(() => window.close(), 50)
  })
  const [code] = await exiting
  assert.equal(code, 0)
  app = undefined
}

try {
  const page = await openDesktop()
  reporter('Renderer loaded')
  const bridge = await page.evaluate(async () => ({
    url: (await window.dshDesktopBoot.ready()).streamBaseUrl,
    browser: window.dshDesktop.browser !== undefined,
    updates: window.dshDesktop.updates !== undefined,
    platform: window.dshPlatform !== undefined,
    files: typeof window.dshDesktop.fileActions.save === 'function',
  }))
  assert.deepEqual({ ...bridge, url: new URL(bridge.url).hostname }, {
    url: '127.0.0.1', browser: false, updates: false, platform: false, files: true,
  })
  const anonymous = await fetch(bridge.url)
  assert.equal(anonymous.status, 401)
  await anonymous.body?.cancel()
  const input = page.locator('[data-composer-input][contenteditable="true"]').first()
  for (const [index, prompt] of ['PLAIN_TEST ' + oldReceipt, 'FILE_TEST', 'MCP_TEST'].entries()) {
    await input.fill(prompt)
    await input.press('Enter')
    await page.getByText('LEAN_MOCK_OK', { exact: true }).nth(index).waitFor({ timeout: 45_000 })
    reporter(`${prompt} passed`)
  }
  const names = requests[0]?.body.tools?.map(entry => entry.function.name) ?? []
  assert.ok(names.includes('read') && names.includes(addTool), names.join(', '))
  assert.ok(!names.some(name => /search_web|tool_web|workflow|subagent|job_|bash|pwsh|schedule|agent_team/.test(name)))
  assert.equal(requests.length, 5)
  assert.ok(requests.every(({ body }) => !JSON.stringify(body.messages).includes('Your session history file is')))
  assert.ok(requests.every(({ body }) => !('dsh_session_log' in body) && !('dsh_plugin_packages' in body)))
  const replies = requests.flatMap(({ body }) => body.messages.filter(message => message.role === 'tool')
    .map(message => JSON.stringify(message.content)))
  assert.ok(replies.some(reply => reply.includes('LEAN_FILE_PROOF')), 'File tool result did not reach the model')
  assert.ok(replies.some(reply => reply.includes('42')), 'stdio MCP result did not reach the model')
  await page.getByRole('button', { name: 'Stop generating', exact: true }).waitFor({ state: 'hidden', timeout: 15_000 })
  await input.fill('/compact')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await page.getByText(/^Compacted \d+ history items/).first().waitFor({ timeout: 20_000 })
  assert.equal(requests.length, 6)
  assert.ok(JSON.stringify(requests[5].body.messages.at(-1).content).includes('Output only the checkpoint text'))
  reporter('Manual compaction passed')
  reporter('Closing the idle workspace window')
  await closeDesktop()
  await assert.rejects(fetch(bridge.url, { signal: AbortSignal.timeout(2_000) }))
  reporter('Window close stopped Electron and the Host')
  const reopened = await openDesktop()
  await reopened.getByText('MCP_TEST', { exact: true }).first().waitFor({ timeout: 25_000 })
  const resumed = reopened.locator('[data-composer-input][contenteditable="true"]').first()
  await resumed.fill('OWN_LOG_TEST')
  await resumed.press('Enter')
  await reopened.getByText('LEAN_MEMORY_OK', { exact: true }).last().waitFor({ timeout: 30_000 })
  assert.equal(requests.length, 8)
  const logResult = requests[7].body.messages.findLast(message => message.role === 'tool')
  assert.ok(JSON.stringify(logResult).includes(oldReceipt), 'The compacted detail did not reach the model from JSONL')
  reporter('Recovered an old detail using read on the current JSONL log after restarting')
  await reopened.getByRole('button', { name: 'Stop generating', exact: true }).waitFor({ state: 'hidden', timeout: 15_000 })
  await resumed.fill('SKILL_PAGINATION_TEST')
  await resumed.press('Enter')
  await reopened.getByText('LEAN_SKILL_PAGINATION_OK', { exact: true }).waitFor({ timeout: 30_000 })
  assert.deepEqual(paginationOffsets, [11_999, 23_999])
  assert.equal(requests.length, 13)
  reporter('Skill pagination passed through the mounted alias and hub_exec')
  await reopened.getByRole('button', { name: 'Stop generating', exact: true }).waitFor({ state: 'hidden', timeout: 15_000 })
  await closeDesktop()
  assert.deepEqual(errors, [])
  assert.deepEqual([...externalOrigins], [])
  await writeFile(join(dir, 'results.json'), JSON.stringify({
    authenticatedDesktop: true, anonymousHostStatus: anonymous.status, exitedWithWindow: true, sessionRestored: true,
    manualCompaction: true, ownPlaintextHistoryRead: true,
    skillPagination: { offsets: paginationOffsets, attachment, readThrough: ['mounted alias', 'hub_exec'] },
    externalRendererOrigins: [...externalOrigins], tools: names,
    fixedToolSizes: requests[0].body.tools
      .filter(({ function: { name } }) => ['read', 'write', 'edit', 'glob', 'grep', 'hub_search', 'hub_exec'].includes(name))
      .map(tool => ({ name: tool.function.name, sizeKB: Buffer.byteLength(JSON.stringify(tool)) / 1000,
        descriptionKB: Buffer.byteLength(tool.function.description ?? '') / 1000 })),
    requests: requests.map(({ bytes, body }) => ({
      requestKB: bytes / 1000,
      systemPromptKB: Buffer.byteLength(JSON.stringify(body.messages.filter(message => message.role === 'system'))) / 1000,
      toolDefinitionsKB: Buffer.byteLength(JSON.stringify(body.tools ?? [])) / 1000,
      toolResultsKB: Buffer.byteLength(JSON.stringify(body.messages.filter(message => message.role === 'tool'))) / 1000,
    })),
  }, null, 2))
  console.log('Lean desktop smoke passed. Results: ' + join(dir, 'results.json'))
} finally {
  try {
    if (app !== undefined) {
      const cleanup = setTimeout(() => app.process().kill(), 5_000)
      try { await app.close() } finally { clearTimeout(cleanup) }
    }
  } finally {
    await new Promise((resolve, reject) => mock.close(error => error ? reject(error) : resolve()))
  }
}
