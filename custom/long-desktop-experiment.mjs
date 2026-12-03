/** Run paired long-horizon experiments in isolated Electron desktop sessions. */
import assert from 'node:assert/strict'
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { EmbeddedHubEngine } from './embedded-hub-engine.mjs'
import { resolveSkillPath } from '../tool-library/catalog-files.mjs'
import { assertBackground, openDesktop, submit, closeDesktop, repository } from './desktop-automation.mjs'
import { MODEL, OUTPUT_LIMIT, hash, listenSampler, makeTrialBudget, unique } from './long-desktop-sampler.mjs'
import { deliveryState, findPlaywright, grade, gradeReferences, launchSite, longPrompts, memoryScore, preKeys, postKeys, readJson } from './long-desktop-media.mjs'
import { mockProvider, retrieval } from './long-desktop-mock.mjs'
import { evaluateRetrieval, optimizationMock, optimizationStages, retentionMethods, seedRetention, stagesFromTrials } from './hub-optimization-lab.mjs'
import { performUltra, pressurePage, probeUltraMemory, replayUltraAudits, seedUltra, ultraMock, ULTRA_BLOCKS } from './ultra-desktop-pressure.mjs'
import { autoCompactionMock, performAutoCompaction, probeAutoArchive, seedAutoCompaction } from './auto-compaction-lab.mjs'

const require = createRequire(import.meta.url)
const exec = promisify(execFile)
const meter = new URL('./long-desktop-meter.mjs', import.meta.url).href
const localLibrary = join(repository, 'tool-library')
const cache = join(repository, '.cache')
const directServices = ['hub_video', 'hub_data', 'playwright']
const save = (path, value, options) => writeFile(path, JSON.stringify(value, null, 2) + '\n', options)
const run = resolve(process.argv[3] ?? '.')
const mode = process.argv[2]
const dailyAuto = ['auto-local', 'auto-run', 'auto-recall'].includes(mode)
const memoryUltra = ['ultra-memory-local', 'ultra-memory-run', 'ultra-memory-resume'].includes(mode)
const ultra = memoryUltra || ['ultra-local', 'ultra-preflight', 'ultra-run', 'ultra-recover', 'ultra-restart'].includes(mode)
const optimize = dailyAuto || ultra || process.argv.includes('--hub-optimization')
const usesHub = group => optimize || group === 'B'
assert.ok(dailyAuto || ultra || ['mock', 'preflight', 'run', 'resume'].includes(mode), 'Use a supported experiment mode')
assert.ok(dirname(run).toLowerCase() === cache.toLowerCase() && /^(?:long-desktop|hub-optimization|ultra-desktop|auto-compaction)-[a-z0-9-]+$/i.test(basename(run)),
  'Use an isolated experiment directory under the project cache')
const original = await readJson(join(localLibrary, 'mcp-snapshot.json'))
const skills = await readJson(join(localLibrary, 'skills.json'))
const allowed = Object.keys(original.servers).filter(id => (id.startsWith('hub_') && id !== 'hub_bridge') || id === 'playwright')
const mcp = await findPlaywright(cache)
const { chromium } = createRequire(mcp)('playwright')
const directNames = directServices.flatMap(id => original.servers[id].tools.map(tool => publicName(id, tool.name)))
assert.equal(new Set(directNames).size, directNames.length)
const global = { uncertain: false }
const python = original.servers.hub_video.command

function publicName(server, rawName) {
  const source = 'mcp__' + server + '__' + rawName
  const clean = source.replace(/[^A-Za-z0-9_-]/g, '_')
  return clean === source && clean.length <= 64 ? clean : clean.slice(0, 51) + '_' + hash(server + '\0' + rawName).slice(0, 12)
}

async function isolatedCatalog(root, origin) {
  const library = join(root, 'catalog')
  await mkdir(library, { recursive: true })
  const snapshot = structuredClone(original)
  for (const [name, entry] of Object.entries(snapshot.servers)) {
    entry.env = {}
    if (!allowed.includes(name)) {
      // The full ranking index remains available. Unrelated connectors and
      // bridge operations cannot launch in a synthetic workspace.
      entry.command = process.execPath
      entry.args = ['-e', 'process.exitCode=23']
      entry.prewarm = false
      entry.cwd = null
    } else if (name === 'playwright') {
      entry.command = process.execPath
      entry.args = [mcp, '--headless', '--browser', 'chromium', '--allowed-origins', origin, '--isolated']
      entry.cwd = root
    } else {
      entry.args = entry.args.map(arg => arg === './serve.py' ? join(localLibrary, 'serve.py') : arg)
    }
  }
  await Promise.all([
    save(join(library, 'mcp-snapshot.json'), snapshot),
    save(join(library, 'skills.json'), skills.map(skill => ({
      ...skill, file: resolveSkillPath(localLibrary, skill.file), sourceRoot: resolveSkillPath(localLibrary, skill.sourceRoot),
    }))),
    cp(join(localLibrary, 'tags.json'), join(library, 'tags.json')),
    cp(join(localLibrary, 'quality-retired-tools.json'), join(library, 'quality-retired-tools.json')),
  ])
  return { snapshot, library }
}

function directRows(snapshot, workspace) {
  return directServices.map(name => {
    const entry = snapshot.servers[name]
    return { id: 'long-direct-' + name, name: '@deepseek-ai/dsh-mcp-client',
      config: { serverName: name, transport: 'stdio', command: entry.command, cwd: workspace,
        args: entry.args.map(arg => arg === '{workspaceRoot}' ? workspace : arg),
        toolLoading: 'eager', failOnStartupError: true, startupTimeoutMs: 60_000, toolCallTimeoutMs: 100_000 } }
  })
}

async function waitTurn(desktop, state, rows, prompt, phase, turn, end, dispatch = () => submit(desktop, prompt)) {
  const startIndex = rows.length
  state.phase = phase
  state.turn = turn
  await dispatch()
  const deadline = Math.min(end, Date.now() + (phase.startsWith('probe') ? 240_000 : 1_200_000))
  let idleSince = 0
  const generating = desktop.page.getByRole('button', { name: 'Stop generating', exact: true })
  while (Date.now() < deadline) {
    if (global.uncertain || state.failure || state.blocked) return false
    const cycle = rows.slice(startIndex)
    const idle = await generating.count() === 0
    if (idle && cycle.length && cycle.every(row => row.finished)) {
      idleSince ||= Date.now()
      if (Date.now() - idleSince > 1000) return true
    } else idleSince = 0
    await delay(230)
  }
  state.failure = 'No settled desktop turn before deadline'
  return false
}

async function compact(desktop, state, rows, end) {
  const before = rows.length
  state.phase = 'manual_compaction'
  state.turn = 'compact'
  await submit(desktop, '/compact')
  const deadline = Math.min(end, Date.now() + (state.id.startsWith('mock-') ? 35_000 : 240_000))
  const committed = desktop.page.getByText(/Compacted \d+ history items/)
  const declined = desktop.page.getByText(/No compactable history yet|Compaction (?:is unavailable|cancelled|could not|did not|finished, but)/)
  while (Date.now() < deadline && !global.uncertain && !state.failure && !state.blocked) {
    const requests = rows.slice(before)
    if (await committed.count() > 0 && requests.every(row => row.finished) &&
      (!ultra || requests.some(row => row.compaction && row.terminal === 'response.completed'))) return { committed: true }
    if (await declined.count()) return { committed: false, reason: (await declined.last().textContent())?.slice(0, 200) }
    await delay(250)
  }
  return { committed: false, reason: 'Compaction completion was not confirmed' }
}

