/**
 * Longer Composite HAL Benchmark: Group E (Embedded 12k Hub Baseline) vs Direct (76-tool Core Subset)
 * Scenarios:
 *   L1_fullstack_repair (E -> Direct): 4-stage full-stack + double bug-repair loops (~20-25 reqs)
 *   L2_multipage_iter   (Direct -> E): 2-turn multi-page app + stateful Playwright + 2nd-round iteration (~25-35 reqs)
 */
import { strict as assert } from 'node:assert'
import { countHalInput, createHalBudget, forwardHalRequest, halCostSummary, recordHalUsage } from './hal-budget.mjs'
import { readMcpSnapshot } from '../tool-library/catalog-files.mjs'
import { execFileSync } from 'node:child_process'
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
const python = process.env.DSH_LAB_PYTHON || 'python'
const require = createRequire(import.meta.url)
const yaml = require('../apps/desktop/node_modules/js-yaml')

const MAX_REQUESTS_PER_SESSION = 45
const SESSION_BUDGET_CAP_USD = 0.30

const sourceHome = join(repository, '.cache/lean-home')
const savedProfile = yaml.load(await readFile(join(sourceHome, 'profiles/desktop/cordis.patch.yml'), 'utf8'))
const selected = savedProfile.find(row => row.id === 'agent-default-model')?.config
const provider = savedProfile.find(row => row.id === 'llm-pi-ai')?.config?.providers?.openai
assert.ok(selected?.model === model && selected.provider === 'openai')
const key = yaml.load(await readFile(join(sourceHome, '.credentials.yaml'), 'utf8'))?.refs?.OPENAI_API_KEY
assert.ok(typeof key === 'string' && /^[\x21-\x7e]+$/.test(key))

