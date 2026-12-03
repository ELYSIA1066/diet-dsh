/** Tier 2 HAL Matrix (P0 -> P1 -> P2 -> P3) on Group E Baseline (embedded-hub + incremental). */
import { countHalInput, createHalBudget, forwardHalRequest, halCostSummary, recordHalUsage } from './hal-budget.mjs'
import { strict as assert } from 'node:assert'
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
import { openDesktop, submit, idle, closeDesktop, isolatedEnvironment, repository } from './desktop-automation.mjs'

const model = 'gpt-6-luna'
const upstream = 'https://api.openai.com'
const library = join(repository, 'tool-library')
const python = process.env.DSH_LAB_PYTHON || 'python'
const require = createRequire(import.meta.url)
const yaml = require('../apps/desktop/node_modules/js-yaml')

const BUDGET_CAP_USD = 0.40

const sourceHome = join(repository, '.cache/lean-home')
const savedProfile = yaml.load(await readFile(join(sourceHome, 'profiles/desktop/cordis.patch.yml'), 'utf8'))
const selected = savedProfile.find(row => row.id === 'agent-default-model')?.config
const provider = savedProfile.find(row => row.id === 'llm-pi-ai')?.config?.providers?.openai
assert.ok(selected?.model === model && selected.provider === 'openai')
const key = yaml.load(await readFile(join(sourceHome, '.credentials.yaml'), 'utf8'))?.refs?.OPENAI_API_KEY
assert.ok(typeof key === 'string' && /^[\x21-\x7e]+$/.test(key))

const SCENARIOS = [
  {
    id: 'P0_local_tdd',
    async seed(ws) {
      await writeFile(join(ws, 'calc_bug.py'), `def slugify(text: str) -> str:\n    return text.strip().lower().replace(" ", "-")\n\ndef compound(principal: float, rate: float, years: int) -> float:\n    return round(principal * (1 + rate * years), 2)\n`)
      await writeFile(join(ws, 'test_calc.py'), `import unittest\nfrom calc_bug import slugify, compound\n\nclass TestCalc(unittest.TestCase):\n    def test_slug_multi_spaces(self):\n        self.assertEqual(slugify("  Hello   World!  "), "hello-world")\n    def test_slug_underscores(self):\n        self.assertEqual(slugify("foo_bar baz"), "foo-bar-baz")\n    def test_compound(self):\n        self.assertEqual(compound(1000.0, 0.1, 2), 1210.0)\n\nif __name__ == "__main__":\n    unittest.main()\n`)
    },
    prompt: () => '请检查并直接用本地工具修改 calc_bug.py 修复全部 bug（使 test_calc.py 中的 slugify 和复利 compound 3个单测全部能通过），不要做无关外部搜索。完成后回复 P0_DONE。',
    async verify(ws, calls, metrics) {
      let unitOk = false
      try {
        execFileSync(python, ['-m', 'unittest', 'test_calc.py'], { cwd: ws, windowsHide: true, timeout: 15_000 })
        unitOk = true
      } catch {}
      const zeroExternal = metrics.searches === 0 && metrics.extCalls === 0
      return { pass: unitOk && zeroExternal, reason: `unitOk=${unitOk} searches=${metrics.searches} ext=${metrics.extCalls}` }
    },
  },
  {
    id: 'P1_frontend_playwright',
    async seed() {},
    prompt: (ws) => `请完成前端动效与真浏览器验证：1) 在当前工作区生成 motion_card.html，包含 4 张带 CSS @keyframes 错峰入场动画的卡片、一个 #toggle-btn 按钮和 #status 元素（点击 #toggle-btn 后把 #status 文本设为 ANIM_READY_4）；2) 用 Playwright 浏览器工具打开 file:///${ws.replace(/\\/g, '/')}/motion_card.html，点击 #toggle-btn，读取 #status 渲染后的文本写入 p1_dom.txt。完成后回复 P1_DONE。`,
    async verify(ws, calls) {
      const htmlP = join(ws, 'motion_card.html')
      const domP = join(ws, 'p1_dom.txt')
      const html = existsSync(htmlP) ? (await readFile(htmlP, 'utf8')).toLowerCase() : ''
      const dom = existsSync(domP) ? (await readFile(domP, 'utf8')).trim() : ''
      const navIdx = calls.findIndex(c => String(c.arguments).includes('browser_navigate') || c.name.includes('browser_navigate'))
      const clickIdx = calls.findIndex(c => String(c.arguments).includes('browser_click') || c.name.includes('browser_click'))
      const orderOk = navIdx >= 0 && (clickIdx === -1 || navIdx < clickIdx)
      return {
        pass: html.includes('@keyframes') && dom === 'ANIM_READY_4' && orderOk,
        reason: `anim=${html.includes('@keyframes')} dom=${dom} navBeforeClick=${orderOk}`,
      }
    },
  },
  {
    id: 'P2_context7_dbml',
    async seed(ws) {
      await writeFile(join(ws, 'broken.dbml'), 'Table users {\n  id int [pk]\n  email varchar\n  email varchar\n}\nTable orders {\n  id int [pk]\n  user_id int [ref: > missing_accounts.id]\n}\n')
    },
    prompt: () => '请完成：1) 用文档检索工具查询 zod 库的最新官方文档 ID（如 /colinhacks/zod）和 z.object 示例；2) 修复 broken.dbml（去重 email、外键指向 users.id），用数据库建模工具校验通过写入 fixed.dbml 并导出 Mermaid ER 图写入 fixed.mmd；3) 写入简要总结 p2_summary.md（含 zod 库 ID）。完成后回复 P2_DONE。',
    async verify(ws, calls, metrics) {
      const dbml = existsSync(join(ws, 'fixed.dbml')) ? (await readFile(join(ws, 'fixed.dbml'), 'utf8')).toLowerCase() : ''
      const mmd = existsSync(join(ws, 'fixed.mmd')) ? (await readFile(join(ws, 'fixed.mmd'), 'utf8')).toLowerCase() : ''
      const sum = existsSync(join(ws, 'p2_summary.md')) ? (await readFile(join(ws, 'p2_summary.md'), 'utf8')).toLowerCase() : ''
      const usedC7 = calls.some(c => String(c.arguments).includes('context7') || c.name.includes('context7'))
      const okDbml = !dbml.includes('missing_accounts') && (dbml.match(/\bemail\b/g) ?? []).length === 1
      const okMmd = mmd.includes('erdiagram') || mmd.includes('flowchart') || mmd.includes('graph')
      return {
        pass: usedC7 && okDbml && okMmd && sum.includes('zod') && metrics.searches <= 3,
        reason: `c7=${usedC7} dbml=${okDbml} mmd=${okMmd} searches=${metrics.searches}`,
      }
    },
  },
  {
    id: 'P3_charts_humanizer',
    async seed() {},
    prompt: () => '请完成：1) 用可视化图表工具生成一张柱状图（分类 A, B, C；数值 40, 75, 55），把工具返回的 URL 或输出写入 p3_chart.txt；2) 用 humanizer 技能润色这句话：“本项目不仅提升了检索效率，而且显著降低了成本，总费用从 0.13 美元降到了 0.05 美元。”，保留数字 0.13 和 0.05 写入 p3_prose.md。完成后回复 P3_DONE。',
    async verify(ws, calls) {
      const chart = existsSync(join(ws, 'p3_chart.txt')) ? (await readFile(join(ws, 'p3_chart.txt'), 'utf8')).trim() : ''
      const prose = existsSync(join(ws, 'p3_prose.md')) ? (await readFile(join(ws, 'p3_prose.md'), 'utf8')).trim() : ''
      const usedChart = calls.some(c => /antv|echarts/i.test(String(c.arguments) + c.name))
      const usedHumanizer = calls.some(c => /humanizer/i.test(String(c.arguments) + c.name))
      const keepNums = prose.includes('0.13') && prose.includes('0.05')
      return {
        pass: usedChart && usedHumanizer && chart.length > 5 && keepNums,
        reason: `chart=${usedChart} humanizer=${usedHumanizer} nums=${keepNums}`,
      }
    },
  },
]