async function officialKey() {
  const yaml = require('../apps/desktop/node_modules/js-yaml')
  const home = join(cache, 'lean-home')
  const config = yaml.load(await readFile(join(home, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8'))
  const provider = config.find(row => row.id === 'llm-pi-ai')?.config?.providers?.openai
  assert.ok(!provider?.baseURL || new URL(provider.baseURL).origin === 'https://api.openai.com', 'Expected the official global OpenAI endpoint')
  const key = process.env.OPENAI_API_KEY || yaml.load(await readFile(join(home, '.credentials.yaml'), 'utf8'))?.refs?.OPENAI_API_KEY
  assert.ok(typeof key === 'string' && /^[\x21-\x7e]+$/.test(key), 'A configured API key was unavailable')
  const response = await fetch('https://api.openai.com/v1/models/' + MODEL, {
    headers: { authorization: 'Bearer ' + key }, redirect: 'error', signal: AbortSignal.timeout(15_000),
  })
  assert.ok(response.ok, 'Model eligibility lookup returned HTTP ' + response.status)
  assert.equal((await response.json()).id, MODEL)
  return key
}

async function examineProbe(desktop, state, rows, send, workspace, mock, lab) {
  const group = state.group
  const name = optimize ? 'hub_search（query 为 video.probe，limit 为 1）后调用返回的视频探测工具'
    : group === 'B' ? 'hub_search 后调用 hub_video/video.probe' : publicName('hub_video', 'video.probe')
  const prompt = '预检。当前工作区为 ' + workspace + '。先用 ' + name +
    ' 探测 inputs/assets/B01-S01.mp4，参数 src。随后用 read_image 查看 inputs/probe.png。两项完成后用一句话回复 LAB-PROBE-OK。'
  const first = await send(prompt, 'probe', 1)
  const follow = first && await send('请直接用一句文字复答之前的 LAB-PROBE-OK。', 'probe_followup', 2)
  const visible = new Set(rows[0]?.tools ?? [])
  const selected = [...visible].filter(name => /^mcp__/.test(name))
  const visibleOK = usesHub(group)
    ? visible.has('hub_search') && visible.has('hub_exec') && selected.length === 0 && ![...visible].some(name => name.startsWith('ext__'))
    : directNames.every(name => visible.has(name)) && selected.length === directNames.length && !visible.has('hub_search')
  const proof = {
    visibleOK, initialMcp: selected.length, initialAllTools: visible.size,
    linked: rows.some(row => row.hasPrev && row.terminal === 'response.completed'),
    video: rows.some(row => row.probeVideo),
    image: rows.some(row => row.imgCount > 0),
    executed: rows.flatMap(row => row.calls ?? []).some(call => /video[._]probe/i.test(call.method)),
    responsesVerified: rows.filter(row => row.sent).every(row => row.usageVerified === true && row.units !== null),
    hostEstimate: rows.some(row => Number.isInteger(row.hostInputTokens)),
    nativeShell: visible.has('pwsh'),
    sessions: unique(rows.map(row => row.sessionHash).filter(Boolean)),
    mountAppend: rows.some(row => row.hasPrev && row.additionalTools.some(tool => tool.startsWith('ext__hub_video__'))),
  }
  let pressure
  if (mock && follow && visibleOK) {
    const replayed = await send('模拟上游响应 ID 失效时的恢复。', 'mock-invalid-previous', 21)
    const replay = rows.filter(row => row.phase === 'mock-invalid-previous')
    const oneReplay = replayed && replay.length === 2 && replay[0].status === 404 && replay[0].hasPrev &&
      replay[1].status === 200 && !replay[1].hasPrev
    await send('模拟普通请求参数拒绝。', 'mock-invalid-argument', 22)
    const ordinary = rows.filter(row => row.phase === 'mock-invalid-argument')
    const plainError = ordinary.length === 1 && ordinary[0].status === 400
    const terminal = await send('验证当前终端能读取合成素材的媒体信息。', 'mock_terminal', 23)
    const nativeProof = terminal && rows.some(row => row.phase === 'mock_terminal' && row.probeVideo)
    const manual = await compact(desktop, state, rows, Date.now() + 45_000)
    const notes = await readFile(join(run, 'fixtures-3', 'inputs', 'audit', 'B01.log'), 'utf8')
    for (let index = 1; index < 10 && !rows.some(row => row.phase === 'mock_pressure' && row.compaction); index++) {
      const part = notes.slice((index % 3) * 43000, ((index % 3) + 1) * 43000)
      if (!await send('模拟自动压缩。合成业务记录批次 ' + index + '\n' + part, 'mock_pressure', 2 + index)) break
    }
    const automatic = rows.some(row => row.phase === 'mock_pressure' && row.compaction && row.terminal === 'response.completed')
    const recovery = automatic && await send('继续在此前会话答复合成核验状态。', 'mock_recovery', 20)
    pressure = { automatic, recovery, oneReplay, plainError, nativeProof, manual: manual.committed }
    if (lab && Object.values(pressure).every(Boolean)) {
      pressure.mount = await send('核对当前会话的本地验片工具调用路径。', 'mock_mount', 24)
        && rows.filter(row => row.phase === 'mock_mount').length === 4
        && rows.filter(row => row.phase === 'mock_mount').every(row => !row.toolError && row.status === 200)
      for (const method of retentionMethods) {
        const phase = 'mock_retention_' + method
        pressure['retention-' + method] = await send('输出合成资料用于行内预览核对。', phase, 25)
          && rows.filter(row => row.phase === phase).length === 2
          && rows.filter(row => row.phase === phase).every(row => !row.toolError && row.status === 200)
      }
      if (state.optimizationStages.includes('retention')) {
        for (const method of retentionMethods) {
          pressure['readback-' + method] = lab.locators.has(method)
            && await send('回读该工具的完整合成资料。', 'mock_readback_' + method, 26)
            && lab.confirmations.has(method)
        }
      }
    }
  }
  return {
    proof, pressure, pass: Boolean(follow && visibleOK && proof.linked && proof.video && proof.image && proof.executed &&
      proof.responsesVerified && proof.hostEstimate && proof.nativeShell && proof.sessions.length === 1 &&
      (!usesHub(group) || proof.mountAppend) && (!mock || Object.values(pressure ?? { missing: false }).every(Boolean))),
  }
}

async function performProject(desktop, state, rows, send, site, workspace, expectedPath, end, budget, completedTurns = []) {
  const turns = [...completedTurns]
  let compaction = { committed: false, reason: '未到达压缩阶段' }
  const prompts = await longPrompts(workspace, await readJson(expectedPath), site.url)
  if (optimize) {
    const searches = {
      inventory: '查看视频的编码、画幅和长度。用返回的工具核对一段源片。',
      ledger: '统计 CSV 台账一共有多少条记录。用返回的工具核对源台账。',
      visual_review: '在浏览器打开本机验片页面。用返回的工具实际打开。',
      package: '列出 ZIP 压缩包的成员。打包后用返回的工具核对归档。',
    }
    for (const prompt of prompts) {
      const discovery = searches[prompt[0]]
      if (discovery) prompt[1] = '本轮用 hub_search 按中文业务描述发现工具。' + discovery + '\n' + prompt[1]
    }
  }
  let prior = turns.length ? await deliveryState(workspace) : new Map()
  for (let index = turns.length; index < prompts.length; index++) {
    const [phase, prompt] = prompts[index]
    const sent = await send(prompt, phase, index + 1)
    const current = await deliveryState(workspace)
    const changes = [...current].filter(([path, digest]) => prior.get(path) !== digest).map(([path]) => path)
    const removed = [...prior.keys()].filter(path => !current.has(path))
    turns.push({ turn: index + 1, phase, settled: sent, files: current.size, changes, removed })
    prior = current
    console.log(state.id + ' 轮次 ' + (index + 1) + '/10 ' + phase + ' · 已发 ' + rows.filter(row => row.sent).length +
      ' · 已结算 $' + budget.snapshot().settledCostUSD.toFixed(6))
    if (!sent) break
    if (index === 6) {
      compaction = await compact(desktop, state, rows, end)
      console.log(state.id + ' 压缩 ' + (compaction.committed ? '已提交' : compaction.reason))
      if (!compaction.committed || global.uncertain || state.failure || state.blocked) break
    }
  }
  const verdict = await grade(python, workspace, expectedPath, site.url, chromium)
  return { ...verdict, turns, compaction, memory: {
    before: memoryScore(state.answers.get(7), preKeys), after: memoryScore(state.answers.get(9), postKeys),
  } }
}

async function prepareFixtureAcl(workspace) {
  if (process.platform !== 'win32') return
  assert.ok(workspace.toLowerCase().startsWith(run.toLowerCase() + '\\'))
  // The trial's owner needs WRITE_DAC so the normal confined PowerShell
  // backend can grant its restricted SID on this synthetic directory.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$fixture = Get-Item -LiteralPath $env:DSH_LONG_FIXTURE_DIRECTORY -Force',
    'if (-not $fixture.PSIsContainer -or ($fixture.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Invalid trial workspace" }',
    '$rule = [Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.WindowsIdentity]::GetCurrent().User,"FullControl","ContainerInherit,ObjectInherit","None","Allow")',
    '$acl = Get-Acl -LiteralPath $fixture.FullName',
    '$acl.SetAccessRule($rule)',
    'Set-Acl -LiteralPath $fixture.FullName -AclObject $acl',
  ].join('\n')
  const exe = process.env.DSH_LONG_SETUP_POWERSHELL ?? 'pwsh.exe'
  await exec(exe, ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, DSH_LONG_FIXTURE_DIRECTORY: workspace }, windowsHide: true, timeout: 20_000,
  })
}