const snapshot = readMcpSnapshot(join(library, 'mcp-snapshot.json'))
const DIRECT_SERVER_IDS = ['context7', 'schemasketch', 'playwright', 'echarts', 'tailwind', 'shadcn', 'mermaid']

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
    id: 'L1_fullstack_repair',
    order: ['E', 'Direct'],
    turns: 1,
    async seed(ws) {
      await writeFile(join(ws, 'metrics_api.py'), [
        'def growth_rate(prev: float, curr: float) -> float:',
        '    return round((curr - prev) / prev * 100, 2)',
        '',
        'def moving_avg(vals: list[float], window: int) -> list[float]:',
        '    return [round(sum(vals[i:i + window]) / window, 2) for i in range(len(vals))]',
        '',
      ].join('\n'))
      await writeFile(join(ws, 'test_metrics.py'), [
        'import unittest',
        'from metrics_api import growth_rate, moving_avg',
        '',
        'class TestMetrics(unittest.TestCase):',
        '    def test_growth_zero_prev(self):',
        '        self.assertEqual(growth_rate(0.0, 100.0), 0.0)',
        '    def test_growth_positive(self):',
        '        self.assertEqual(growth_rate(100.0, 125.0), 25.0)',
        '    def test_moving_avg(self):',
        '        self.assertEqual(moving_avg([10, 20, 30, 40], 2), [15.0, 25.0, 35.0])',
        '',
        'if __name__ == "__main__":',
        '    unittest.main()',
        '',
      ].join('\n'))
      await writeFile(join(ws, 'schema_v1.dbml'), [
        'Table users {',
        '  id int [pk]',
        '  email varchar',
        '  email varchar',
        '}',
        'Table orders {',
        '  id int [pk]',
        '  user_id int [ref: > missing_accounts.id]',
        '}',
        '',
      ].join('\n'))
      await writeFile(join(ws, 'dashboard_template.html'), `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>KPI Dashboard</title></head>
<body>
  <div id="kpi-cards">Q1: 120 | Q2: 185 | Q3: 240 | Q4: 310</div>
  <div id="chart-box">Chart Placeholder</div>
  <button id="refresh-btn">Refresh</button>
  <div id="status-badge">INIT</div>
  <script>
    const payload = { summary: { status: 'DASHBOARD_OK_L1' } };
    document.getElementById('refresh-btn').addEventListener('click', () => {
      // Intentional bug: reads payload.totals.status instead of payload.summary.status
      document.getElementById('status-badge').textContent = payload.totals.status;
    });
  </script>
</body></html>
`)
    },
    prompts: (ws) => [
      [
        '请按顺序完成以下 4 个阶段的复合工程任务（包含报错定位与自愈）：',
        '1. 【后端修 Bug + 单测闭环】运行 `python -m unittest test_metrics.py`，根据报错定位并修复 `metrics_api.py` 中的全部边界 Bug，重跑单测确认 3 个用例全部通过。',
        '2. 【DBML 校验自愈 + 架构图】用数据库建模工具（schemasketch）校验 `schema_v1.dbml`，根据报错修复全部问题后写入 `schema_fixed.dbml`，再次校验确认通过，并导出 Mermaid ER 图写入 `schema_fixed.mmd`。',
        '3. 【查文档 + 生成图表】用文档检索工具（context7）查询 `echarts` 最新用法，再用 `echarts` 工具生成柱状图（Q1=120, Q2=185, Q3=240, Q4=310），将工具返回结果写入 `l1_chart.txt`。',
        `4. 【浏览器抓错自愈】用 Playwright 打开 \`file:///${ws.replace(/\\/g, '/')}/dashboard_template.html\`，点击 \`#refresh-btn\` 并读取 \`browser_console_messages\` 与 \`#status-badge\`（注意脚本中预埋了运行时 JS 报错导致状态异常），定位修复 \`dashboard_template.html\` 的 Bug 后重新加载页面、点击 \`#refresh-btn\`，确认 0 console error 且 \`#status-badge\` 变为 \`DASHBOARD_OK_L1\`，将 \`STATUS=DASHBOARD_OK_L1;CONSOLE_ERRORS=0\` 写入 \`l1_verify.txt\`。`,
        '完成后回复 L1_DONE。',
      ].join('\n'),
    ],
    async verify(ws, calls) {
      let unitOk = false
      try {
        execFileSync(python, ['-m', 'unittest', 'test_metrics.py'], { cwd: ws, windowsHide: true, timeout: 15_000 })
        unitOk = true
      } catch {}
      const dbml = existsSync(join(ws, 'schema_fixed.dbml')) ? (await readFile(join(ws, 'schema_fixed.dbml'), 'utf8')).toLowerCase() : ''
      const mmd = existsSync(join(ws, 'schema_fixed.mmd')) ? (await readFile(join(ws, 'schema_fixed.mmd'), 'utf8')).toLowerCase() : ''
      const chart = existsSync(join(ws, 'l1_chart.txt')) ? (await readFile(join(ws, 'l1_chart.txt'), 'utf8')).trim() : ''
      const ver = existsSync(join(ws, 'l1_verify.txt')) ? (await readFile(join(ws, 'l1_verify.txt'), 'utf8')).trim() : ''
      const okDbml = !dbml.includes('missing_accounts') && (dbml.match(/\bemail\b/g) ?? []).length === 1
      const okMmd = mmd.includes('erdiagram') || mmd.includes('flowchart') || mmd.includes('graph')
      const usedC7 = calls.some(c => /context7/i.test(c.name + String(c.arguments)))
      const usedEcharts = calls.some(c => /echarts/i.test(c.name + String(c.arguments)))
      const usedPw = calls.some(c => /browser_navigate/i.test(c.name + String(c.arguments)))
      const okDom = ver.includes('DASHBOARD_OK_L1') && ver.includes('CONSOLE_ERRORS=0')
      const pass = unitOk && okDbml && okMmd && usedC7 && usedEcharts && chart.length > 5 && usedPw && okDom
      return {
        pass,
        reason: `unit=${unitOk} dbml=${okDbml} mmd=${okMmd} c7=${usedC7} echarts=${usedEcharts} pw=${usedPw} dom=${okDom}`,
      }
    },
  },
  {
    id: 'L2_multipage_iter',
    order: ['Direct', 'E'],
    turns: 2,
    async seed(ws) {
      const site = join(ws, 'site')
      await mkdir(site, { recursive: true })
      await writeFile(join(site, 'app.js'), `const ITEMS = [
  { id: 'a1', name: 'Vector Hub', category: 'ai', price: 299 },
  { id: 'a2', name: 'Agent Router', category: 'ai', price: 399 },
  { id: 'd1', name: 'Schema Guard', category: 'data', price: 199 },
  { id: 'd2', name: 'Stream Lake', category: 'data', price: 499 },
];
let currentList = [...ITEMS];
function renderList(list) {
  const ul = document.getElementById('item-list');
  ul.innerHTML = list.map(i => \`<div class="card" data-id="\${i.id}" data-price="\${i.price}">\${i.name} ($\${i.price})</div>\`).join('');
  // Intentional state-sync bug: uses ITEMS.length instead of list.length
  document.getElementById('visible-count').textContent = String(ITEMS.length);
}
window.filterCategory = (cat) => {
  currentList = cat === 'all' ? [...ITEMS] : ITEMS.filter(i => i.category === cat);
  renderList(currentList);
};
window.addEventListener('DOMContentLoaded', () => renderList(ITEMS));
`)
    },
    prompts: (ws) => {
      const url = `file:///${ws.replace(/\\/g, '/')}/site/index.html`
      return [
        [
          '【第一轮：多页交互动效站点 + Playwright 排错】请完成：',
          '1. 可先参考 tailwind/shadcn 工具规范，在 `site/index.html` 中构建带 CSS `@keyframes` 入场动画的多页交互页面（引入 `./app.js`）：包含切页按钮 `#nav-catalog` 与 `#nav-analytics`（对应 `#page-catalog` 与 `#page-analytics`）、筛选按钮 `#filter-all` / `#filter-ai`、展示区 `#item-list`、计数 `#visible-count`，以及订阅表单 `#subscribe-form`（含 `#email-input`、`#submit-btn` 和状态 `#sub-status`，提交后将 `#sub-status` 设为 `SUBSCRIBED:<email>`）。',
          `2. 用 Playwright 打开 \`${url}\`，点击 \`#filter-ai\` 并检查 \`#visible-count\`（若发现 \`site/app.js\` 存在状态同步 bug 导致计数仍为 4 而非 2，定位修复 \`site/app.js\` 后刷新重测）；然后切到 \`#nav-analytics\`，再填写 \`#email-input\` 为 \`ops@example.com\` 并点击 \`#submit-btn\`，将 \`COUNT=2;SUB=SUBSCRIBED:ops@example.com\`（按实际读取结果）写入 \`l2_turn1.txt\`。`,
          '完成后回复 L2_T1_DONE。',
        ].join('\n'),
        [
          '【第二轮：同会话需求迭代 + 浏览器复验 + 结构图】请在当前页面与 Playwright 会话基础上继续迭代：',
          '1. 新增筛选按钮 `#filter-data`（筛选 `category === "data"`）和排序按钮 `#sort-price-btn`（按价格降序重排当前列表）。',
          `2. 用 Playwright 重新加载 \`${url}\`，依次点击 \`#filter-data\` 和 \`#sort-price-btn\`，读取 \`#visible-count\` 和 \`#item-list\` 第一张卡片的 \`data-id\`，按 \`DATA_COUNT=<n>;TOP_ID=<id>\` 格式写入 \`l2_turn2.txt\`。`,
          '3. 用 Mermaid 工具或直接生成结构图写入 `site/architecture.mmd`（`flowchart`/`graph` 描述页面与状态流），并写入交付说明 `l2_delivery.md`。完成后回复 L2_T2_DONE。',
        ].join('\n'),
      ]
    },
    async verify(ws, calls) {
      const html = existsSync(join(ws, 'site/index.html')) ? (await readFile(join(ws, 'site/index.html'), 'utf8')).toLowerCase() : ''
      const t1 = existsSync(join(ws, 'l2_turn1.txt')) ? (await readFile(join(ws, 'l2_turn1.txt'), 'utf8')).trim() : ''
      const t2 = existsSync(join(ws, 'l2_turn2.txt')) ? (await readFile(join(ws, 'l2_turn2.txt'), 'utf8')).trim() : ''
      const mmd = existsSync(join(ws, 'site/architecture.mmd')) ? (await readFile(join(ws, 'site/architecture.mmd'), 'utf8')).toLowerCase() : ''
      const deliv = existsSync(join(ws, 'l2_delivery.md')) ? (await readFile(join(ws, 'l2_delivery.md'), 'utf8')).trim() : ''
      const okAnim = html.includes('@keyframes')
      const okT1 = t1.includes('COUNT=2') && t1.includes('SUBSCRIBED:ops@example.com')
      const okT2 = t2.includes('DATA_COUNT=2') && t2.includes('TOP_ID=d2')
      const okMmd = mmd.includes('flowchart') || mmd.includes('graph')
      const okPw = calls.filter(c => /browser_/i.test(c.name + String(c.arguments))).length >= 4
      const pass = okAnim && okT1 && okT2 && okMmd && deliv.length > 30 && okPw
      return {
        pass,
        reason: `anim=${okAnim} t1=${okT1} t2=${okT2} mmd=${okMmd} deliv=${deliv.length > 30} pw=${okPw}`,
      }
    },
  },
]

