/** Long-horizon 5-stage HAL comparison:
 *  B: External local_mcp_hub stdio MCP (BM25F + ToolGraph)
 *  E: Embedded DSH Cordis plugin (zero-spawn cold start, flat ext__* mounting, native short-circuit, lazy spawn)
 */
import { halEstimateUSD, forwardHalRequest, halCostSummary, recordHalUsage } from './hal-budget.mjs'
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

const MAX_REQUESTS = 40

const sourceHome = join(repository, '.cache/lean-home')
const savedProfile = yaml.load(await readFile(join(sourceHome, 'profiles/desktop/cordis.patch.yml'), 'utf8'))
const selected = savedProfile.find(row => row.id === 'agent-default-model')?.config
const provider = savedProfile.find(row => row.id === 'llm-pi-ai')?.config?.providers?.openai
assert.ok(selected?.model === model && selected.provider === 'openai', 'Desktop profile must use gpt-6-luna on openai')
const key = yaml.load(await readFile(join(sourceHome, '.credentials.yaml'), 'utf8'))?.refs?.OPENAI_API_KEY
assert.ok(typeof key === 'string' && /^[\x21-\x7e]+$/.test(key), 'OPENAI_API_KEY unavailable')

async function seedWorkspace(ws) {
  await mkdir(ws, { recursive: true })
  await writeFile(join(ws, 'calc_bug.py'), `def slugify(text: str) -> str:\n    return text.strip().lower().replace(" ", "-")\n\ndef compound(principal: float, rate: float, years: int) -> float:\n    return round(principal * (1 + rate * years), 2)\n`)
  await writeFile(join(ws, 'test_calc.py'), `import unittest\nfrom calc_bug import slugify, compound\n\nclass TestCalc(unittest.TestCase):\n    def test_slug_multi_spaces(self):\n        self.assertEqual(slugify("  Hello   World!  "), "hello-world")\n    def test_slug_underscores(self):\n        self.assertEqual(slugify("foo_bar baz"), "foo-bar-baz")\n    def test_compound(self):\n        self.assertEqual(compound(1000.0, 0.1, 2), 1210.0)\n\nif __name__ == "__main__":\n    unittest.main()\n`)
  await writeFile(join(ws, 'broken.dbml'), [
    'Table users {',
    '  id int [pk]',
    '  email varchar',
    '  email varchar',
    '}',
    'Table orders {',
    '  id int [pk]',
    '  user_id int [ref: > missing_accounts.id]',
    '}',
  ].join('\n') + '\n')
  await writeFile(join(ws, 'app.html'), `<!DOCTYPE html>
<html><body>
  <button id="reveal-btn" onclick="setTimeout(() => { document.getElementById('result').textContent = ['DOM','VERIFIED','9482'].join('-'); }, 80)">Reveal</button>
  <div id="result">pending</div>
</body></html>\n`)
}

function makePrompt(ws) {
  const url = `file:///${ws.replace(/\\/g, '/')}/app.html`
  return [
    '请按顺序完成以下 5 个阶段的复合工程任务：',
    '1. 【本地修 Bug】修复 calc_bug.py 中的 bug，运行 python -m unittest test_calc.py 确认 3 个测试全部通过。',
    '2. 【查最新文档】使用文档检索工具查询 zustand 库的最新官方文档，拿到库 ID（如 /pmndrs/zustand）和 create() 用法示例。',
    '3. 【DBML 校验与出图】修复 broken.dbml 中的错误（去重 email、将外键指向 users.id），用数据库建模工具校验通过后写入 fixed.dbml，并导出 Mermaid ER 图写入 fixed.mmd。',
    `4. 【浏览器实测】用浏览器工具打开 ${url}，点击 #reveal-btn 按钮，读取 #result 动态渲染出的文本写入 dom_token.txt。`,
    '5. 【总结报告】将上述 4 步的结果（单测通过数、zustand 库 ID、DBML 校验结论、DOM token）汇总写入 final_report.md，完成后回复 HAL_LONG_DONE。',
  ].join('\n')
}