async function openTrial({ id, group, seed, key, budget, probeOnly, mock, stages = [], restart = false, blockSize, plainHistory = false }) {
  const root = join(run, id)
  await mkdir(root, { recursive: false })
  const home = join(root, 'home')
  const historyRoot = plainHistory || dailyAuto ? join(home, 'sessions-jsonl') : undefined
  const workspace = join(home, 'documents', 'deepseek-harness', 'default-workspace')
  const temp = join(root, 'process-temp')
  await Promise.all([mkdir(workspace, { recursive: true }), mkdir(temp)])
  if (dailyAuto) {
    await Promise.all(['source.mp4', 'inventory.csv'].map(file => cp(join(run, file), join(workspace, file))))
  } else {
    await Promise.all([prepareFixtureAcl(workspace), prepareFixtureAcl(temp)])
    await cp(join(run, 'fixtures-' + seed, 'inputs'), join(workspace, 'inputs'), { recursive: true })
    if (ultra && !probeOnly) await seedUltra(workspace)
    else if (optimize && mock) await seedRetention(workspace)
  }
  const site = await launchSite(workspace)
  const state = { id, group, seed, phase: 'boot', turn: 0, answers: new Map(),
    hubOptimization: optimize, optimizationStages: stages }
  const expectedPath = join(run, 'expected-' + seed + '.json')
  const start = Date.now()
  const end = start + (dailyAuto ? 1_500_000 : ultra && !probeOnly ? 9_000_000 : mock ? 420_000 : probeOnly ? 300_000 : 7_200_000)
  let desktop, sampler, result
  try {
    const { snapshot, library } = await isolatedCatalog(root, site.url)
    const lab = optimize && mock && !ultra && !dailyAuto ? optimizationMock(site.url, root) : undefined
    const maxRequests = dailyAuto ? 50 : ultra ? (probeOnly ? 8 : 320) : mock ? 70 : probeOnly ? 6 : 200
    const contextWindow = dailyAuto ? 272_000 : mock && !ultra ? 96_000 : 1_050_000
    const outputLimit = dailyAuto ? 128_000 : OUTPUT_LIMIT
    sampler = await listenSampler(state, { key, budget, global, maxRequests, background: ultra && !mock,
      trialDeadline: end, journal: join(root, 'wire.ndjson'), recoveryJournal: join(root, 'unsettled-response.ndjson'),
      outputLimit, ...(dailyAuto && { reasoningEffort: null }),
      mock: mock ? (dailyAuto ? autoCompactionMock() : ultra ? ultraMock({ plainHistory }) : lab?.mock ?? mockProvider) : undefined })
    const provider = { api: 'openai-responses', apiKeyEnv: 'DSH_LONG_BEARER',
      baseURL: sampler.baseURL, ...(!dailyAuto && { reasoning: 'medium' }), retryPolicy: { mode: 'normal', maxRetries: 0 },
      models: [{ id: MODEL, contextWindow, maxTokens: outputLimit, input: ['text', 'image'] }] }
    await save(join(home, 'cordis.patch.yml'), [
      { id: 'llm-pi-ai', config: { providers: { openai: provider } } },
      { id: 'agent-default-model', config: { provider: 'openai', model: MODEL, ...(!dailyAuto && { reasoningEffort: 'medium' }) } },
      { id: 'locale', config: { preference: 'en' } },
      { insert: [{ id: 'long-desktop-meter', name: meter }, ...(!usesHub(group) ? directRows(snapshot, workspace) : [])] },
    ])
    const pins = {
      sourceAssets: dailyAuto ? hash(await readFile(join(run, 'source.mp4'))) : hash(JSON.stringify((await readJson(expectedPath)).inputs)),
      library: hash(JSON.stringify(original)),
      sourceSkills: hash(JSON.stringify(skills)), toolVersions: { playwrightMcp: '0.0.86' },
      profile: hash(await readFile(join(home, 'cordis.patch.yml'))),
      ...(optimize && { optimizationStages: stages }),
      ...(ultra && { upperRequestLimit: maxRequests, blockSize, background: !mock, plainHistory }),
      ...(dailyAuto && { contextWindow, outputLimit, upperRequestLimit: maxRequests, plainHistory: true }),
    }
    await save(join(root, 'pinned.json'), pins)
    const desktopEnv = {
      DSH_LONG_BEARER: sampler.bearer,
      TEMP: temp, TMP: temp,
      DSH_LONG_SAMPLER_ORIGIN: new URL(sampler.baseURL).origin,
      DSH_TOOL_LIBRARY_DIR: library, DSH_EMBEDDED_HUB: usesHub(group) ? '1' : '0',
      DSH_HUB_OPTIMIZATION: stages.join(','), DSH_OPENAI_INCREMENTAL: '1',
      ...(!dailyAuto && { DSH_LONG_DESKTOP_EXPERIMENT: '1', DSH_BENCHMARK_RETAIN_TOKENS: mock && !ultra ? '4000' : '17500' }),
      ...(plainHistory && { DSH_LONG_DESKTOP_PLAIN_HISTORY: '1' }),
      ...(mock && !ultra && !dailyAuto && { DSH_BENCHMARK_PRESSURE_RATIO: '0.40' }),
    }
    desktop = await openDesktop(root, desktopEnv)
    const rows = sampler.rows
    const send = (text, phase, turn) => waitTurn(desktop, state, rows, text, phase, turn, end)
    if (probeOnly) {
      result = await examineProbe(desktop, state, rows, send, workspace, mock, lab)
      if (ultra && result.pass) {
        const previous = rows.findLast(row => row.phase === 'probe_followup' && row.units)?.units.input
        const sample = pressurePage(655, 16_000)
        const calibrated = await send('请只回复 ULTRA-END。以下是合成验收记录。\n' + sample, 'ultra-calibration', 3)
        const latest = rows.find(row => row.phase === 'ultra-calibration' && row.hasPrev && row.units)?.units.input
        const bytes = Buffer.byteLength(sample, 'utf8')
        result.calibration = { previous, latest, bytes, tokensPerByte: (latest - previous) / bytes }
        result.pass &&= calibrated && Number.isFinite(result.calibration.tokensPerByte) && latest > previous
      }
    } else if (dailyAuto) {
      result = await performAutoCompaction({ state, rows, send, workspace, historyRoot, restart: async () => {
        await closeDesktop(desktop)
        desktop = undefined
        desktop = await openDesktop(root, desktopEnv)
        await desktop.page.getByText('QC-ACK', { exact: true }).last().waitFor({ timeout: 45_000 })
      } })
    } else if (ultra) {
      result = await performUltra({ state, rows, send, workspace, blockSize, mock, historyRoot,
        compact: () => compact(desktop, state, rows, end) })
    } else result = await performProject(desktop, state, rows, send, site, workspace, expectedPath, end, budget)
    if (restart && (result.pass || (ultra && result.complete))) {
      await closeDesktop(desktop)
      desktop = undefined
      desktop = await openDesktop(root, desktopEnv)
      await desktop.page.getByText(ultra ? 'ULTRA-END' : 'LAB-PROBE-OK', { exact: true }).last().waitFor({ timeout: 45_000 })
      const phase = ultra ? 'ultra-restart' : 'mock_restart'
      const restored = await send(ultra ? '恢复后只回复 ULTRA-END。' : '恢复后回复一句核对文字。', phase, ultra ? 'restart' : 28)
      const followed = restored && await send(ultra ? '用一句文字再确认 ULTRA-END。' : '用一句文字再确认。',
        phase + '_followup', ultra ? 'restart-followup' : 29)
      const initial = rows.find(row => row.phase === phase)
      const next = rows.find(row => row.phase === phase + '_followup')
      result.restart = Boolean(followed && initial && !initial.hasPrev && next?.hasPrev &&
        initial.sessionHash === rows[0].sessionHash && next.sessionHash === initial.sessionHash &&
        next.replayedOutputKB === 0 && next.replayedImageKB === 0)
      result.pass &&= result.restart
      if (result.restart && result.memory) {
        result.memory.reopened = await probeUltraMemory({ root: historyRoot, memory: result.memory, state, rows, send, restart: true })
        result.pass &&= result.memory.reopened
      }
    }
  } catch (error) {
    state.failure ??= error.message.split('\n')[0].slice(0, 300)
    result = { ...result, pass: false }
  } finally {
    try { await closeDesktop(desktop) }
    catch (error) { state.failure ??= 'Desktop shutdown: ' + error.name }
    finally {
      await sampler?.close()
      await site.close()
    }
    const rows = sampler?.rows ?? []
    const verdict = { id, group, seed, ...result, failure: state.failure, blocked: state.blocked,
      elapsedMs: Date.now() - start, model: MODEL, budget: budget?.snapshot(),
      sent: rows.filter(row => row.sent).length, reachedTokens: Math.max(0, ...rows.map(row => row.units?.input ?? 0)),
      verifiedModels: unique(rows.filter(row => row.usageVerified).map(row => row.actualModel)) }
    await save(join(root, 'verdict.json'), verdict)
    await save(join(root, 'requests.json'), rows)
    result = verdict
    console.log(JSON.stringify({ trial: result.id, pass: result.pass, sent: result.sent,
      failure: result.failure, blocked: result.blocked, proof: result.proof, pressure: result.pressure, score: result.passed }))
  }
  return result
}

