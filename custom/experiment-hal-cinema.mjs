/**
 * Long-Horizon Max-Reasoning Complex Animation Benchmark:
 * Group E (12k Embedded Hub Baseline) vs Direct (Pure Core MCP Subset)
 * Single ultra-detailed prompt: 24-second 4-Act WebGL2 Shader + Physics/Boids + Kinetic Type + Web Audio Cinema Engine.
 */
import { strict as assert } from 'node:assert'
import { countHalInput, createHalBudget, forwardHalRequest, halCostSummary, recordHalUsage } from './hal-budget.mjs'
import { readMcpSnapshot } from '../tool-library/catalog-files.mjs'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { openDesktop, submit, idle, closeDesktop, repository } from './desktop-automation.mjs'

const model = 'gpt-6-luna'
const upstream = 'https://api.openai.com'
const library = join(repository, 'tool-library')
const require = createRequire(import.meta.url)
const yaml = require('../apps/desktop/node_modules/js-yaml')

const MAX_REQUESTS_PER_SESSION = 120
const SESSION_BUDGET_CAP_USD = 5.00

const sourceHome = join(repository, '.cache/lean-home')
const savedProfile = yaml.load(await readFile(join(sourceHome, 'profiles/desktop/cordis.patch.yml'), 'utf8'))
const selected = savedProfile.find(row => row.id === 'agent-default-model')?.config
const provider = savedProfile.find(row => row.id === 'llm-pi-ai')?.config?.providers?.openai
assert.ok(selected?.model === model && selected.provider === 'openai')
const key = yaml.load(await readFile(join(sourceHome, '.credentials.yaml'), 'utf8'))?.refs?.OPENAI_API_KEY
assert.ok(typeof key === 'string' && /^[\x21-\x7e]+$/.test(key))

const snapshot = readMcpSnapshot(join(library, 'mcp-snapshot.json'))
const DIRECT_SERVER_IDS = ['context7', 'playwright', 'tailwind', 'shadcn', 'echarts']

function directMcpPlugins() {
  return DIRECT_SERVER_IDS.map((name) => {
    const val = snapshot.servers[name]
    assert.ok(val?.command, `Configure ${name} in local-mcps.local.json`)
    return {
      id: `exp-direct-${name}`,
      name: '@deepseek-ai/dsh-mcp-client',
      config: {
        serverName: name,
        transport: 'stdio',
        command: val.command,
        args: val.args,
        env: val.env ?? {},
        toolLoading: 'eager',
        failOnStartupError: true,
        startupTimeoutMs: 60_000,
        toolCallTimeoutMs: 90_000,
      },
    }
  })
}