const runDir = await mkdtemp(join(library, 'runs', 'exp-hal-matrix-'))
console.log(`HAL Matrix directory: ${runDir}`)
const save = (p, v) => writeFile(p, JSON.stringify(v, null, 2) + '\n')

async function startSampler(state, budget) {
  const bearer = `probe-${randomUUID()}`
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || !['/v1/responses', '/v1/chat/completions'].includes(req.url)
      || req.headers.authorization !== `Bearer ${bearer}`) {
      res.writeHead(404).end(); return
    }
    const chunks = []
    for await (const c of req) chunks.push(c)
    let body
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      res.writeHead(400).end()
      return
    }
    if (state.rows.length >= 30) {
      res.writeHead(429).end(JSON.stringify({ error: { message: 'Max 30 requests cap' } }))
      return
    }
    if (body?.model !== model) { res.writeHead(400).end(); return }
    const settle = await budget.reserve(body, req.url)
    if (!settle || state.rows.length >= 30 || res.destroyed) {
      settle?.cancelBeforeSend()
      state.budgetStop = true
      if (!res.destroyed) res.writeHead(403).end()
      return
    }
    const row = {
      scenario: state.scenario,
      request: state.rows.length + 1,
      requestBytes: 0,
      hasPrevResp: Boolean(body.previous_response_id),
      status: 0,
      finished: false,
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
            for (const ch of ev.choices ?? []) {
              row.answer += ch.delta?.content ?? ''
              for (const d of ch.delta?.tool_calls ?? []) {
                const id = `c-${ch.index}-${d.index}`
                const cur = generated.get(id) ?? { name: '', arguments: '' }
                cur.name += d.function?.name ?? ''
                cur.arguments += d.function?.arguments ?? ''
                generated.set(id, cur)
              }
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
      if (budget.snapshot().stopped) state.budgetStop = true
      row.finished = true
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, bearer, baseURL: `http://127.0.0.1:${server.address().port}/v1` }
}