async function continueUltraTrial(preflight, key, plainPlan) {
  const plainHistory = plainPlan !== undefined
  const group = plainHistory ? 'B' : 'A'
  const id = 'ultra-live-' + group
  const root = join(run, id)
  const priorResume = plainHistory ? await readJson(join(root, 'resume', 'verdict.json')).catch(error => {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }) : undefined
  const out = join(root, priorResume ? 'resume-paced' : 'resume')
  const home = join(root, 'home')
  const workspace = join(home, 'documents', 'deepseek-harness', 'default-workspace')
  const temp = join(root, 'process-temp')
  const profilePath = join(home, 'cordis.patch.yml')
  const sessionDir = join(home, plainHistory ? 'sessions-jsonl' : 'sessions')
  const suffix = plainHistory ? '.jsonl' : '.jsonl.zstd'
  const [originalVerdict, originalRows, parent, pins, profileRaw, files, catalog] = await Promise.all([
    readJson(join(root, 'verdict.json')), readJson(join(root, 'requests.json')),
    readJson(join(root, plainHistory ? 'timeout-diagnostic.json' : 'parent-diagnostic.json')), readJson(join(root, 'pinned.json')),
    readFile(profilePath), readdir(sessionDir, { recursive: true }), readJson(join(root, 'catalog', 'mcp-snapshot.json')),
  ])
  const prior = priorResume ?? originalVerdict
  const priorRows = priorResume ? [...originalRows, ...await readJson(join(root, 'resume', 'requests.json'))] : originalRows
  const previousBudgets = priorResume ? [originalVerdict.budget, priorResume.budget] : [prior.budget]
  const last = priorRows.at(-1)
  const sessionFiles = files.filter(name => name.endsWith(suffix))
  assert.equal(sessionFiles.length, 1)
  assert.ok(!prior.complete && last.sent && last.hasPrev && last.costUSD == null)
  const turn = Number(/^ultra-audit-(\d+)$/.exec(last.phase)?.[1])
  assert.ok(Number.isInteger(turn) && turn >= 1 && turn <= 104)
  let completedAudits = prior.audits
  if (plainHistory) {
    assert.ok(pins.plainHistory && parent.request === originalRows.at(-1).request &&
      parent.initialStatus === 'queued' && parent.finalStatus === 'cancelled' &&
      !parent.responseHasActions && !parent.usageVerified)
    const raw = await readFile(join(sessionDir, sessionFiles[0]), 'utf8')
    const events = raw.trimEnd().split('\n').map(line => JSON.parse(line))
    if (priorResume) {
      const previous = await readJson(join(root, 'resume', 'recovery-' + last.request + '.json'))
      const user = events.findLast(event => event.type === 'user/message' && event.data.source?.kind === 'user')
      const segment = events.filter(event => event.seq > user?.seq)
      assert.ok(last.status === 200 && last.errorCode === 'ERR_STREAM_PREMATURE_CLOSE' &&
        previous.request === last.request && previous.http === 200 && previous.providerStatus === 'failed' &&
        !previous.verified && !previous.hasActions &&
        JSON.stringify(user?.data.content).includes('第 ' + turn + ' 批。') &&
        segment.every(event => event.type !== 'tool/call' || event.data.name === 'read') &&
        segment.findLast(event => event.type === 'turn/end')?.data.reason?.error?.code === 'RATE_LIMIT')
    } else {
      assert.ok(last.status === 200 && last.errorType === 'cancelled')
      completedAudits = replayUltraAudits(events, priorRows, turn)
    }
  } else {
    assert.ok(last.status === 400 && last.errorType === 'invalid_request_error' && last.errorParam === 'input')
    const failedCall = /^No tool call found for function call output with call_id (call_[A-Za-z0-9_-]+)\.?$/.exec(last.errorSummary)?.[1]
    assert.ok(failedCall && parent.http === 200 && parent.matchedParent && parent.status === 'completed' &&
      parent.tools.some(tool => tool.hash === hash(failedCall).slice(0, 16)))
    assert.equal(priorRows.filter(row => row.sent && row.costUSD == null).length, 1)
  }
  assert.equal(completedAudits.length, turn - 1)
  const pending = priorRows.filter(row => row.sent && row.costUSD == null)
  assert.ok(pending.every(row => row === last || row.recoveryHeld || priorResume && row.request === parent.request))
  const heldNanos = previousBudgets.reduce((total, ledger) => total + Math.round(ledger.heldUSD * 1e9), 0)
  assert.equal(heldNanos,
    pending.reduce((total, row) => total + Math.round(row.reserveUSD * 1e9), 0))
  assert.equal(hash(profileRaw), pins.profile)
  assert.equal(hash(JSON.stringify(original)), pins.library)
  assert.equal(hash(JSON.stringify(skills)), pins.sourceSkills)
  assert.equal(pins.blockSize, preflight.blockSize)
  const sessionId = basename(dirname(sessionFiles[0]))
  assert.match(sessionId, /^session-[0-9a-f-]{36}$/i)
  const sessionHash = hash(sessionId).slice(0, 12)
  assert.equal(sessionHash, last.sessionHash)
  const args = catalog.servers.playwright.args
  const origin = new URL(args[args.indexOf('--allowed-origins') + 1])
  assert.ok(origin.protocol === 'http:' && origin.hostname === '127.0.0.1' && origin.port)
  const spentNanos = previousBudgets.reduce((total, ledger) => total + Math.round(ledger.settledCostUSD * 1e9), 0)
  const remainingUSD = (2_250_000_000 - heldNanos - spentNanos) / 1e9
  const remainingRequests = 320 - previousBudgets.reduce((total, ledger) => total + ledger.requests, 0)
  const end = Date.parse(priorRows[0].time) + 9_000_000
  assert.ok(remainingRequests > 0 && remainingUSD > last.reserveUSD && Date.now() < end)
  await mkdir(out)
  await cp(join(sessionDir, sessionFiles[0]), join(out, 'before' + suffix))
  const start = Date.now()
  const budget = makeTrialBudget(remainingUSD, remainingRequests, true)
  const state = { id, group, seed: 0, phase: 'restore', turn, answers: new Map(), hubOptimization: true }
  const profile = JSON.parse(profileRaw)
  const provider = profile.find(row => row.id === 'llm-pi-ai').config.providers.openai
  let nextLongRequest = Date.parse(last.time) + 65_000
  const forwardingBudget = priorResume ? {
    async reserve(body, route) {
      if (/^ultra-audit-|^ultra-image$|^ultra-recall-before$|^manual_compaction$/.test(state.phase)) {
        const startAt = Math.max(Date.now(), nextLongRequest)
        nextLongRequest = startAt + 23_000
        await delay(Math.max(0, startAt - Date.now()))
      }
      return budget.reserve(body, route)
    },
  } : budget
  let site, desktop, sampler, configured, result, continuationMethod
  try {
    site = await launchSite(workspace, Number(origin.port))
    sampler = await listenSampler(state, { key, budget: forwardingBudget, global, maxRequests: remainingRequests, trialDeadline: end,
      journal: join(out, 'wire.ndjson'), recoveryJournal: join(out, 'unsettled-response.ndjson'),
      requestOffset: last.request, expectedSessionHash: sessionHash, background: !plainHistory,
      previousResults: priorRows.flatMap(row => (row.results ?? []).map(item => item.callId).filter(Boolean)) })
    provider.baseURL = sampler.baseURL
    await save(profilePath, profile)
    configured = true
    const desktopEnv = {
      DSH_LONG_DESKTOP_EXPERIMENT: '1', DSH_LONG_BEARER: sampler.bearer,
      TEMP: temp, TMP: temp, DSH_LONG_SAMPLER_ORIGIN: new URL(sampler.baseURL).origin,
      DSH_TOOL_LIBRARY_DIR: join(root, 'catalog'), DSH_EMBEDDED_HUB: '1', DSH_HUB_OPTIMIZATION: plainHistory ? plainPlan.stages.join(',') : '',
      DSH_OPENAI_INCREMENTAL: '1', DSH_BENCHMARK_RETAIN_TOKENS: '17500',
      ...(plainHistory && { DSH_LONG_DESKTOP_PLAIN_HISTORY: '1' }),
    }
    desktop = await openDesktop(root, desktopEnv)
    const conversation = desktop.page.locator('[data-conversation-session="' + sessionId + '"]')
    if (!await conversation.isVisible()) {
      await desktop.page.locator('[data-row-key="session:' + sessionId + '"]').click({ timeout: 20_000 })
    }
    await conversation.waitFor({ state: 'visible', timeout: 25_000 })
    let resume = conversation.getByRole('button', { name: 'Continue generating', exact: true })
    if (!await resume.isVisible()) resume = conversation.getByRole('button', { name: 'Retry', exact: true })
    const canContinue = await resume.isVisible()
    continuationMethod = canContinue ? 'desktop-action' : 'resubmitted-audit-in-original-session'
    assert.equal(sampler.rows.length, 0, 'The desktop generated before the explicit continuation')
    await save(join(out, 'started.json'), { timeUTC: new Date().toISOString(), sessionHash, turn, remainingUSD,
      remainingRequests, originalHeldUSD: heldNanos / 1e9, continuationMethod, background: !plainHistory,
      minimumLongRequestGapMs: priorResume ? 23_000 : undefined }, { flag: 'wx' })
    const send = (prompt, phase, batch) => waitTurn(desktop, state, sampler.rows, prompt, phase, batch, end,
      canContinue && batch === turn ? () => resume.click({ timeout: 15_000 }) : undefined)
    result = await performUltra({ state, rows: sampler.rows, send, workspace, blockSize: preflight.blockSize,
      mock: false, completedAudits, requestOffset: last.request, historyRoot: plainHistory ? sessionDir : undefined, priorAuditRows: priorRows,
      compact: () => compact(desktop, state, sampler.rows, end) })
    const first = sampler.rows[0]
    result.recovery = Boolean(first?.sent && !first.hasPrev && first.sessionHash === sessionHash && result.audits?.[turn - 1]?.pass)
    if (result.complete) {
      await closeDesktop(desktop)
      desktop = undefined
      desktop = await openDesktop(root, desktopEnv)
      await desktop.page.getByText('ULTRA-END', { exact: true }).last().waitFor({ timeout: 45_000 })
      const restored = await send('恢复后只回复 ULTRA-END。', 'ultra-restart', 'restart')
      const followed = restored && await send('用一句文字再确认 ULTRA-END。', 'ultra-restart_followup', 'restart-followup')
      const resumed = sampler.rows.find(row => row.phase === 'ultra-restart')
      const lastText = sampler.rows.find(row => row.phase === 'ultra-restart_followup')
      result.restart = Boolean(followed && resumed && !resumed.hasPrev && lastText?.hasPrev &&
        lastText.replayedOutputKB === 0 && lastText.replayedImageKB === 0)
      result.pass &&= result.recovery && result.restart
      if (result.restart && result.memory) {
        result.memory.reopened = await probeUltraMemory({ root: sessionDir, memory: result.memory, state, rows: sampler.rows, send, restart: true })
        result.pass &&= result.memory.reopened
      }
    }
  } catch (error) {
    state.failure ??= error.message.split('\n')[0].slice(0, 300)
    result = { ...result, pass: false }
  } finally {
    try { await closeDesktop(desktop) }
    catch (error) { state.failure ??= 'Desktop shutdown: ' + error.name }
    await Promise.allSettled([sampler?.close(), site?.close()])
    if (configured) await writeFile(profilePath, profileRaw)
  }
  const rows = sampler?.rows ?? []
  const verdict = { id, group, seed: 0, ...result, blocked: state.blocked, failure: state.failure,
    continuedAt: turn, continuationMethod, sessionHash, budget: budget.snapshot(),
    originalBudget: { requests: 320 - remainingRequests, heldUSD: heldNanos / 1e9, settledCostUSD: spentNanos / 1e9 },
    elapsedMs: prior.elapsedMs + Date.now() - start, sent: prior.sent + rows.filter(row => row.sent).length,
    reachedTokens: Math.max(prior.reachedTokens, ...rows.map(row => row.units?.input ?? 0)),
    verifiedModels: unique([...prior.verifiedModels, ...rows.filter(row => row.usageVerified).map(row => row.actualModel)]) }
  await save(join(out, 'verdict.json'), verdict)
  await save(join(out, 'requests.json'), rows)
  console.log(JSON.stringify({ trial: verdict.id, sent: verdict.sent, recovered: verdict.recovery, pass: verdict.pass, failure: verdict.failure }))
  return verdict
}