async function verifyStages(ws, allCalls) {
  const stages = {}
  // S1: unittest
  try {
    execFileSync(python, ['-m', 'unittest', 'test_calc.py'], { cwd: ws, windowsHide: true, timeout: 15_000 })
    stages.S1_bugfix = true
  } catch { stages.S1_bugfix = false }

  // S2: context7 used + zustand mentioned in final_report
  const usedC7 = allCalls.some(c => c.name.includes('context7') || String(c.arguments).includes('context7'))
  const repTxt = existsSync(join(ws, 'final_report.md')) ? (await readFile(join(ws, 'final_report.md'), 'utf8')).toLowerCase() : ''
  stages.S2_context7 = usedC7 && repTxt.includes('zustand')

  // S3: fixed.dbml + fixed.mmd
  const dbml = existsSync(join(ws, 'fixed.dbml')) ? (await readFile(join(ws, 'fixed.dbml'), 'utf8')).toLowerCase() : ''
  const mmd = existsSync(join(ws, 'fixed.mmd')) ? (await readFile(join(ws, 'fixed.mmd'), 'utf8')).toLowerCase() : ''
  const emailCnt = (dbml.match(/\bemail\b/g) ?? []).length
  stages.S3_dbml = !dbml.includes('missing_accounts') && emailCnt === 1 && (mmd.includes('erdiagram') || mmd.includes('flowchart') || mmd.includes('graph'))

  // S4: dom_token.txt
  const dom = existsSync(join(ws, 'dom_token.txt')) ? (await readFile(join(ws, 'dom_token.txt'), 'utf8')).trim() : ''
  stages.S4_playwright = dom === 'DOM-VERIFIED-9482'

  // S5: final_report.md
  stages.S5_report = repTxt.includes('dom-verified-9482') && repTxt.length > 50

  const passed = Object.values(stages).filter(Boolean).length
  return { stages, passed, total: 5 }
}

const runDir = await mkdtemp(join(library, 'runs', 'exp-hal-long-'))
console.log(`Long-Horizon HAL directory: ${runDir}`)
const save = (p, v) => writeFile(p, JSON.stringify(v, null, 2) + '\n')

function prepareGroup(root, group) {
  const workspace = join(root, 'home', 'documents', 'deepseek-harness', 'default-workspace')
  if (group === 'E') return { workspace, servers: {} }
  const out = execFileSync(python, ['-B', '-X', 'utf8', '-c', `
import json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from deployment import config
ws = Path(sys.argv[2])
ws.mkdir(parents=True, exist_ok=True)
_, desktop = config(ws, "C", with_local_mcps=True, profile=Path(sys.argv[3]))
print(json.dumps(desktop))
`, library, workspace, root], {
    env: { ...isolatedEnvironment(), PYTHONUTF8: '1' }, encoding: 'utf8', windowsHide: true, timeout: 60_000,
  })
  const desktop = JSON.parse(out)
  desktop.local_mcp_hub.env.MCP_SEARCH_MODE = 'bm25'
  return { workspace, servers: desktop }
}

async function startSampler(state) {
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
    if (state.rows.length >= MAX_REQUESTS) {
      res.writeHead(429).end(JSON.stringify({ error: { message: 'Max request budget reached' } }))
      return
    }
    if (body?.model !== model) { res.writeHead(400).end(); return }
    body.service_tier = 'default'
    const row = {
      group: state.group,
      request: state.rows.length + 1,
      requestBytes: 0,
      hasPrevResp: Boolean(body.previous_response_id),
      toolDefsCount: (body.tools ?? []).length,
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
      console.log(`  [${state.group} #${row.request}] defs=${row.toolDefsCount} tools=${row.toolCalls.map(t => t.name).join(',')}`)
    } catch (e) {
      row.error = String(e.message).replaceAll(key, '[redacted]')
      if (!res.headersSent) res.writeHead(502)
      res.end()
    } finally {
      row.costUSD = halEstimateUSD(row.usageVerified ? row.usage : undefined)
      row.finished = true
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, bearer, baseURL: `http://127.0.0.1:${server.address().port}/v1` }
}