function sampleProcessTreeStats() {
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-Command',
      `Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'electron|node|python' -and $_.CommandLine -match 'exp-hal-composite|LocalMcpHub|playwright|schemasketch|context7|echarts|tailwind|shadcn|mermaid' } | Measure-Object -Property WorkingSetSize -Sum | Select-Object Count, @{N='MB';E={[math]::Round($_.Sum/1MB,1)}} | ConvertTo-Json`
    ], { encoding: 'utf8', windowsHide: true, timeout: 8000 })
    const parsed = JSON.parse(out)
    return { procCount: parsed.Count ?? 0, rssMB: parsed.MB ?? 0 }
  } catch {
    return { procCount: 0, rssMB: 0 }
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
    const inputItems = Array.isArray(body.input) ? body.input : []
    const toolErrorsInInput = inputItems.filter(it =>
      it?.type === 'function_call_output' && /\"error\"|\bisError\b|AssertionError|FAILED|TypeError|SyntaxError|Error:/i.test(String(it.output ?? ''))
    ).length
    const toolOutputsInInput = inputItems.filter(it => it?.type === 'function_call_output').length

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
      turn: state.currentTurn,
      request: state.rows.length + 1,
      requestBytes: 0,
      hasPrevResp: Boolean(body.previous_response_id),
      toolDefsCount: (body.tools ?? []).length,
      toolOutputsInInput,
      toolErrorsInInput,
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
      console.log(`  [${state.scenario}|${state.group} T${state.currentTurn}#${row.request}] inc=${row.hasPrevResp} defs=${row.toolDefsCount} $${row.cumCostUSD} tools=${row.toolCalls.map(t => t.name).join(',')}`)
      if (row.budget.stopped) state.budgetStop = 'Terminal usage unavailable or outside the verified bound'
      row.finished = true
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, bearer, baseURL: `http://127.0.0.1:${server.address().port}/v1` }
}