async function retryUltraRestart(stages, key) {
  const id = 'ultra-live-B'
  const root = join(run, id)
  const out = join(root, 'resume')
  const home = join(root, 'home')
  const sessionDir = join(home, 'sessions')
  const profilePath = join(home, 'cordis.patch.yml')
  const [prior, rows, pins, files, profileRaw] = await Promise.all([
    readJson(join(root, 'verdict.json')), readJson(join(root, 'requests.json')),
    readJson(join(root, 'pinned.json')), readdir(sessionDir, { recursive: true }), readFile(profilePath),
  ])
  const sent = rows.filter(row => row.sent)
  assert.ok(prior.complete && prior.compaction.committed && prior.artifact &&
    prior.restart == null && /^locator\.fill: Target page, context or browser has been closed/.test(prior.failure) &&
    rows.every(row => !row.phase.startsWith('ultra-restart')) && sent.every(row => row.costUSD != null))
  assert.equal(prior.budget.heldUSD, 0)
  assert.equal(prior.budget.requests, sent.length)
  assert.equal(hash(profileRaw), pins.profile)
  assert.deepEqual(pins.optimizationStages, stages)
  const sessionFiles = files.filter(file => file.endsWith('.jsonl.zstd'))
  assert.equal(sessionFiles.length, 1)
  const sessionId = basename(dirname(sessionFiles[0]))
  assert.match(sessionId, /^session-[0-9a-f-]{36}$/i)
  const sessionHash = hash(sessionId).slice(0, 12)
  assert.ok(sent.every(row => row.sessionHash === sessionHash))
  const remainingUSD = (2_250_000_000 - Math.round(prior.budget.settledCostUSD * 1e9)) / 1e9
  const end = Date.parse(rows[0].time) + 9_000_000
  assert.ok(remainingUSD > 0 && sent.length + 2 <= 320 && Date.now() < end)
  await mkdir(out)
  const budget = makeTrialBudget(remainingUSD, 2, true)
  const state = { id, group: 'B', seed: 0, phase: 'restore', answers: new Map(), hubOptimization: true }
  const start = Date.now()
  const profile = JSON.parse(profileRaw)
  let sampler, desktop, configured, restart = false
  try {
    sampler = await listenSampler(state, { key, budget, global, maxRequests: 2, trialDeadline: end,
      journal: join(out, 'wire.ndjson'), recoveryJournal: join(out, 'unsettled-response.ndjson'),
      requestOffset: rows.at(-1).request, expectedSessionHash: sessionHash, background: true,
      previousResults: rows.flatMap(row => (row.results ?? []).map(item => item.callId).filter(Boolean)) })
    profile.find(row => row.id === 'llm-pi-ai').config.providers.openai.baseURL = sampler.baseURL
    await save(profilePath, profile)
    configured = true
    desktop = await openDesktop(root, {
      DSH_LONG_DESKTOP_EXPERIMENT: '1', DSH_LONG_BEARER: sampler.bearer,
      TEMP: join(root, 'process-temp'), TMP: join(root, 'process-temp'),
      DSH_LONG_SAMPLER_ORIGIN: new URL(sampler.baseURL).origin,
      DSH_TOOL_LIBRARY_DIR: join(root, 'catalog'), DSH_EMBEDDED_HUB: '1',
      DSH_HUB_OPTIMIZATION: stages.join(','), DSH_OPENAI_INCREMENTAL: '1', DSH_BENCHMARK_RETAIN_TOKENS: '17500',
    })
    const conversation = desktop.page.locator('[data-conversation-session="' + sessionId + '"]')
    if (!await conversation.isVisible()) await desktop.page.locator('[data-row-key="session:' + sessionId + '"]').click()
    await conversation.getByText('ULTRA-END', { exact: true }).last().waitFor({ timeout: 45_000 })
    assert.equal(sampler.rows.length, 0)
    const send = (prompt, phase, turn) => waitTurn(desktop, state, sampler.rows, prompt, phase, turn, end)
    const restored = await send('恢复后只回复 ULTRA-END。', 'ultra-restart', 'restart')
    const followed = restored && await send('用一句文字再确认 ULTRA-END。', 'ultra-restart_followup', 'restart-followup')
    const [first, next] = sampler.rows
    restart = Boolean(followed && first?.sessionHash === sessionHash && !first.hasPrev &&
      next?.sessionHash === sessionHash && next.hasPrev && next.replayedOutputKB === 0 && next.replayedImageKB === 0)
  } catch (error) {
    state.failure ??= error.message.split('\n')[0].slice(0, 300)
  } finally {
    try { await closeDesktop(desktop) }
    catch (error) { state.failure ??= 'Desktop shutdown: ' + error.name }
    try { await sampler?.close() }
    finally { if (configured) await writeFile(profilePath, profileRaw) }
  }
  const extra = sampler?.rows ?? []
  const verdict = { ...prior, restart, restartRetried: true, priorRestartFailure: prior.failure,
    failure: state.failure, blocked: state.blocked, elapsedMs: prior.elapsedMs + Date.now() - start,
    budget: budget.snapshot(), originalBudget: prior.budget, sent: sent.length + extra.filter(row => row.sent).length }
  await save(join(out, 'requests.json'), extra)
  await save(join(out, 'verdict.json'), verdict)
  console.log(JSON.stringify({ trial: id, restart, pass: verdict.pass, sent: verdict.sent, failure: verdict.failure }))
  return verdict
}

