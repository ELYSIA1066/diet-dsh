/** Compare the recorded daily-profile trials and export the model request ledger. */
import { writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { readJson } from './long-desktop-media.mjs'
import { hash } from './long-desktop-sampler.mjs'
import { observeHistory } from './ultra-desktop-pressure.mjs'

const root = resolve(process.argv[2] ?? '.')
const local = await readJson(join(root, 'auto-local.json'))
async function readRecorded(name) {
  try { return await readJson(join(root, name)) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}
const [live, archive] = await Promise.all([readRecorded('auto-run.json'), readRecorded('auto-recall.json')])
const sum = (rows, field) => rows.reduce((total, row) => total + (field(row) ?? 0), 0)
const kb = value => value >= 1000 ? (value / 1000).toFixed(3) + ' MB' : value.toFixed(3) + ' KB'
const dollars = value => '$' + value.toFixed(6)
const checks = trial => {
  const list = trial.checks ?? []
  return list.length ? list.filter(check => check.pass).length + '/' + list.length : '未到达'
}
const all = []
for (const [kind, record] of [['本机模拟', local], ['Luna 实测', live]]) {
  for (const trial of record?.trials ?? []) {
    const rows = await readJson(join(root, trial.id, 'requests.json'))
    const sent = rows.filter(row => row.sent)
    const paid = kind === 'Luna 实测'
    const { events } = await observeHistory(join(root, trial.id, 'home', 'sessions-jsonl'))
    const calls = sent.flatMap(row => row.calls)
    const callIds = new Set(calls.map(call => call.callId))
    const toolErrors = events.filter(event => event.type === 'tool/result' && event.data.message.isError === true &&
      callIds.has(hash(event.data.message.toolCallId.split('|', 1)[0]).slice(0, 16)))
    const inventory = sent.filter(row => row.phase === 'inventory')
    const answer = events.findLast(event => event.type === 'assistant/message' && event.data.turn === inventory[0]?.turn)
    const inventoryAnswer = answer?.data.message.content.filter(part => part.type === 'text').map(part => part.text).join(' ')
    all.push({ kind, trial, rows, paid, sent: sent.length, amountKB: sum(sent, row => row.requestKB),
      settled: paid ? sum(sent, row => row.costUSD) : null, outstanding: paid ? sent.filter(row => row.costUSD == null).length : 0,
      cache: sum(sent, row => row.units?.read),
      input: sum(sent, row => row.units?.input),
      summary: sent.filter(row => row.compaction).length,
      rebuild: sent.filter(row => !row.compaction && !row.hasPrev).length,
      search: calls.filter(call => call.name === 'hub_search').length,
      error: toolErrors.length, inventoryAnswer, inventoryCalls: inventory.flatMap(row => row.calls.map(call => call.method)),
      ownReads: sum(trial.probes ?? [], probe => probe.ownCalls) + (trial.deliveryLookup?.ownCalls ?? 0),
    })
  }
}
const a = all.find(entry => entry.paid && entry.trial.group === 'A')
const b = all.find(entry => entry.paid && entry.trial.group === 'B')
const comparable = Boolean(live?.pass && a && b && !live.uncertain && !a.outstanding && !b.outstanding)
const promote = comparable && archive?.pass === true && !archive.uncertain &&
  b.settled <= a.settled && (b.search < a.search || b.error < a.error)
const archived = await Promise.all((archive?.trials ?? []).map(async trial => ({
  kind: 'Luna 归档回查', trial, rows: await readJson(join(root, trial.id + '-recall', 'requests.json')),
})))
const lines = [
  '# 日常桌面自动压缩对照',
  '',
  'A 使用当前 Hub。B 只开启中英检索改进。两组使用 GPT-6 Luna、272,000 token 本地上下文、128,000 token 常规输出上限、Responses 增量和纯 JSONL。自动压缩沿用默认策略。媒体素材和提示词共用，工作区和桌面数据独立。',
  '',
  '| 环境 | 组 | 成片与交接 | 自动压缩 | 重启续接 | 请求 | 实发或模拟发送 | 摘要 / 全量 | 搜索 / 工具错误 | 同会话回查 | 核验费用 |',
  '|---|---|---|---:|---|---:|---:|---:|---:|---:|---:|',
]
for (const entry of all) {
  const { trial } = entry
  lines.push('| ' + [entry.kind, trial.group, checks(trial), trial.automatic?.length ?? 0, trial.restart ? '通过' : '未通过',
    entry.sent, kb(entry.amountKB), entry.summary + ' / ' + entry.rebuild, entry.search + ' / ' + entry.error,
    entry.ownReads, entry.settled === null ? '—' : dollars(entry.settled)].join(' | ') + ' |')
}
lines.push('', '## 压缩、回查与交付', '')
for (const { kind, trial, outstanding, cache, input, paid } of all) {
  lines.push('### ' + kind + ' ' + trial.group, '')
  for (const checkpoint of trial.automatic ?? []) {
    lines.push('- 第 ' + checkpoint.cycle + ' 次自动压缩在请求 #' + checkpoint.request + ' 提交。Host 估算 ' +
      (checkpoint.hostTokens ?? '—') + ' token，摘要发送 ' + kb(checkpoint.summaryKB) +
      '，压缩后的首次续接' + (checkpoint.rebuilt ? '重建全量。' : '未确认全量重建。'))
  }
  for (const probe of trial.probes ?? []) {
    const location = probe.summary ? '摘要' : probe.tail ? '保留尾部' : probe.sourced?.length ? 'JSONL 回查' : '未找到来源'
    lines.push('- 声音复检编号' + (probe.correct ? '正确' : '错误') + '。来源证据为' + location + '，该轮共 ' + probe.requests + ' 条请求。')
  }
  const lookup = trial.deliveryLookup
  if (lookup) {
    const details = Object.entries(lookup.visibility).map(([key, visible]) =>
      key + ' ' + (visible.summary ? '在摘要内' : visible.tail ? '在尾部' : lookup.sourced.includes(key) ? '经日志找回' : '未观察到来源'))
    lines.push('- 重启后交付共 ' + lookup.requests + ' 条请求。' + details.join('，') + '。')
  }
  for (const check of trial.checks ?? []) lines.push('- ' + check.name + ' ' + (check.pass ? '通过' : '失败'))
  if (paid && input) lines.push('- 缓存读命中率 ' + (cache / input * 100).toFixed(2) + '%。')
  if (outstanding) lines.push('- 待核验请求 ' + outstanding + ' 条。')
  if (trial.failure || trial.blocked) lines.push('- 结束原因为 ' + (trial.failure ?? trial.blocked) + '。')
  lines.push('')
}
if (a && b) {
  lines.push('## 两组首次出现差异的业务步骤', '')
  for (const entry of [a, b]) {
    const intake = entry.rows.filter(row => row.sent && row.phase === 'intake')
    const searches = intake.flatMap(row => row.calls).filter(call => call.name === 'hub_search').length
    lines.push('- ' + entry.trial.group + ' 组探测源片发出 ' + intake.length + ' 条请求，其中工具搜索 ' + searches + ' 次。')
    if (entry.inventoryAnswer) {
      lines.push('- ' + entry.trial.group + ' 组台账回答 ' + entry.inventoryAnswer.replace(/[\r\n]+/g, ' ') +
        ' 该步工具为 ' + entry.inventoryCalls.map(method => '`' + method + '`').join('、') + '。')
    }
  }
  lines.push('- 固定台账有 3 条数据和 1 行表头。并入台账验收，A ' +
    (a.trial.initial?.inventory ? '通过' : '未通过') + '，B ' + (b.trial.initial?.inventory ? '通过' : '未通过') + '。', '')
}
if (archive) {
  lines.push('## 摘要确实遗漏的原文', '',
    '两组在原会话中各核对 Case 10021/17 的证据编号。发问前验明该编号存在于被压缩原文，且已离开可见上下文。问题只描述待补的交付事实。此阶段用量在下方并入总预算。', '')
  for (const { trial, rows } of archived) {
    lines.push('- ' + trial.group + ' 组' + (trial.pass ? '通过' : '未通过') + '。请求 ' + trial.sent +
      ' 条，同会话回查 ' + (trial.ownCalls ?? 0) + ' 次，查回结果 ' + kb(trial.resultKB ?? 0) +
      '，核验费用 ' + dollars(sum(rows, row => row.costUSD)) + '。')
    if (trial.failure || trial.blocked) lines.push('- 结束原因为 ' + (trial.failure ?? trial.blocked) + '。')
  }
  lines.push('')
}
lines.push('## 启用判断', '')
if (a && b) {
  lines.push('B 相对 A 的请求数差 ' + (b.sent - a.sent) + '，搜索次数差 ' +
    (b.search - a.search) + '，核验费用差 ' + (b.settled - a.settled).toFixed(6) + ' 美元。')
}
if (!comparable) lines.push('整套任务尚未形成两组均通过且用量齐全的对照。')
lines.push(promote ? 'B 达到中英检索启用条件。' : 'B 尚未达到中英检索启用条件。', '')
if (live?.budget) {
  lines.push('付费轮硬上限 $1。已核验 ' + dollars(live.budget.settledCostUSD + (archive?.budget?.settledCostUSD ?? 0)) +
    '，待核验预留 ' + dollars(live.budget.heldUSD + (archive?.budget?.heldUSD ?? 0)) +
    '。 [Luna 计费](https://developers.openai.com/api/docs/models/gpt-6-luna)', '')
}
const cell = value => '"' + String(value ?? '').replaceAll('"', '""') + '"'
const columns = ['environment', 'group', 'request', 'phase', 'sent', 'status', 'actualModel', 'reasoningEffort',
  'outputLimit', 'summary', 'incremental', 'sizeKB', 'hostInputTokens', 'input', 'cachedInput', 'cacheWrite30m',
  'output', 'reasoningTokens', 'calls', 'toolError', 'terminal', 'costUSD', 'reserveUSD', 'error']
const csv = [columns.join(',')]
for (const { kind, trial, rows } of [...all, ...archived]) {
  for (const row of rows) {
    csv.push([kind, trial.group, row.request, row.phase, row.sent, row.status, row.actualModel, row.reasoningEffort,
      row.outputLimit, row.compaction, row.hasPrev, row.requestKB?.toFixed(6), row.hostInputTokens, row.units?.input,
      row.units?.read, row.units?.write30m, row.units?.output, row.reasoning, row.calls?.map(call => call.method).join(' '),
      row.toolError, row.terminal, row.costUSD, row.reserveUSD, row.errorType ?? row.errorCode ?? row.blocked].map(cell).join(','))
  }
}
await Promise.all([
  writeFile(join(root, 'report.md'), lines.join('\n')),
  writeFile(join(root, 'requests.csv'), '\uFEFF' + csv.join('\r\n') + '\r\n'),
  writeFile(join(root, 'enablement.json'), JSON.stringify({ comparable, promote }, null, 2) + '\n'),
])