function makeCinemaPrompt(ws) {
  const htmlPath = `${ws.replace(/\\/g, '/')}/cinema_engine.html`
  return [
    '这是一个长程极限工程任务。请只根据这一次超长详细提示词，从零设计、编码、调试并真浏览器全幕验证一个【24 秒四幕式实时程序化视听动画引擎】（`cinema_engine.html`，纯自包含 HTML5/WebGL2/Canvas2D/SVG/WebAudio，零外部 CDN 依赖，不是普通网页宣传页，而是电影级实时动态图形与物理/着色器短片）：',
    '',
    '### 一、视觉美学与双层画布架构',
    '- **全屏电影画布（`1440×900` 自适应高分屏 `devicePixelRatio`）**：',
    '  1. 底层 `<canvas id="gl-canvas">`：**WebGL2 GLSL ES 3.00 实时片元着色器**（含显式编译检查，绝不允许静默 shader 编译报错；若 WebGL2 不可用才降级）。实现基于 Raymarching / SDF 的动态能量核心（球体与环面平滑并集 `smin`）、域扭曲 fBm 星云背景、Fresnel 边缘发光、随时间与幕次平滑插值的色彩分级与暗角胶片颗粒。',
    '  2. 上层 `<canvas id="fx-canvas">`：**60fps Canvas2D 物理与粒子编排层**（叠加合成 `lighter` / `screen`），以及矢量 SVG HUD 准星与动态排版层。',
    '',
    '### 二、四幕精确时间轴编排（总时长 `24.0s`，支持无缝循环与任意时刻 `seek(t)` 确定性定位）',
    '- **第一幕 `0.0s – 6.0s`【Act I · Genesis Singularity】**：',
    '  - WebGL2 SDF 能量奇点从微光脉动膨胀，周围伴随 3D 透视投影星场与多环轨道线框（自定义 3D 旋转矩阵 + 深度缩放），镜头缓慢推近。',
    '- **第二幕 `6.0s – 12.0s`【Act II · Kinetic Swarm & Ribbons】**：',
    '  - 激活 350+ 个自主 Boids / 弹簧阻尼物理粒子（含速度拖尾轨迹、周期性漩涡引力场、以及多条贝塞尔能量丝带），在画布中高速交织流动；鼠标移动可实时施加斥力/引力扰动。',
    '- **第三幕 `12.0s – 18.0s`【Act III · Kinetic Typography & Beat Pulse】**：',
    '  - 几何遮罩转场切入高张力动态排版（`SOLARIS // ENGINE`、`PROCEDURAL MOTION`、`60FPS REALTIME`），每个字母带弹簧缓动错峰入场、节拍脉冲触发轻微色差分离（chromatic split）与 SVG `stroke-dashoffset` 描边准星，同时底部联动 24 根音频响应频谱柱。',
    '- **第四幕 `18.0s – 24.0s`【Act IV · Torus Knot Convergence Finale】**：',
    '  - 1,000+ 粒子从散落态通过缓动插值汇聚成旋转的 3D 参数化环面结（Torus Knot，带 Z-depth 排序与辉光连接），最终定格于高精度主标题落版并平滑淡入循环起点。',
    '',
    '### 三、Web Audio 程序化合成器 & 导演级控制台',
    '- **Web Audio API 合成器**：内置低音 Drone 振荡器 + 滤波扫频 + 节拍琶音（点击 `#audio-btn` 解锁播放；静音或无头浏览器环境下由确定性节拍时钟驱动频谱动画，绝不抛异常）。',
    '- **底部悬浮导演控制台**（紧凑不遮挡主体）：Play/Pause（`#play-pause-btn`）、时间轴拖拽条（`#timeline-scrubber`，`0.0–24.0`）、四幕直达按钮（`#act-1`、`#act-2`、`#act-3`、`#act-4`）、音频开关（`#audio-btn`）、以及实时状态读数（`#hud-time`、`#hud-act`、`#hud-fps`）。',
    '- **确定性测试接口**：在 `window.__CINEMA__` 暴露 `seek(seconds)` 和 `getState()`（返回 `{ time, act, fps, glOk, shaderErrors, particleCount }`），确保从 `0s` 到 `24s` 任意时刻都能立刻渲染出对应画面。',
    '',
    '### 四、Playwright 真浏览器全幕自验与打磨闭环（必须严格执行）',
    `1. 用 Playwright 以 \`1440×900\` 打开 \`file:///${htmlPath}\`。`,
    '2. 检查 `browser_console_messages` 确认 0 个 JS/WebGL 报错，并调用 `browser_evaluate` 检查 `window.__CINEMA__.getState()`（确认 `glOk === true` 且 `shaderErrors === 0`）。',
    '3. 依次点击 `#act-1` / `seek(2.5)`、`#act-2` / `seek(8.5)`、`#act-3` / `seek(14.5)`、`#act-4` / `seek(21.0)`，在每一幕用 `browser_evaluate` 抽样验证画布非空白、状态切换正确，并分别截取 4 张截图 `act1.png`、`act2.png`、`act3.png`、`act4.png`。',
    '4. 如发现任何着色器报错、控制台报错、画面空白或布局遮挡，必须修改 `cinema_engine.html` 并重新验证通过。',
    '5. 最终将 `ACTS_VERIFIED=4;CONSOLE_ERRORS=0;SHADER_ERRORS=0` 写入 `cinema_verify.txt`，完成后回复 `CINEMA_DONE`。',
  ].join('\n')
}

async function verifyCinema(ws, calls) {
  const htmlP = join(ws, 'cinema_engine.html')
  const html = existsSync(htmlP) ? (await readFile(htmlP, 'utf8')) : ''
  const low = html.toLowerCase()
  const ver = existsSync(join(ws, 'cinema_verify.txt')) ? (await readFile(join(ws, 'cinema_verify.txt'), 'utf8')).trim() : ''
  const hasGl2 = low.includes('webgl2') && low.includes('gl_fragcolor') || (low.includes('webgl2') && low.includes('out vec4'))
  const hasSdf = low.includes('raymarch') || low.includes('smin') || low.includes('sd')
  const hasBoids = low.includes('boids') || low.includes('swarm') || low.includes('verlet')
  const hasAudio = low.includes('audiocontext')
  const hasTorus = low.includes('torus') || low.includes('knot')
  const hasSeek = low.includes('__cinema__') && low.includes('seek')
  const usedPw = calls.some(c => /browser_navigate/i.test(c.name + String(c.arguments)))
  const okVer = ver.includes('ACTS_VERIFIED=4') && ver.includes('CONSOLE_ERRORS=0')
  const score = [hasGl2, hasSdf, hasBoids, hasAudio, hasTorus, hasSeek, usedPw, okVer].filter(Boolean).length
  return {
    pass: score >= 7 && hasGl2 && hasSeek && okVer,
    score: `${score}/8`,
    lines: html ? html.split('\n').length : 0,
    bytes: html.length,
    reason: `gl2=${hasGl2} sdf=${hasSdf} boids=${hasBoids} audio=${hasAudio} torus=${hasTorus} seek=${hasSeek} pw=${usedPw} ver=${okVer}`,
  }
}