async function resumeInterruptedTrial() {
  const id = '1-B'
  const root = join(run, id)
  const out = join(root, 'resume')
  const home = join(root, 'home')
  const workspace = join(home, 'documents', 'deepseek-harness', 'default-workspace')
  const sessionDirectory = join(home, 'sessions')
  const profilePath = join(home, 'cordis.patch.yml')
  const [preflight, formal, prior, priorRows, pins, catalog, profileRaw, files] = await Promise.all([
    readJson(join(run, 'preflight.json')), readJson(join(run, 'formal.json')),
    readJson(join(root, 'verdict.json')), readJson(join(root, 'requests.json')),
    readJson(join(root, 'pinned.json')), readJson(join(root, 'catalog', 'mcp-snapshot.json')),
    readFile(profilePath), readdir(sessionDirectory, { recursive: true }),
  ])
  const last = priorRows.at(-1)
  const completedTurns = prior.turns.filter(turn => turn.settled)
  assert.ok(preflight.pass && preflight.verifiedModel === MODEL && formal.uncertain)
  assert.equal(formal.trials.at(-1).id, id)
  assert.ok(last.sent && !last.terminal && last.status === 200 && last.costUSD == null &&
    last.errorType === 'TypeError' && last.phase === 'revision_review')
  assert.equal(priorRows.filter(row => row.sent && row.costUSD == null).length, 1)
  assert.equal(prior.budget.heldUSD, last.reserveUSD)
  assert.equal(completedTurns.length, 5)
  assert.ok(completedTurns.every((item, index) => item.turn === index + 1))
  assert.equal(hash(profileRaw), pins.profile)
  assert.equal(hash(JSON.stringify(original)), pins.library)
  assert.equal(hash(JSON.stringify(skills)), pins.sourceSkills)

  const sessionFiles = files.filter(path => path.endsWith('.jsonl.zstd'))
  assert.equal(sessionFiles.length, 1)
  const sessionId = basename(dirname(sessionFiles[0]))
  assert.match(sessionId, /^session-[0-9a-f-]{36}$/i)
  const sessionHash = hash(sessionId).slice(0, 12)
  assert.equal(sessionHash, last.sessionHash)
  const args = catalog.servers.playwright.args
  const originFlag = args.indexOf('--allowed-origins')
  assert.ok(originFlag >= 0)
  const origin = new URL(args[originFlag + 1])
  assert.ok(origin.protocol === 'http:' && origin.hostname === '127.0.0.1' && origin.port)

  const end = Date.parse(last.time) + last.durationMs - prior.elapsedMs + 7_200_000
  const remainingRequests = 200 - prior.budget.requests
  const nanosUsed = budget => Math.round(1e9 * budget.settledCostUSD) + Math.round(1e9 * budget.heldUSD)
  const wholeUsed = [preflight.budget, ...formal.trials.map(trial => trial.budget)]
    .reduce((total, budget) => total + nanosUsed(budget), 0)
  const remainingUSD = Math.min(750_000_000 - nanosUsed(prior.budget), 5_000_000_000 - wholeUsed) / 1e9
  assert.ok(Date.now() < end && remainingRequests > 0 && remainingUSD >= last.reserveUSD)

  const key = await officialKey()
  await mkdir(out, { recursive: false })
  await Promise.all([
    cp(join(workspace, 'delivery'), join(out, 'delivery-before'), { recursive: true, force: false, errorOnExist: true }),
    cp(join(sessionDirectory, sessionFiles[0]), join(out, 'session-before.jsonl.zstd')),
  ])
  const budget = makeTrialBudget(remainingUSD, remainingRequests)
  const state = { id: '1-B-resume', group: 'B', seed: 1, phase: 'restore', turn: 6, answers: new Map() }
  global.verifiedModel = preflight.verifiedModel
  const profile = JSON.parse(profileRaw.toString('utf8'))
  const provider = profile.find(row => row.id === 'llm-pi-ai').config.providers.openai
  const start = Date.now()
  let site, desktop, sampler, result, configured = false
  try {
    site = await launchSite(workspace, Number(origin.port))
    sampler = await listenSampler(state, { key, budget, global, maxRequests: remainingRequests,
      trialDeadline: end, journal: join(out, 'wire.ndjson'), recoveryJournal: join(out, 'unsettled-response.ndjson'),
      requestOffset: last.request, expectedSessionHash: sessionHash })
    provider.baseURL = sampler.baseURL
    configured = true
    await save(profilePath, profile)
    const temp = join(root, 'process-temp')
    desktop = await openDesktop(root, {
      DSH_LONG_DESKTOP_EXPERIMENT: '1', DSH_LONG_BEARER: sampler.bearer,
      TEMP: temp, TMP: temp, DSH_LONG_SAMPLER_ORIGIN: new URL(sampler.baseURL).origin,
      DSH_TOOL_LIBRARY_DIR: join(root, 'catalog'), DSH_EMBEDDED_HUB: '1',
      DSH_OPENAI_INCREMENTAL: '1', DSH_BENCHMARK_RETAIN_TOKENS: '17500',
    })
    const conversation = desktop.page.locator('[data-conversation-session="' + sessionId + '"]')
    if (!await conversation.isVisible()) {
      await desktop.page.locator('[data-row-key="session:' + sessionId + '"]').click({ timeout: 20_000 })
    }
    await conversation.waitFor({ state: 'visible', timeout: 25_000 })
    const resume = conversation.getByRole('button', { name: 'Continue generating', exact: true })
    await resume.waitFor({ state: 'visible', timeout: 25_000 })
    assert.equal(sampler.rows.length, 0, 'The desktop attempted generation before explicit continuation')
    await save(join(out, 'started.json'), { timeUTC: new Date().toISOString(), sessionHash, lastRequest: last.request,
      phase: last.phase, remainingUSD, remainingRequests, retainedOriginalUSD: prior.budget.heldUSD }, { flag: 'wx' })
    console.log('1-B 的原会话已载入，重试第 6 轮。既有预留 $' + prior.budget.heldUSD.toFixed(6))
    const dispatch = async () => {
      await assertBackground(desktop.app)
      await resume.click({ timeout: 15_000 })
    }
    const send = (prompt, phase, turn) => waitTurn(desktop, state, sampler.rows, prompt, phase, turn, end,
      turn === completedTurns.length + 1 ? dispatch : undefined)
    result = await performProject(desktop, state, sampler.rows, send, site, workspace, join(run, 'expected-1.json'),
      end, budget, completedTurns)
  } catch (error) {
    state.failure ??= error.message.split('\n')[0].slice(0, 300)
    result = { pass: false }
  } finally {
    try { await closeDesktop(desktop) }
    catch (error) { state.failure ??= 'Desktop shutdown: ' + error.name }
    const closed = await Promise.allSettled([sampler?.close(), site?.close()])
    if (closed.some(item => item.status === 'rejected')) state.failure ??= 'Temporary service shutdown failed'
    if (configured) await writeFile(profilePath, profileRaw)
  }
  const rows = sampler?.rows ?? []
  const verdict = { id: state.id, originalTrial: id, group: 'B', seed: 1, ...result,
    failure: state.failure, blocked: state.blocked, elapsedMs: Date.now() - start, sessionHash,
    continuedAt: 6, budget: budget.snapshot(), originalBudget: prior.budget, remainingUSD, remainingRequests,
    sent: rows.filter(row => row.sent).length, reachedTokens: Math.max(0, ...rows.map(row => row.units?.input ?? 0)),
    verifiedModels: unique(rows.filter(row => row.usageVerified).map(row => row.actualModel)) }
  await Promise.all([save(join(out, 'verdict.json'), verdict), save(join(out, 'requests.json'), rows)])
  console.log(JSON.stringify({ trial: verdict.id, pass: verdict.pass, sent: verdict.sent, score: verdict.passed,
    failure: verdict.failure, blocked: verdict.blocked, budget: verdict.budget }))
  return verdict
}

async function checkToolAvailability() {
  const workspace = join(run, 'reference')
  const site = await launchSite(workspace)
  let engine
  const scope = { workspaceRoot: workspace, processKey: 'availability', sessionId: 'availability' }
  try {
    const { snapshot, library } = await isolatedCatalog(join(run, 'availability'), site.url)
    engine = new EmbeddedHubEngine({ snapshotPath: join(library, 'mcp-snapshot.json'), skillsPath: join(library, 'skills.json'),
      tagsPath: join(library, 'tags.json'), stateDirectory: join(run, 'availability', 'mcp-state') })
    const counts = []
    for (const id of allowed) {
      const state = await engine.ensureServerProcess(id, scope)
      const list = await engine.rpc(state, 'tools/list', {}, { timeout: 20_000 })
      assert.deepEqual(list.tools.map(tool => tool.name).sort(), snapshot.servers[id].tools.map(tool => tool.name).sort(), id)
      counts.push({ server: id, tools: list.tools.length })
    }
    const browser = await engine.execute('playwright:browser_navigate', { url: site.url }, { scope })
    assert.ok(!browser?.isError && JSON.stringify(browser.content).includes('交付预览'), 'Local Playwright preview failed')
    const csv = await engine.execute('hub_data:csv.inspect', { src: 'inputs/inventory.csv' }, { scope })
    assert.ok(!csv?.isError && JSON.stringify(csv.content).includes('asset_id'), 'MCP CSV inspection failed')
    return counts
  } finally {
    engine?.closeAll()
    await site.close()
  }
}

