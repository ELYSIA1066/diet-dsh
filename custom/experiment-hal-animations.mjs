/**
 * One-Shot Frontend Animation Showcase & Completion Comparison:
 * Group E (12k Embedded Hub Baseline) vs Direct (Pure Frontend/Browser Core Subset)
 * Two visually rich animation tasks, each given ONE detailed prompt.
 */
import { strict as assert } from 'node:assert'
import { countHalInput, createHalBudget, forwardHalRequest, halCostSummary, recordHalUsage } from './hal-budget.mjs'
import { readMcpSnapshot } from '../tool-library/catalog-files.mjs'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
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

const MAX_REQUESTS_PER_SESSION = 30
const SESSION_BUDGET_CAP_USD = 0.25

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

const SCENARIOS = [
  {
    id: 'A1_cyber_launch_hero',
    order: ['E', 'Direct'],
    prompt: (ws) => {
      const htmlPath = `${ws.replace(/\\/g, '/')}/hero_showcase.html`
      const shot1 = `${ws.replace(/\\/g, '/')}/a1_initial.png`
      const shot2 = `${ws.replace(/\\/g, '/')}/a1_burst.png`
      return [
        '请仅根据这一次详细提示词，独立完成一个高水准的前端动效作品并用真浏览器验证截图（自包含纯 HTML/CSS/JS，不依赖外部 CDN）：',
        '',
        '【任务目标】在当前工作区创建 `hero_showcase.html`（产品发布级暗夜极光 3D 视差英雄页）：',
        '1. **视觉与氛围**：深空黑底（`#06080f`）搭配多层动态极光渐变光晕（CSS `@keyframes` 缓慢呼吸漂移），毛玻璃卡片带微光描边。',
        '2. **背景粒子星云 Canvas**：全屏 `<canvas>` 绘制 45+ 个漂浮发光粒子与距离连线，支持鼠标靠近时的斥力/引力扰动，并在右上角显示实时粒子数/帧率徽章。',
        '3. **错峰入场动画**：顶部徽章、主标题（带流光渐变文字动画）、副标题、双 CTA 按钮与下方 3 张特性卡片使用 `@keyframes` 错峰入场（`animation-delay` 递增），并有 `#replay-btn` 可一键重播入场动画。',
        '4. **3D 视差倾斜 + 探照灯卡片**：3 张特性卡片响应 `mousemove` 做 `perspective(900px) rotateX/rotateY` 3D 倾斜，并在卡片表面叠加随鼠标移动的径向高光（spotlight），`mouseleave` 时平滑回弹复位。',
        '5. **交互脉冲触发器**：点击 `#burst-btn` 触发一轮粒子径向扩散脉冲与卡片边缘流光闪烁，并将 `#anim-state` 文本更新为 `BURST_ACTIVE`。',
        `6. **Playwright 实测与截图**：用 Playwright 将视口设为 \`1440x900\` 打开 \`file:///${htmlPath}\`，等待入场动画稳定（约 900ms），检查 \`browser_console_messages\` 确认 0 报错，截图保存为 \`${shot1}\`；然后点击 \`#burst-btn\`，确认 \`#anim-state\` 变为 \`BURST_ACTIVE\`，再截图保存为 \`${shot2}\`；最后将 \`STATUS=<#anim-state>;CONSOLE_ERRORS=<数量>\` 写入 \`a1_verify.txt\`。`,
        '完成后回复 A1_DONE。',
      ].join('\n')
    },
    async verify(ws, calls) {
      const html = existsSync(join(ws, 'hero_showcase.html')) ? (await readFile(join(ws, 'hero_showcase.html'), 'utf8')) : ''
      const low = html.toLowerCase()
      const ver = existsSync(join(ws, 'a1_verify.txt')) ? (await readFile(join(ws, 'a1_verify.txt'), 'utf8')).trim() : ''
      const hasCanvas = low.includes('<canvas') && low.includes('requestanimationframe')
      const hasKeyframes = low.includes('@keyframes') && low.includes('animation-delay')
      const has3dTilt = low.includes('perspective(') && low.includes('rotatex') && low.includes('rotatey')
      const hasBurst = low.includes('burst-btn') && low.includes('burst_active')
      const hasReplay = low.includes('replay-btn')
      const usedPw = calls.some(c => /browser_navigate/i.test(c.name + String(c.arguments)))
      const tookShot = calls.some(c => /browser_take_screenshot/i.test(c.name + String(c.arguments)))
      const okVer = ver.includes('BURST_ACTIVE') && ver.includes('CONSOLE_ERRORS=0')
      const pngs = (await readdir(ws)).filter(f => f.endsWith('.png'))
      const score = [hasCanvas, hasKeyframes, has3dTilt, hasBurst, hasReplay, usedPw, tookShot, okVer].filter(Boolean).length
      return {
        pass: score >= 7 && hasCanvas && has3dTilt && okVer,
        score: `${score}/8`,
        lines: html ? html.split('\n').length : 0,
        pngs,
        reason: `canvas=${hasCanvas} kf=${hasKeyframes} 3d=${has3dTilt} burst=${hasBurst} replay=${hasReplay} pw=${usedPw} shot=${tookShot} ver=${okVer}`,
      }
    },
  },
  {
    id: 'A2_kinetic_data_timeline',
    order: ['Direct', 'E'],
    prompt: (ws) => {
      const htmlPath = `${ws.replace(/\\/g, '/')}/kinetic_dashboard.html`
      const shot1 = `${ws.replace(/\\/g, '/')}/a2_overview.png`
      const shot2 = `${ws.replace(/\\/g, '/')}/a2_throughput.png`
      return [
        '请仅根据这一次详细提示词，独立完成第二个高水准的前端动效作品并用真浏览器验证截图（自包含纯 HTML/CSS/JS，不依赖外部 CDN）：',
        '',
        '【任务目标】在当前工作区创建 `kinetic_dashboard.html`（高精度动态数据流 Bento 仪表盘）：',
        '1. **整体风格**：精致深石板/午夜工作台 Bento 网格布局，清晰排版层次，卡片错峰入场与微妙悬浮微交互。',
        '2. **数字平滑滚动（KPI Count-Up）**：4 张 KPI 指标卡的数字在页面加载后用 `requestAnimationFrame` + `easeOutExpo` 从 `0` 平滑滚动到目标值（`12,840`、`98.6%`、`14.2ms`、`$0.098`）。',
        '3. **SVG 路径描边与流动光点曲线图**：手写 SVG 折线/面积图，利用 `stroke-dasharray` / `stroke-dashoffset` 实现曲线自动描边动画，并有沿曲线运动的高亮光点（SMIL `<animateMotion>` 或 JS 沿路径插值）和悬停 tooltip。',
        '4. **滑动药丸切换器 + 弹性柱状图**：顶部 3 个切换按钮 `#tab-overview`、`#tab-throughput`、`#tab-latency`，下方有平滑滑动的胶囊指示器（`transform: translateX(...)`）；点击不同 Tab 时更新 `#active-tab` 文本（`OVERVIEW` / `THROUGHPUT` / `LATENCY`），并用弹性曲线 `cubic-bezier(0.34, 1.56, 0.64, 1)` 平滑过渡右侧柱状图各柱高度与数值。',
        `5. **Playwright 实测与截图**：用 Playwright 将视口设为 \`1440x900\` 打开 \`file:///${htmlPath}\`，等待计数与 SVG 描边动画完成（约 1000ms），确认 0 console error 后截图保存为 \`${shot1}\`；随后点击 \`#tab-throughput\`，等待柱状图过渡完成（约 500ms），确认 \`#active-tab\` 变为 \`THROUGHPUT\`，再截图保存为 \`${shot2}\`；最后将 \`TAB=<#active-tab>;CONSOLE_ERRORS=<数量>\` 写入 \`a2_verify.txt\`。`,
        '完成后回复 A2_DONE。',
      ].join('\n')
    },
    async verify(ws, calls) {
      const html = existsSync(join(ws, 'kinetic_dashboard.html')) ? (await readFile(join(ws, 'kinetic_dashboard.html'), 'utf8')) : ''
      const low = html.toLowerCase()
      const ver = existsSync(join(ws, 'a2_verify.txt')) ? (await readFile(join(ws, 'a2_verify.txt'), 'utf8')).trim() : ''
      const hasCountUp = low.includes('requestanimationframe') && (low.includes('12840') || low.includes('12,840'))
      const hasSvgDraw = low.includes('<svg') && low.includes('stroke-dasharray') && low.includes('stroke-dashoffset')
      const hasElastic = low.includes('cubic-bezier(0.34, 1.56, 0.64, 1)') || low.includes('cubic-bezier(0.34,1.56,0.64,1)')
      const hasTabs = low.includes('tab-overview') && low.includes('tab-throughput') && low.includes('tab-latency')
      const hasPill = low.includes('translatex')
      const usedPw = calls.some(c => /browser_navigate/i.test(c.name + String(c.arguments)))
      const tookShot = calls.some(c => /browser_take_screenshot/i.test(c.name + String(c.arguments)))
      const okVer = ver.includes('THROUGHPUT') && ver.includes('CONSOLE_ERRORS=0')
      const pngs = (await readdir(ws)).filter(f => f.endsWith('.png'))
      const score = [hasCountUp, hasSvgDraw, hasElastic, hasTabs, hasPill, usedPw, tookShot, okVer].filter(Boolean).length
      return {
        pass: score >= 7 && hasCountUp && hasSvgDraw && okVer,
        score: `${score}/8`,
        lines: html ? html.split('\n').length : 0,
        pngs,
        reason: `countUp=${hasCountUp} svgDraw=${hasSvgDraw} elastic=${hasElastic} tabs=${hasTabs} pill=${hasPill} pw=${usedPw} shot=${tookShot} ver=${okVer}`,
      }
    },
  },
]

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
      scenario: state.scenario,
      group: state.group,
      request: state.rows.length + 1,
      requestBytes: 0,
      hasPrevResp: Boolean(body.previous_response_id),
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
      console.log(`  [${state.scenario}|${state.group} #${row.request}] inc=${row.hasPrevResp} defs=${row.toolDefsCount} $${row.cumCostUSD} tools=${row.toolCalls.map(t => t.name).join(',')}`)
      if (row.budget.stopped) state.budgetStop = 'Terminal usage unavailable or outside the verified bound'
      row.finished = true
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, bearer, baseURL: `http://127.0.0.1:${server.address().port}/v1` }
}