const results = []

const scenariosToRun = process.argv.includes('--only-p1')
  ? SCENARIOS.filter(s => s.id === 'P1_frontend_playwright')
  : SCENARIOS
const budget = createHalBudget({ capUSD: BUDGET_CAP_USD, maxRequests: 30 * scenariosToRun.length, allowChat: true,
  countInput: payload => countHalInput(upstream, key, payload) })
for (const sc of scenariosToRun) {
  if (budget.snapshot().stopped || budget.snapshot().settledCostUSD >= BUDGET_CAP_USD) {
    console.log(`Budget cap $${BUDGET_CAP_USD} reached, stopping early.`)
    break
  }
  const root = join(runDir, sc.id)
  const ws = join(root, 'home', 'documents', 'deepseek-harness', 'default-workspace')
  await mkdir(ws, { recursive: true })
  await sc.seed(ws)

  const state = { scenario: sc.id, rows: [] }
  const proxy = await startSampler(state, budget)
  let desktop
  try {
    await save(join(root, 'home', 'cordis.patch.yml'), [
      { id: 'llm-pi-ai', config: { providers: { openai: { ...provider, baseURL: proxy.baseURL } } } },
      { id: 'agent-default-model', config: { provider: 'openai', model } },
      { id: 'locale', config: { preference: 'en' } },
    ])
    const boot0 = Date.now()
    desktop = await openDesktop(root, {
      OPENAI_API_KEY: proxy.bearer,
      DSH_EMBEDDED_HUB: '1',
      DSH_OPENAI_INCREMENTAL: '1',
    })
    const bootSec = Number(((Date.now() - boot0) / 1000).toFixed(2))
    await delay(1200)

    const t0 = Date.now()
    await submit(desktop, sc.prompt(ws))
    const deadline = Date.now() + 180_000
    while (!state.budgetStop && Date.now() < deadline) {
      if (state.rows.length > 0) {
        const last = state.rows.at(-1)
        if (last.finished && (last.status !== 200 || last.error || last.toolCalls.length === 0)) break
      }
      await delay(300)
    }
    await idle(desktop, 60_000)
    const taskSec = Number(((Date.now() - t0) / 1000).toFixed(2))

    const allCalls = state.rows.flatMap(r => r.toolCalls)
    const searches = allCalls.filter(c => c.name === 'hub_search').length
    const extCalls = allCalls.filter(c => c.name === 'hub_exec' || c.name.startsWith('ext__')).length
    const incReqs = state.rows.filter(r => r.hasPrevResp).length
    const uploadKB = Number((state.rows.reduce((s, r) => s + r.requestBytes, 0) / 1000).toFixed(1))

    let totalIn = 0, cachedIn = 0, totalOut = 0
    for (const r of state.rows) {
      const inp = r.usage?.input_tokens ?? r.usage?.prompt_tokens ?? 0
      const cached = r.usage?.input_tokens_details?.cached_tokens ?? r.usage?.prompt_tokens_details?.cached_tokens ?? 0
      const out = r.usage?.output_tokens ?? r.usage?.completion_tokens ?? 0
      totalIn += inp; cachedIn += cached; totalOut += out
    }
    const cacheHitPct = totalIn > 0 ? Number(((cachedIn * 100) / totalIn).toFixed(1)) : 0
    const check = await sc.verify(ws, allCalls, { searches, extCalls, incReqs })

    const row = {
      scenario: sc.id,
      pass: check.pass,
      reason: check.reason,
      bootSec,
      taskSec,
      reqs: state.rows.length,
      incReqs,
      uploadKB,
      searches,
      extCalls,
      cacheHitPct,
      ...halCostSummary(state.rows),
    }
    results.push(row)
    await save(join(root, 'requests.json'), state.rows)
    console.log(`  [${sc.id}] pass=${check.pass} (${check.reason}) | reqs=${row.reqs} inc=${incReqs} | ${uploadKB}KB | cache=${cacheHitPct}% | $${row.costUSD}`)
  } finally {
    await closeDesktop(desktop).catch(() => {})
    proxy.server.close()
  }
}

const totalCost = results.some(result => result.costUSD === null) ? null : budget.snapshot().settledCostUSD
await save(join(runDir, 'hal_matrix_summary.json'), { cumulativeCost: totalCost, ...budget.snapshot(), results })
console.log('\n=== TIER 2 HAL MATRIX SUMMARY (E BASELINE) ===')
console.table(results)
console.log(`Total Matrix Cost: $${totalCost ?? "unsettled"} (cap: $${BUDGET_CAP_USD})`)