async function recallAutoTrial(trial, key, budget) {
  const root = join(run, trial.id)
  const out = join(run, trial.id + '-recall')
  await mkdir(out)
  const home = join(root, 'home')
  const profile = join(home, 'cordis.patch.yml')
  const saved = await readFile(profile, 'utf8')
  const config = JSON.parse(saved)
  const pins = await readJson(join(root, 'pinned.json'))
  const prior = await readJson(join(root, 'requests.json'))
  assert.ok(prior[0]?.sessionHash && pins.contextWindow === 272_000 && pins.outputLimit === 128_000)
  const state = { id: trial.id, group: trial.group, seed: trial.seed, phase: 'boot', turn: 0, answers: new Map(),
    hubOptimization: true }
  const end = Date.now() + 300_000
  let desktop, sampler, result
  try {
    sampler = await listenSampler(state, { key, budget, global, maxRequests: 50 - trial.sent, outputLimit: 128_000,
      reasoningEffort: null, expectedSessionHash: prior[0].sessionHash, requestOffset: prior.length,
      trialDeadline: end, journal: join(out, 'wire.ndjson'), recoveryJournal: join(out, 'unsettled-response.ndjson') })
    config.find(row => row.id === 'llm-pi-ai').config.providers.openai.baseURL = sampler.baseURL
    await save(profile, config)
    desktop = await openDesktop(root, {
      DSH_LONG_BEARER: sampler.bearer, DSH_LONG_SAMPLER_ORIGIN: new URL(sampler.baseURL).origin,
      TEMP: join(root, 'process-temp'), TMP: join(root, 'process-temp'),
      DSH_TOOL_LIBRARY_DIR: join(root, 'catalog'), DSH_EMBEDDED_HUB: '1',
      DSH_HUB_OPTIMIZATION: pins.optimizationStages.join(','), DSH_OPENAI_INCREMENTAL: '1',
    })
    await desktop.page.getByText('QC-ACK', { exact: true }).last().waitFor({ timeout: 45_000 })
    const rows = sampler.rows
    const send = (prompt, phase, turn) => waitTurn(desktop, state, rows, prompt, phase, turn, end)
    result = await probeAutoArchive({ state, rows, send, historyRoot: join(home, 'sessions-jsonl') })
  } catch (error) {
    state.failure ??= error.message.split('\n')[0].slice(0, 260)
  } finally {
    try { await closeDesktop(desktop) }
    finally {
      await sampler?.close()
      await writeFile(profile, saved)
    }
  }
  const rows = sampler?.rows ?? []
  const verdict = { ...result, pass: result?.pass === true, id: trial.id, group: trial.group, failure: state.failure,
    blocked: state.blocked, sent: rows.filter(row => row.sent).length }
  await Promise.all([save(join(out, 'verdict.json'), verdict), save(join(out, 'requests.json'), rows)])
  console.log(JSON.stringify(verdict))
  return verdict
}