const summaries = []
const groups = process.argv.includes('--with-b') ? ['B', 'E'] : ['E']
for (const group of groups) {
  const root = join(runDir, group)
  await mkdir(root, { recursive: true })
  const { workspace, servers } = prepareGroup(root, group)
  await seedWorkspace(workspace)

  const state = { group, rows: [] }
  const proxy = await startSampler(state)
  let desktop
  try {
    const mcp = Object.entries(servers).map(([name, val]) => ({
      id: `exp-mcp-${name}`, name: '@deepseek-ai/dsh-mcp-client', config: {
        serverName: name, transport: 'stdio', command: val.command, args: val.args, env: val.env,
        toolLoading: 'eager', failOnStartupError: true, startupTimeoutMs: 60_000, toolCallTimeoutMs: 90_000,
      },
    }))
    await save(join(root, 'home', 'cordis.patch.yml'), [
      { id: 'llm-pi-ai', config: { providers: { openai: { ...provider, baseURL: proxy.baseURL } } } },
      { id: 'agent-default-model', config: { provider: 'openai', model } },
      { id: 'locale', config: { preference: 'en' } },
      ...(mcp.length ? [{ insert: mcp }] : []),
    ])
    const boot0 = Date.now()
    const extraEnv = group === 'E'
      ? { OPENAI_API_KEY: proxy.bearer, DSH_EMBEDDED_HUB: '1', DSH_OPENAI_INCREMENTAL: process.argv.includes('--no-inc') ? '0' : '1' }
      : { OPENAI_API_KEY: proxy.bearer, DSH_EMBEDDED_HUB: '0' }
    console.log(`\n=== Starting Long-Horizon Group ${group} ===`)
    desktop = await openDesktop(root, extraEnv)
    const bootSec = Number(((Date.now() - boot0) / 1000).toFixed(2))
    await delay(1500)

    const t0 = Date.now()
    await submit(desktop, makePrompt(workspace))
    const deadline = Date.now() + 300_000
    while (Date.now() < deadline) {
      if (state.rows.length > 0) {
        const last = state.rows.at(-1)
        if (last.finished && (last.status !== 200 || last.error || last.toolCalls.length === 0)) break
      }
      await delay(400)
    }
    await idle(desktop, 60_000)
    const taskSec = Number(((Date.now() - t0) / 1000).toFixed(2))

    const allCalls = state.rows.flatMap(r => r.toolCalls)
    const searches = allCalls.filter(c => c.name === 'hub_search' || /__search_tools$/.test(c.name)).length
    const extCalls = allCalls.filter(c => c.name === 'hub_exec' || c.name.startsWith('ext__') || /__call_tool$/.test(c.name)).length
    const nativeCalls = allCalls.length - searches - extCalls
    let totalIn = 0, cachedIn = 0, totalOut = 0
    for (const r of state.rows) {
      const inp = r.usage?.input_tokens ?? r.usage?.prompt_tokens ?? 0
      const cached = r.usage?.input_tokens_details?.cached_tokens ?? r.usage?.prompt_tokens_details?.cached_tokens ?? 0
      const out = r.usage?.output_tokens ?? r.usage?.completion_tokens ?? 0
      totalIn += inp; cachedIn += cached; totalOut += out
    }
    const cacheHitPct = totalIn > 0 ? Number(((cachedIn * 100) / totalIn).toFixed(1)) : 0
    const check = await verifyStages(workspace, allCalls)
    const maxDefs = Math.max(0, ...state.rows.map(r => r.toolDefsCount))
    const totalUploadKB = Number((state.rows.reduce((s, r) => s + (r.requestBytes ?? 0), 0) / 1000).toFixed(1))
    const incReqs = state.rows.filter(r => r.hasPrevResp).length

    summaries.push({
      group,
      stagesPassed: `${check.passed}/5`,
      bootSec,
      taskSec,
      requests: state.rows.length,
      incReqs,
      totalUploadKB,
      searches,
      extCalls,
      nativeCalls,
      maxDefs,
      totalIn,
      cachedIn,
      cacheHitPct,
      totalOut,
      ...halCostSummary(state.rows),
    })
    await save(join(root, 'requests.json'), state.rows)
    await save(join(root, 'stages.json'), check)
    console.log(`Group ${group} stages:`, JSON.stringify(check.stages))
  } finally {
    await closeDesktop(desktop).catch(() => {})
    proxy.server.close()
  }
}

await save(join(runDir, 'hal_long_summary.json'), summaries)
console.log('\n=== LONG-HORIZON HAL SUMMARY (B vs E) ===')
console.table(summaries)