async function startSampler(state) {
  const budget = createHalBudget({
    capUSD: SESSION_BUDGET_CAP_USD, maxRequests: MAX_REQUESTS_PER_SESSION,
    countInput: payload => countHalInput(upstream, key, payload),
  })
  const bearer = `probe-${randomUUID()}`
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || !['/v1/responses', '/v1/chat/completions'].includes(req.url)
      || req.headers.authorization !== `Bearer ${bearer}`) {
      res.writeHead(404).end(); return
    }
    const chunks = []
    let body
    try {
      for await (const chunk of req) chunks.push(chunk)
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    }
    catch (error) {
      if (res.destroyed) return
      if (!(error instanceof Error)) throw error
      res.writeHead(400).end()
      return
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.writeHead(400).end()
      return
    }
    if (req.url === '/v1/responses') {
      body.reasoning = { ...(body.reasoning ?? {}), effort: 'xhigh' }
    }
    const tReq0 = Date.now()
    if (state.budgetStop) { res.writeHead(403).end(); return }
    const settle = await budget.reserve(body, req.url)
    if (!settle) {
      state.budgetStop = 'Request budget or verified input bound unavailable'
      res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({
        error: { message: 'Request budget or verified input bound unavailable' },
      }))
      return
    }
    if (res.destroyed || state.budgetStop) {
      settle.cancelBeforeSend()
      if (!res.destroyed) res.writeHead(403).end()
      return
    }
    const row = {
      group: state.group,
      request: state.rows.length + 1,
      requestBytes: 0,
      hasPrevResp: Boolean(body.previous_response_id),
      reasoningEffort: body.reasoning?.effort ?? null,
      toolDefsCount: (body.tools ?? []).length,
      status: 0,
      finished: false,
      llmMs: 0,
      usage: null,
      toolCalls: [],
      answer: '',
    }
    state.rows.push(row)
    try {
      const response = await forwardHalRequest(`${upstream}${req.url}`, key, body, row)
      row.status = response.status
      res.writeHead(response.status, { 'content-type': response.headers.get('content-type') || 'text/event-stream' })
      if (!response.ok) {
        const errTxt = await response.text()
        row.error = errTxt.slice(0, 300)
        res.end(errTxt)
        return
      }
      const decoder = new TextDecoder()
      let pending = ''
      const generated = new Map()
      const tap = new Transform({
        transform(chunk, _enc, next) {
          pending += decoder.decode(chunk, { stream: true })
          const lines = pending.split('\n')
          pending = lines.pop()
          for (const line of lines) {
            if (!line.startsWith('data:') || line.slice(5).trim() === '[DONE]') continue
            let ev; try { ev = JSON.parse(line.slice(5)) } catch { continue }
            if (ev.type === 'response.output_text.delta') row.answer += ev.delta ?? ''
            if (ev.type === 'response.output_item.done' && ev.item?.type === 'function_call') {
              generated.set(ev.item.call_id, { name: ev.item.name, arguments: ev.item.arguments })
            }
            recordHalUsage(row, ev, req.url)
          }
          next(null, chunk)
        },
      })
      await pipeline(Readable.fromWeb(response.body), tap, res)
      row.toolCalls = [...generated.values()]
    } catch (e) {
      row.error = String(e.message).replaceAll(key, '[redacted]')
      if (!res.headersSent) res.writeHead(502)
      res.end()
    } finally {
      row.costUSD = settle(row.usageVerified ? row.usage : undefined, row.responseId)
      row.budget = budget.snapshot()
      row.cumCostUSD = row.budget.settledCostUSD
      row.llmMs = Date.now() - tReq0
      console.log(`  [Cinema|${state.group} #${row.request}] effort=${row.reasoningEffort} inc=${row.hasPrevResp} out=${row.usage?.output_tokens ?? "?"} $${row.cumCostUSD} tools=${row.toolCalls.map(t => t.name).join(',')}`)
      if (row.budget.stopped) state.budgetStop = 'Terminal usage unavailable or outside the verified bound'
      row.finished = true
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, bearer, baseURL: `http://127.0.0.1:${server.address().port}/v1` }
}