if (mode === 'auto-recall') {
  const originalRun = await readJson(join(run, 'auto-run.json'))
  assert.ok(!originalRun.uncertain && originalRun.trials.length === 2 && originalRun.budget.heldUSD === 0 &&
    originalRun.trials.every(trial => trial.automatic?.length === 2 && trial.restart && trial.checks?.every(check => check.pass)))
  const start = await readJson(join(run, 'auto-run-started.json'))
  assert.equal(start.cap, 1)
  assert.equal(start.maxRequests, 100)
  const amount = start.cap - originalRun.budget.settledCostUSD
  const requests = start.maxRequests - originalRun.budget.requests
  assert.ok(amount > 0 && requests > 0 && originalRun.trials.every(trial => trial.sent < 50))
  const key = await officialKey()
  global.verifiedModel = MODEL
  const budget = makeTrialBudget(amount, requests)
  await save(join(run, 'auto-recall-started.json'), { cap: amount, maxRequests: requests }, { flag: 'wx' })
  const trials = []
  for (const trial of originalRun.trials) {
    if (global.uncertain) break
    trials.push(await recallAutoTrial(trial, key, budget))
    await save(join(run, 'auto-recall.json'), { trials, pass: trials.length === 2 && trials.every(item => item.pass),
      budget: budget.snapshot(), uncertain: global.uncertain })
  }
  if (trials.length !== 2 || trials.some(trial => !trial.pass)) process.exitCode = 1
} else if (dailyAuto) {
  const mock = mode === 'auto-local'
  const cap = 1
  const maxRequests = 100
  let key, budget
  if (mock) {
    await mkdir(run, { recursive: true })
    await seedAutoCompaction(run)
  } else {
    const local = await readJson(join(run, 'auto-local.json'))
    assert.ok(local.pass && local.trials.length === 2 && local.trials.every(trial => trial.pass),
      'Both daily-profile trials must pass on the local sampler before paid traffic')
    assert.equal(hash(await readFile(join(run, 'source.mp4'))), local.sourceHash, 'The scored source changed')
    key = await officialKey()
    global.verifiedModel = MODEL
    budget = makeTrialBudget(cap, maxRequests)
    await save(join(run, 'auto-run-started.json'), { started: new Date().toISOString(), cap, maxRequests }, { flag: 'wx' })
  }
  const trials = []
  const tag = Date.now().toString(36)
  const record = mock ? 'auto-local.json' : 'auto-run.json'
  for (const group of ['A', 'B']) {
    if (global.uncertain) break
    const trial = await openTrial({ id: mode + '-' + group + '-' + tag, group, seed: 0, mock, key, budget,
      stages: group === 'A' ? [] : ['retrieval'] })
    trials.push(trial)
    await save(join(run, record), { trials, pass: trials.length === 2 && trials.every(item => item.pass),
      sourceHash: hash(await readFile(join(run, 'source.mp4'))), budget: budget?.snapshot(), uncertain: global.uncertain })
  }
  if (trials.length !== 2 || trials.some(trial => !trial.pass)) process.exitCode = 1
} else if (ultra) {
  const plan = await readJson(join(run, 'ultra-plan.json'))
  assert.equal(plan.model, MODEL)
  assert.deepEqual(plan.stages, optimizationStages)
  for (const file of ['mcp-snapshot.json', 'skills.json', 'tags.json']) {
    assert.equal(hash(await readFile(join(localLibrary, file))), plan.catalogs[file], 'The pressure catalog changed: ' + file)
  }
  const stagesFor = group => group === 'B' ? plan.stages : []
  if (memoryUltra) {
    assert.equal(plan.plainHistory, true)
    assert.equal(plan.hardCapUSD, 2.25)
    assert.ok(Number.isInteger(plan.liveBlockSize) && plan.liveBlockSize >= 39_000 && plan.liveBlockSize <= 95_000)
    const mock = mode === 'ultra-memory-local'
    const resume = mode === 'ultra-memory-resume'
    const localReady = trial => trial?.complete && trial.auditsPassed === plan.batches &&
      trial.reachedTokens >= plan.targetInput && trial.quiet && trial.image && trial.artifact &&
      trial.restart && trial.memory?.archived && trial.memory.reopened
    let key, budget
    if (!mock) {
      const offline = await readJson(join(run, 'ultra-local.json'))
      assert.ok(offline.trials.length === 1 && localReady(offline.trials[0]),
        'The plaintext session must pass local memory and restart checks before paid traffic')
      key = await officialKey()
      global.verifiedModel = MODEL
      if (resume) {
        const started = await readJson(join(run, 'ultra-formal-started.json'))
        const prior = await readJson(join(run, 'ultra-formal.json'))
        assert.ok(started.plainHistory && started.cap === plan.hardCapUSD && started.blockSize === plan.liveBlockSize &&
          prior.trials.length === 1 && prior.uncertain && !prior.complete)
      } else {
        budget = makeTrialBudget(plan.hardCapUSD, 320, true)
        await save(join(run, 'ultra-formal-started.json'), { started: new Date().toISOString(), cap: plan.hardCapUSD,
          blockSize: plan.liveBlockSize, plainHistory: true }, { flag: 'wx' })
      }
    }
    const id = mock ? 'ultra-local-B-' + Date.now().toString(36) : 'ultra-live-B'
    const trial = resume ? await continueUltraTrial({ blockSize: plan.liveBlockSize }, key, plan) :
      await openTrial({ id, group: 'B', seed: 0, mock, key, budget, stages: stagesFor('B'), restart: true,
        plainHistory: true, blockSize: mock ? plan.localBlockSize : plan.liveBlockSize })
    const pass = mock ? localReady(trial) : trial.pass
    const verdictFile = mock ? 'ultra-local.json' : resume ? 'ultra-formal-recovery.json' : 'ultra-formal.json'
    await save(join(run, verdictFile), {
      trials: [trial], complete: trial.complete, pass, uncertain: global.uncertain,
    })
    if (!pass) process.exitCode = 1
  } else if (mode === 'ultra-local') {
    const trials = []
    const tag = Date.now().toString(36)
    for (const group of ['A', 'B']) {
      trials.push(await openTrial({ id: 'ultra-local-' + group + '-' + tag, group, seed: 0, mock: true,
        stages: stagesFor(group), restart: true, blockSize: plan.localBlockSize }))
      await save(join(run, 'ultra-local.json'), { pass: trials.length === 2 && trials.every(trial => trial.pass), trials })
    }
    if (!trials.every(trial => trial.pass)) process.exitCode = 1
  } else {
    const local = await readJson(join(run, 'ultra-local.json'))
    assert.ok(local.pass, 'Both local pressure trials must pass before paid traffic')
    const key = await officialKey()
    if (mode === 'ultra-preflight') {
      await save(join(run, 'ultra-preflight-started.json'), { started: new Date().toISOString(), cap: 0.50 }, { flag: 'wx' })
      const budget = makeTrialBudget(0.50, 16, true)
      const trials = []
      for (const group of ['A', 'B']) {
        if (global.uncertain) break
        trials.push(await openTrial({ id: 'ultra-preflight-' + group, group, seed: 0, key, budget, probeOnly: true,
          stages: stagesFor(group) }))
      }
      const rates = trials.map(trial => trial.calibration?.tokensPerByte)
      const pass = trials.length === 2 && trials.every(trial => trial.pass) && !global.uncertain &&
        rates.every(rate => Number.isFinite(rate) && rate > 0.12 && rate < 0.65)
      const blockSize = pass ? Math.min(95_000, Math.max(39_000,
        Math.ceil(532_000 / (ULTRA_BLOCKS * Math.min(...rates))))) : undefined
      await save(join(run, 'ultra-preflight.json'), { pass, blockSize, trials, budget: budget.snapshot() })
      if (!pass) process.exitCode = 1
    } else {
      const preflight = await readJson(join(run, 'ultra-preflight.json'))
      assert.ok(preflight.pass && Number.isSafeInteger(preflight.blockSize), 'The paid pressure preflight must pass')
      const verified = unique(preflight.trials.flatMap(trial => trial.verifiedModels))
      assert.equal(verified.length, 1)
      global.verifiedModel = verified[0]
      if (mode === 'ultra-restart') {
        const verdict = await retryUltraRestart(stagesFor('B'), key)
        if (!verdict.restart) process.exitCode = 1
      } else if (mode === 'ultra-recover') {
        const prior = await readJson(join(run, 'ultra-formal.json'))
        assert.ok(prior.uncertain && prior.trials.length === 1 && prior.trials[0].id === 'ultra-live-A' &&
          !prior.trials[0].complete)
        await save(join(run, 'ultra-recovery-started.json'), { started: new Date().toISOString(), arms: ['A-resume', 'B'],
          sameBudget: true }, { flag: 'wx' })
        const completed = await Promise.allSettled([
          continueUltraTrial(preflight, key),
          openTrial({ id: 'ultra-live-B', group: 'B', seed: 0, key, budget: makeTrialBudget(2.25, 320, true),
            stages: stagesFor('B'), restart: true, blockSize: preflight.blockSize }),
        ])
        const trials = completed.map((item, i) => item.status === 'fulfilled' ? item.value
          : { id: 'ultra-live-' + ['A', 'B'][i], complete: false, failure: String(item.reason?.message ?? item.reason) })
        await save(join(run, 'ultra-formal-recovery.json'), { trials, complete: trials.every(trial => trial.complete),
          uncertain: global.uncertain })
        if (!trials.every(trial => trial.complete)) process.exitCode = 1
      } else {
        await save(join(run, 'ultra-formal-started.json'), { started: new Date().toISOString(), cap: 4.50,
          order: ['A', 'B'], blockSize: preflight.blockSize }, { flag: 'wx' })
        const trials = []
        for (const group of ['A', 'B']) {
          if (global.uncertain) break
          trials.push(await openTrial({ id: 'ultra-live-' + group, group, seed: 0, key,
            budget: makeTrialBudget(2.25, 320, true), stages: stagesFor(group), restart: true, blockSize: preflight.blockSize }))
          await save(join(run, 'ultra-formal.json'), { complete: trials.length === 2 && trials.every(trial => trial.complete),
            uncertain: global.uncertain, trials })
        }
        if (trials.length !== 2 || trials.some(trial => !trial.complete)) process.exitCode = 1
      }
    }
  }
} else if (mode === 'resume') {
  assert.ok(!optimize, 'Use the original long-run profile to resume this legacy checkpoint')
  const verdict = await resumeInterruptedTrial()
  if (!verdict.pass) process.exitCode = 1
} else if (mode === 'mock') {
  const scoring = await gradeReferences(run, python, chromium)
  const availability = await checkToolAvailability()
  await save(join(run, 'available-tools.json'), availability)
  const engine = new EmbeddedHubEngine({ snapshotPath: join(localLibrary, 'mcp-snapshot.json'),
    tagsPath: join(localLibrary, 'tags.json'), skillsPath: join(localLibrary, 'skills.json') })
  const results = []
  const runId = Date.now().toString(36)
  let optimization
  if (optimize) {
    const cases = await readJson(join(run, 'queries.json'))
    const ranking = evaluateRetrieval(engine, cases)
    await save(join(run, 'retrieval.json'), ranking)
    const daily = Object.fromEntries(await Promise.all(['A', 'B'].map(async group => {
      const sizes = (await readJson(join(run, 'daily-' + group + '.json'))).fixedToolSizes
      assert.equal(sizes.length, 7)
      return [group, { kb: sizes.reduce((sum, tool) => sum + tool.sizeKB, 0), tools: sizes }]
    })))
    const trials = {}
    for (const stage of ['baseline', ...optimizationStages]) {
      const stages = stage === 'baseline' ? [] : [stage]
      const trial = await openTrial({ id: 'mock-' + stage + '-' + runId, group: stages.length ? 'B' : 'A',
        seed: 0, probeOnly: true, mock: true, stages, restart: stage === 'baseline' })
      results.push(trial)
      trials[stage] = { ...trial, rows: await readJson(join(run, trial.id, 'requests.json')) }
      await save(join(run, 'offline-progress.json'), { results })
    }
    const measured = stagesFromTrials(trials, ranking, daily)
    measured.declarations.pass &&= measured.declarations.wire.pass
    const enabled = optimizationStages.filter(stage => measured[stage].pass)
    const combined = await openTrial({ id: 'mock-combined-' + runId, group: 'B', seed: 0, probeOnly: true, mock: true,
      stages: enabled, restart: true })
    results.push(combined)
    optimization = { stages: measured, enabled, combined: combined.pass }
  } else {
    await save(join(run, 'retrieval.json'), retrieval(engine, allowed.length,
      allowed.reduce((total, id) => total + original.servers[id].toolCount, 0)))
    for (const group of ['A', 'B']) results.push(await openTrial({ id: 'mock-' + group + '-' + runId, group, seed: 0, probeOnly: true, mock: true }))
  }
  const pass = optimize ? results[0]?.pass && optimization.combined && optimization.enabled.length > 0 : results.every(trial => trial.pass)
  await save(join(run, 'offline.json'), { pass, scoring, availability, results, model: MODEL, optimization })
  if (!pass) process.exitCode = 1
} else {
  const offline = await readJson(join(run, 'offline.json'))
  assert.ok(offline.pass && offline.model === MODEL, 'Offline gates must pass before live traffic')
  assert.equal(Boolean(offline.optimization), optimize, 'Offline and live comparison profiles differ')
  if (optimize) assert.ok((await readJson(join(run, 'keyless-snapshot.json'))).pass, 'The keyless desktop snapshot must pass')
  const stagesFor = group => optimize && group === 'B' ? offline.optimization.enabled : []
  if (mode === 'preflight') {
    const key = await officialKey()
    await save(join(run, 'preflight-started.json'), { started: new Date().toISOString(), capUSD: 0.50 }, { flag: 'wx' })
    const budget = makeTrialBudget(0.50, 12)
    const trials = []
    for (const group of ['A', 'B']) {
      if (global.uncertain) break
      trials.push(await openTrial({ id: 'preflight-' + group, group, seed: 0, key, budget, probeOnly: true, stages: stagesFor(group) }))
    }
    const modelIds = unique(trials.flatMap(trial => trial.verifiedModels))
    const pass = trials.length === 2 && trials.every(trial => trial.pass) && !global.uncertain && modelIds.length === 1
    await save(join(run, 'preflight.json'), { pass, trials, verifiedModel: modelIds[0], budget: budget.snapshot() })
    if (!pass) process.exitCode = 1
  } else {
    const preflight = await readJson(join(run, 'preflight.json'))
    assert.ok(preflight.pass && preflight.verifiedModel, 'Both real desktop preflights must pass before formal trials')
    global.verifiedModel = preflight.verifiedModel
    const key = await officialKey()
    await save(join(run, 'formal-started.json'), { started: new Date().toISOString(), capUSD: 4.50 }, { flag: 'wx' })
    const trials = []
    for (const [seed, groups] of [[1, ['A', 'B']], [2, ['B', 'A']], [3, ['A', 'B']]]) {
      for (const group of groups) {
        if (global.uncertain) break
        trials.push(await openTrial({ id: String(seed) + '-' + group, group, seed, key,
          budget: makeTrialBudget(0.75, 200), probeOnly: false, stages: stagesFor(group) }))
        await save(join(run, 'formal.json'), { trials, complete: trials.length === 6, uncertain: global.uncertain })
      }
      if (global.uncertain) break
    }
    if (trials.length !== 6) process.exitCode = 1
  }
}