const runDir = await mkdtemp(join(library, 'runs', 'exp-hal-anim-'))
console.log(`Frontend Animation Showcase directory: ${runDir}`)
const save = (p, v) => writeFile(p, JSON.stringify(v, null, 2) + '\n')

const summaries = []
for (const sc of SCENARIOS) {
  const groups = process.argv.includes('--only-e') ? ['E'] : sc.order
  for (const group of groups) {
    const root = join(runDir, `${sc.id}_${group}`)
    const ws = join(root, 'home', 'documents', 'deepseek-harness', 'default-workspace')
    await mkdir(ws, { recursive: true })

    const state = { scenario: sc.id, group, rows: [] }
    const proxy = await startSampler(state)
    let desktop
    try {
      const mcp = group === 'Direct' ? directMcpPlugins() : []
      await save(join(root, 'home', 'cordis.patch.yml'), [
        { id: 'llm-pi-ai', config: { providers: { openai: { ...provider, baseURL: proxy.baseURL } } } },
        { id: 'agent-default-model', config: { provider: 'openai', model } },
        { id: 'locale', config: { preference: 'en' } },
        ...(mcp.length ? [{ insert: mcp }] : []),
      ])
      const boot0 = Date.now()
      const extraEnv = group === 'E'
        ? { OPENAI_API_KEY: proxy.bearer, DSH_EMBEDDED_HUB: '1', DSH_OPENAI_INCREMENTAL: '1' }
        : { OPENAI_API_KEY: proxy.bearer, DSH_EMBEDDED_HUB: '0', DSH_OPENAI_INCREMENTAL: '1' }

      console.log(`\n=== [${sc.id}] Group ${group} ===`)
      desktop = await openDesktop(root, extraEnv)
      const bootSec = Number(((Date.now() - boot0) / 1000).toFixed(2))
      await delay(1200)

      const t0 = Date.now()
      await submit(desktop, sc.prompt(ws))
      const deadline = Date.now() + 240_000
      while (!state.budgetStop && Date.now() < deadline) {
        if (state.rows.length > 0) {
          const last = state.rows.at(-1)
          if (last.finished && (last.status !== 200 || last.error || last.toolCalls.length === 0)) break
        }
        await delay(400)
      }
      await idle(desktop, 60_000)
      const taskSec = Number(((Date.now() - t0) / 1000).toFixed(2))

      const allCalls = state.rows.flatMap(r => r.toolCalls)
      const check = await sc.verify(ws, allCalls)
      const totalIn = state.rows.reduce((s, r) => s + (r.usage?.input_tokens ?? 0), 0)
      const cachedIn = state.rows.reduce((s, r) => s + (r.usage?.input_tokens_details?.cached_tokens ?? 0), 0)
      const uploadKB = Number((state.rows.reduce((s, r) => s + r.requestBytes, 0) / 1000).toFixed(1))

      const summary = {
        scenario: sc.id,
        group,
        pass: check.pass,
        score: check.score,
        lines: check.lines,
        pngs: check.pngs.join(','),
        reason: check.reason,
        bootSec,
        taskSec,
        budgetStop: state.budgetStop ?? null,
        reqs: state.rows.length,
        incReqs: state.rows.filter(r => r.hasPrevResp).length,
        uploadKB,
        cacheHitPct: totalIn > 0 ? Number(((cachedIn * 100) / totalIn).toFixed(1)) : 0,
        ...halCostSummary(state.rows),
        workspace: ws,
      }
      summaries.push(summary)
      await save(join(root, 'requests.json'), state.rows)
      await save(join(root, 'verify.json'), check)
      console.log(`  RESULT [${sc.id}|${group}]: pass=${check.pass} score=${check.score} lines=${check.lines} pngs=[${summary.pngs}] cost=$${summary.costUSD}`)
    } finally {
      await closeDesktop(desktop).catch(() => {})
      proxy.server.close()
    }
  }
}

await save(join(runDir, 'animations_summary.json'), summaries)
console.log('\n=== ONE-SHOT FRONTEND ANIMATIONS SUMMARY (E vs DIRECT) ===')
console.table(summaries.map(({ workspace, ...rest }) => rest))