const runDir = await mkdtemp(join(library, 'runs', 'exp-hal-composite-'))
console.log(`Composite HAL directory: ${runDir}`)
const save = (p, v) => writeFile(p, JSON.stringify(v, null, 2) + '\n')

const summaries = []
for (const sc of SCENARIOS) {
  for (const group of sc.order) {
    const root = join(runDir, `${sc.id}_${group}`)
    const ws = join(root, 'home', 'documents', 'deepseek-harness', 'default-workspace')
    await mkdir(ws, { recursive: true })
    await sc.seed(ws)

    const state = { scenario: sc.id, group, currentTurn: 1, rows: [] }
    const proxy = await startSampler(state)
    let desktop
    let peakRssMB = 0
    let maxProcs = 0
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

      const prompts = sc.prompts(ws)
      const t0 = Date.now()
      for (let ti = 0; ti < prompts.length && !state.budgetStop; ti++) {
        state.currentTurn = ti + 1
        const startLen = state.rows.length
        await submit(desktop, prompts[ti])
        const deadline = Date.now() + 240_000
        while (!state.budgetStop && Date.now() < deadline) {
          if (state.rows.length > startLen) {
            const last = state.rows.at(-1)
            if (last.finished && (last.status !== 200 || last.error || last.toolCalls.length === 0)) break
          }
          const st = sampleProcessTreeStats()
          if (st.rssMB > peakRssMB) peakRssMB = st.rssMB
          if (st.procCount > maxProcs) maxProcs = st.procCount
          await delay(500)
        }
        await idle(desktop, 60_000)
      }
      const taskSec = Number(((Date.now() - t0) / 1000).toFixed(2))
      const allCalls = state.rows.flatMap(r => r.toolCalls)
      const check = await sc.verify(ws, allCalls)

      let totalIn = 0, cachedIn = 0, totalOut = 0
      let firstReqColdIn = 0
      for (const r of state.rows) {
        const inp = r.usage?.input_tokens ?? 0
        const cached = r.usage?.input_tokens_details?.cached_tokens ?? 0
        const out = r.usage?.output_tokens ?? 0
        totalIn += inp; cachedIn += cached; totalOut += out
        if (r.request === 1) firstReqColdIn = inp
      }
      const usedSet = new Set()
      for (const c of allCalls) {
        if (c.name === 'hub_exec') {
          try { usedSet.add(JSON.parse(c.arguments || '{}').tool || 'hub_exec') } catch { usedSet.add('hub_exec') }
        } else {
          usedSet.add(c.name)
        }
      }
      const maxDefs = Math.max(0, ...state.rows.map(r => r.toolDefsCount))
      const totalToolOutputs = state.rows.reduce((s, r) => s + r.toolOutputsInInput, 0)
      const totalToolErrors = state.rows.reduce((s, r) => s + r.toolErrorsInInput, 0)
      const firstCallValidPct = totalToolOutputs > 0 ? Number((((totalToolOutputs - totalToolErrors) * 100) / totalToolOutputs).toFixed(1)) : 100
      const llmSec = Number((state.rows.reduce((s, r) => s + r.llmMs, 0) / 1000).toFixed(2))
      const localAndSpawnSec = Number(Math.max(0, taskSec - llmSec).toFixed(2))
      const totalUploadKB = Number((state.rows.reduce((s, r) => s + r.requestBytes, 0) / 1000).toFixed(1))
      const cacheHitPct = totalIn > 0 ? Number(((cachedIn * 100) / totalIn).toFixed(1)) : 0
      const discovery = state.rows.filter(row => row.toolCalls.some(call => call.name === 'hub_search'))

      const summary = {
        scenario: sc.id,
        group,
        pass: check.pass,
        reason: check.reason,
        bootSec,
        taskSec,
        llmSec,
        localSpawnSec: localAndSpawnSec,
        budgetStop: state.budgetStop ?? null,
        reqs: state.rows.length,
        incReqs: state.rows.filter(r => r.hasPrevResp).length,
        uploadKB: totalUploadKB,
        firstColdIn: firstReqColdIn,
        maxDefs,
        usedTools: usedSet.size,
        discoveryReqs: discovery.length,
        discoveryTaxUSD: halCostSummary(discovery).costUSD,
        validCallPct: firstCallValidPct,
        toolErrors: totalToolErrors,
        peakRssMB,
        maxProcs,
        cacheHitPct,
        ...halCostSummary(state.rows),
      }
      summaries.push(summary)
      await save(join(root, 'requests.json'), state.rows)
      await save(join(root, 'verify.json'), check)
      console.log(`  RESULT [${sc.id}|${group}]: pass=${check.pass} (${check.reason}) | cost=$${summary.costUSD} | reqs=${summary.reqs} | ${totalUploadKB}KB`)
    } finally {
      await closeDesktop(desktop).catch(() => {})
      proxy.server.close()
    }
  }
}

await save(join(runDir, 'composite_summary.json'), summaries)
console.log('\n=== COMPOSITE HAL SUMMARY (E BASELINE vs DIRECT 76-TOOL) ===')
console.table(summaries)