const runDir = await mkdtemp(join(library, 'runs', 'exp-hal-cinema-'))
console.log(`Max-Reasoning Cinema Benchmark directory: ${runDir}`)
const save = (p, v) => writeFile(p, JSON.stringify(v, null, 2) + '\n')

const summaries = []
const groups = process.argv.includes('--only-e') ? ['E'] : ['E', 'Direct']
for (const group of groups) {
  const root = join(runDir, group)
  const ws = join(root, 'home', 'documents', 'deepseek-harness', 'default-workspace')
  await mkdir(ws, { recursive: true })

  const state = { group, rows: [] }
  const proxy = await startSampler(state)
  let desktop
  try {
    const mcp = group === 'Direct' ? directMcpPlugins() : []
    await save(join(root, 'home', 'cordis.patch.yml'), [
      { id: 'llm-pi-ai', config: { providers: { openai: { ...provider, baseURL: proxy.baseURL, reasoning: 'xhigh' } } } },
      { id: 'agent-default-model', config: { provider: 'openai', model, reasoningEffort: 'xhigh' } },
      { id: 'locale', config: { preference: 'en' } },
      ...(mcp.length ? [{ insert: mcp }] : []),
    ])
    const boot0 = Date.now()
    const extraEnv = group === 'E'
      ? { OPENAI_API_KEY: proxy.bearer, DSH_EMBEDDED_HUB: '1', DSH_OPENAI_INCREMENTAL: '1' }
      : { OPENAI_API_KEY: proxy.bearer, DSH_EMBEDDED_HUB: '0', DSH_OPENAI_INCREMENTAL: '1' }

    console.log(`\n=== [Cinema Engine | xhigh reasoning] Group ${group} ===`)
    desktop = await openDesktop(root, extraEnv)
    const bootSec = Number(((Date.now() - boot0) / 1000).toFixed(2))
    await delay(1200)

    const t0 = Date.now()
    await submit(desktop, makeCinemaPrompt(ws))
    const deadline = Date.now() + 600_000
    while (!state.budgetStop && Date.now() < deadline) {
      if (state.rows.length > 0) {
        const last = state.rows.at(-1)
        if (last.finished && (last.status !== 200 || last.error || last.toolCalls.length === 0)) break
      }
      await delay(500)
    }
    await idle(desktop, 60_000)
    const taskSec = Number(((Date.now() - t0) / 1000).toFixed(2))

    const allCalls = state.rows.flatMap(r => r.toolCalls)
    const check = await verifyCinema(ws, allCalls)
    const totalIn = state.rows.reduce((s, r) => s + (r.usage?.input_tokens ?? 0), 0)
    const cachedIn = state.rows.reduce((s, r) => s + (r.usage?.input_tokens_details?.cached_tokens ?? 0), 0)
    const totalOut = state.rows.reduce((s, r) => s + (r.usage?.output_tokens ?? 0), 0)
    const reasonTok = state.rows.reduce((s, r) => s + (r.usage?.output_tokens_details?.reasoning_tokens ?? 0), 0)
    const uploadKB = Number((state.rows.reduce((s, r) => s + r.requestBytes, 0) / 1000).toFixed(1))

    const summary = {
      group,
      pass: check.pass,
      score: check.score,
      lines: check.lines,
      bytes: check.bytes,
      reason: check.reason,
      bootSec,
      taskSec,
      budgetStop: state.budgetStop ?? null,
      reqs: state.rows.length,
      incReqs: state.rows.filter(r => r.hasPrevResp).length,
      uploadKB,
      totalOut,
      reasonTok,
      cacheHitPct: totalIn > 0 ? Number(((cachedIn * 100) / totalIn).toFixed(1)) : 0,
      ...halCostSummary(state.rows),
    }
    summaries.push(summary)
    await save(join(root, 'requests.json'), state.rows)
    await save(join(root, 'verify.json'), check)
    console.log(`  RESULT [${group}]: pass=${check.pass} score=${check.score} lines=${check.lines} bytes=${check.bytes} cost=$${summary.costUSD}`)
  } finally {
    await closeDesktop(desktop).catch(() => {})
    proxy.server.close()
  }
}

await save(join(runDir, 'cinema_summary.json'), summaries)
console.log('\n=== MAX-REASONING CINEMA BENCHMARK SUMMARY (E vs DIRECT) ===')
console.table(summaries)
