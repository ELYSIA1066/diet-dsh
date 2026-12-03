/** Render the retained request and artifact evidence for the paired desktop test. */
import assert from 'node:assert/strict'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { repository } from './desktop-automation.mjs'
import { findPlaywright, grade, launchSite } from './long-desktop-media.mjs'
import { renderOptimizationReport } from './hub-optimization-report.mjs'

const root = resolve(process.argv[2] ?? '.')
assert.ok(dirname(root).toLowerCase() === join(repository, '.cache').toLowerCase() && /^(?:long-desktop|hub-optimization)-[a-z0-9-]+$/i.test(basename(root)))
const json = async path => {
  try { return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')) }
  catch (error) { if (error?.code === 'ENOENT') return undefined; throw error }
}
const sum = (rows, read) => rows.reduce((n, row) => n + (read(row) ?? 0), 0)
const money = value => value == null ? '待结算' : (value < 0 ? '-$' : '$') + Math.abs(value).toFixed(6)
const size = kb => kb >= 1000 ? (kb / 1000).toFixed(3) + ' MB' : kb.toFixed(3) + ' KB'
const duration = ms => (ms / 60_000).toFixed(2) + ' 分钟'
const percentage = ratio => ratio == null ? '—' : (100 * ratio).toFixed(2) + '%'
const quantile = (numbers, p) => numbers.length ? [...numbers].sort((a, b) => a - b)[Math.max(0, Math.ceil(numbers.length * p) - 1)] : null
const safe = value => value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value)
const csv = (rows, keys) => keys.join(',') + '\r\n' + rows.map(row => keys.map(key => {
  const value = safe(row[key])
  return /[,"\r\n]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value
}).join(',')).join('\r\n') + '\r\n'

async function requests(directory) {
  const normal = await json(join(directory, 'requests.json'))
  if (normal) return normal
  let raw
  try { raw = await readFile(join(directory, 'wire.ndjson'), 'utf8') }
  catch (error) { if (error?.code === 'ENOENT') return []; throw error }
  const records = new Map()
  for (const line of raw.trim().split('\n')) {
    if (!line) continue
    try {
      const row = JSON.parse(line)
      records.set(row.request, row)
    } catch (error) { if (!(error instanceof SyntaxError)) throw error }
  }
  return [...records.values()]
}

function annotate(rows) {
  const responses = new Map()
  const seenReads = new Set()
  const transmittedResults = new Set()
  const mountedTools = new Set()
  for (const row of rows) for (const result of row.results ?? []) if (!responses.has(result.callId)) responses.set(result.callId, result)
  let previous
  for (const row of rows) {
    row.business = 0
    row.search = 0
    row.exact = 0
    row.duplicateReads = 0
    row.parameterErrors = 0
    row.spillReadbacks = 0
    for (const name of [...(row.tools ?? []), ...(row.additionalTools ?? [])]) {
      if (name.startsWith('ext__')) mountedTools.add(name)
    }
    row.observedMounts = mountedTools.size
    if (row.results && !row.hubOptimization) {
      row.replayedOutputKB = 0
      for (const result of row.results) {
        const identity = result.callId + '|' + result.digest
        if (transmittedResults.has(identity)) row.replayedOutputKB += result.kb
        transmittedResults.add(identity)
      }
    }
    for (const call of row.calls ?? []) {
      if (call.name === 'hub_search') { row.search++; continue }
      row.business++
      if (call.name === 'hub_exec') row.exact++
      if (call.spillRead) row.spillReadbacks++
      const output = responses.get(call.callId)
      if (output?.error || !call.argumentValid) row.parameterErrors++
      if (!output || output.error || !/(console_messages|browser_snapshot|screenshot|video[._]probe|ffprobe|read|glob|inspect)/i.test(call.method)) continue
      const key = [row.phase, call.method, call.digest, output.digest].join('|')
      if (seenReads.has(key)) row.duplicateReads++
      seenReads.add(key)
    }
    row.kind = row.blocked ? 'blocked'
      : row.sent && row.costUSD == null ? 'unsettled'
        : row.compaction || row.phase === 'manual_compaction' ? 'compaction'
        : previous?.errorType === 'invalid_previous_response_id' && !row.hasPrev && row.phase === previous.phase ? 'full_fallback'
          : row.status >= 400 ? 'provider_error'
            : row.search && !row.business ? 'discovery'
              : row.business ? 'business' : 'text'
    if (row.sent) previous = row
  }
  return rows
}

function costs(rows) {
  const known = rows.filter(row => row.sent && row.costUSD != null)
  const guarded = rows.filter(row => row.sent && row.costUSD == null)
  const parts = { ordinary: 0, read: 0, write: 0, output: 0 }
  for (const row of known) {
    const u = row.units
    if (!u) continue
    const long = u.input > 272_000
    const factor = long ? 2 : 1
    parts.ordinary += (u.ordinary * 0.10 * factor) / 1e6
    parts.read += (u.read * 0.01 * factor) / 1e6
    parts.write += ((u.write30m * 0.125 + u.write12h * 0.25) * factor) / 1e6
    parts.output += u.output * 0.50 * (long ? 1.5 : 1) / 1e6
  }
  return { settled: sum(known, row => row.costUSD), unsettled: guarded.length, held: sum(guarded, row => row.reserveUSD), parts }
}

function aggregate(rows, result) {
  const sent = rows.filter(row => row.sent)
  const c = costs(rows)
  const input = sum(sent, row => row.units?.input)
  return { trial: result.id, group: result.group, case: result.seed, pass: result.pass ?? false,
    checksPassed: result.passed, originalChecksPassed: result.originalPassed, elapsedMs: result.elapsedMs, stop: result.blocked ?? result.failure,
    sent: sent.length, blocked: rows.filter(row => row.blocked).length,
    outputKB: sum(sent, row => row.requestKB), topLevelToolKB: sum(sent, row => row.toolKB),
    additionalToolsKB: sum(sent, row => row.additionalToolsKB), peakKB: Math.max(0, ...sent.map(row => row.requestKB ?? 0)),
    p95KB: quantile(sent.map(row => row.requestKB ?? 0), .95), input,
    peakInput: Math.max(0, ...sent.map(row => row.units?.input ?? 0)),
    cacheRead: sum(sent, row => row.units?.read), cacheWrite30m: sum(sent, row => row.units?.write30m),
    cacheWrite12h: sum(sent, row => row.units?.write12h), ordinary: sum(sent, row => row.units?.ordinary),
    cacheRate: input ? sum(sent, row => row.units?.read) / input : null,
    output: sum(sent, row => row.units?.output), reasoning: sum(sent, row => row.reasoning),
    settledUSD: c.settled, pendingRequests: c.unsettled, pendingBoundUSD: c.held,
    ordinaryUSD: c.parts.ordinary, cacheReadUSD: c.parts.read, cacheWriteUSD: c.parts.write, outputUSD: c.parts.output,
    model: result.verifiedModels?.join('+'), full: sent.filter(row => !row.hasPrev).length,
    summaries: sent.filter(row => row.compaction).length, fallback: sent.filter(row => row.kind === 'full_fallback').length,
    errors: sent.filter(row => row.status >= 400).length, search: sum(sent, row => row.search), exact: sum(sent, row => row.exact),
    observedMounts: Math.max(0, ...sent.map(row => row.observedMounts)),
    exactAtFullMount: sum(sent.filter(row => row.observedMounts >= 30), row => row.exact),
    business: sum(sent, row => row.business), duplicateReads: sum(sent, row => row.duplicateReads),
    parameterErrors: sum(sent, row => row.parameterErrors), repeatedImageKB: sum(sent, row => row.replayedImageKB),
    repeatedToolKB: sum(sent, row => row.replayedOutputKB), imageRefs: sum(sent, row => row.imageRefs),
    firstP50Ms: quantile(sent.map(row => row.firstMs).filter(Number.isFinite), .5),
    firstP95Ms: quantile(sent.map(row => row.firstMs).filter(Number.isFinite), .95),
    latencyP50Ms: quantile(sent.map(row => row.durationMs).filter(Number.isFinite), .5),
    latencyP95Ms: quantile(sent.map(row => row.durationMs).filter(Number.isFinite), .95),
    compact: result.compaction?.committed,
    recallBefore: result.turns?.some(turn => turn.phase === 'memory_before' && turn.settled) ? result.memory?.before?.correct : null,
    recallAfter: result.turns?.some(turn => turn.phase === 'memory_after' && turn.settled) ? result.memory?.after?.correct : null }
}

const regrade = process.argv.includes('--regrade')
const python = regrade ? (await json(join(repository, 'tool-library', 'mcp-snapshot.json'))).servers.hub_video.command : undefined
const chromium = regrade ? createRequire(await findPlaywright(join(repository, '.cache')))('playwright').chromium : undefined
const incident = await json(join(root, 'interruption.json'))
const resumeDirectory = join(root, '1-B', 'resume')
const resumeStarted = await json(join(resumeDirectory, 'started.json'))
const resumed = await json(join(resumeDirectory, 'verdict.json'))
const files = await readdir(root, { withFileTypes: true })
const trials = []
for (const file of files) {
  if (!file.isDirectory() || !/^(preflight-[AB]|[123]-[AB])$/.test(file.name)) continue
  const directory = join(root, file.name)
  const result = (await json(join(directory, 'verdict.json'))) ?? {
    id: file.name, group: file.name.at(-1), seed: /^\d/.test(file.name) ? Number(file.name[0]) : 0,
    failure: '终结验收尚无记录',
  }
  if (result.seed > 0) {
    const reviewFile = join(directory, 'regrade.json')
    let review = await json(reviewFile)
    if (regrade && result.checks?.length === 30 && !(file.name === resumed?.originalTrial || (file.name === '1-B' && resumeStarted))) {
      const workspace = join(directory, 'home', 'documents', 'deepseek-harness', 'default-workspace')
      const site = await launchSite(workspace)
      try {
        review = { ...await grade(python, workspace, join(root, 'expected-' + result.seed + '.json'), site.url, chromium),
          originalPassed: result.passed }
        await writeFile(reviewFile, JSON.stringify(review, null, 2) + '\n')
      } finally { await site.close() }
    }
    if (review) Object.assign(result, review)
  }
  if (file.name === incident?.trial) result.failure = '响应流中断，终结用量未确认'
  trials.push({ result, rows: annotate(await requests(directory)) })
}
trials.sort((a, b) => a.result.seed - b.result.seed || a.result.group.localeCompare(b.result.group))
const data = trials.map(({ rows, result }) => aggregate(rows, result))
const resumeRows = resumed ? await requests(resumeDirectory) : []
const checkpoint = trials.find(({ result }) => result.id === resumed?.originalTrial)
if (resumed) {
  annotate([...(checkpoint?.rows ?? []), ...resumeRows])
  const first = resumeRows.find(row => row.sent)
  if (first?.costUSD != null) first.kind = 'transport_retry'
}
const resumeData = resumed && aggregate(resumeRows, resumed)
const reported = resumed ? [...trials, { result: resumed, rows: resumeRows }] : trials
const wholeData = resumeData ? [...data, resumeData] : data
const real = reported.flatMap(item => item.rows)
const offline = await json(join(root, 'offline.json'))
const availability = offline?.availability ?? []
const ranking = await json(join(root, 'retrieval.json'))
const preflight = await json(join(root, 'preflight.json'))
const formal = await json(join(root, 'formal.json'))
const diagnostics = offline?.optimization ? await Promise.all(trials.filter(({ result }) => result.seed > 0).map(async ({ result }) => ({
  trial: result.id,
  terminal: await json(join(root, result.id, 'terminal-lookup.json')),
  checkpoint: await json(join(root, result.id, 'memory-diagnostic.json')),
}))) : []
const c = costs(real)
const lines = []
const comparison = offline?.optimization
  ? renderOptimizationReport(offline, ranking, preflight, formal, trials, data, c, { size, money, diagnostics }) : undefined
if (comparison) {
  lines.push(...comparison.lines)
} else {
lines.push('# DeepSeek Harness 桌面长程测试', '',
  '真实生成请求 ' + real.filter(row => row.sent).length + ' 条，已结算估算 ' + money(c.settled) +
  '，未结算 ' + c.unsettled + ' 条，保留预留 ' + money(c.held) + '。全轮额度 $5.00。',
  '', '本机预演' + (offline?.pass ? '通过' : '待确认') + '。真实预检' +
  (preflight?.pass ? '通过' : preflight ? '未通过' : '待确认') + '。正式会话启动 ' +
  data.filter(x => x.case > 0).length + '/6，完成十轮 ' +
  trials.filter(({ result }) => {
    const latest = result.id === resumed?.originalTrial ? resumed : result
    return latest.seed > 0 && latest.turns?.filter(turn => turn.settled).length === 10
  }).length + '/6。', '')
if (incident) {
  const row = real.find(item => item.trial === incident.trial && item.request === incident.request)
  lines.push('## 中断与未结算请求', '',
    row.trial + ' 第 ' + row.request + ' 条请求实际发出 ' + size(row.requestKB) + '，上游返回 HTTP ' + row.status +
    ' 并开始流式输出工具调用。随后流中断，未收到终结事件。客户端持久化记录显示 `terminated`，其中全零用量属于错误收尾，无法作为账单。' +
    '保留 ' + money(row.reserveUSD) + ' 的请求预留，当时暂停后续付费请求。', '',
    '旧版采样器把缺失的模型回执记为型号不符。该条实际型号未核验，已保存的 ' + incident.persistedResponseIds +
    ' 个响应 ID 均对应此前已结算请求，当前请求无法按 ID 回取。改进后的采样器会单独保存将来未结算请求已收到的回查 ID。', '')
}
if (resumed && resumeData) {
  const first = resumeRows.find(row => row.sent)
  const retry = resumed.turns?.find(turn => turn.turn === resumed.continuedAt)
  const total = checkpoint ? costs([...checkpoint.rows, ...resumeRows]) : costs(resumeRows)
  lines.push('## 原会话续跑', '',
    '通过桌面「继续生成」恢复 1-B 的第 ' + resumed.continuedAt + ' 轮。同一会话已核验，原未结算请求仍计入原预算。' +
    '续跑实发 ' + resumeData.sent + ' 条、' + size(resumeData.outputKB) + '，新增已核对费用 ' +
    money(resumeData.settledUSD) + '。', '')
  if (first) {
    lines.push('第 ' + first.request + ' 条以' + (first.hasPrev ? '增量' : '全量') + '方式重试，发出 ' + size(first.requestKB) +
      '。HTTP ' + first.status + '，终结事件 ' + (first.terminal ?? '缺失') + '。第 ' + resumed.continuedAt +
      ' 轮' + (retry?.settled ? '已完成' : '未完成') + '。', '')
  }
  const check = name => resumed.checks?.find(item => item.check === name)?.pass
  lines.push('现有交付通过 ' + (resumed.passed ?? 0) + '/30。ZIP ' + (check('zip') ? '通过' : '未通过') +
    '，校验清单' + (check('checksums') ? '通过' : '未通过') + '。合计已核对费用 ' + money(total.settled) +
    '，保留预留 ' + money(total.held) + '。' + (resumeData.stop ? '停止原因是' + resumeData.stop + '。' : ''), '')
}
lines.push('## 排序与配置', '')
if (availability.length) {
  const direct = availability.filter(entry => ['hub_video', 'hub_data', 'playwright'].includes(entry.server))
  lines.push('两组共享原生文件、PowerShell 与图片工具。A 直连视频、数据、Playwright 的 ' +
    sum(direct, entry => entry.tools) + ' 个定义，并随 MCP 插件注册 3 个资源访问工具。' +
    'B 保留完整搜索目录。隔离配置实测 ' + availability.length + ' 个服务、' + sum(availability, entry => entry.tools) +
    ' 个下游定义可调用，其余服务保留本地检索条目，桥接投递关闭。', '')
}
if (preflight?.pass) {
  lines.push('真实预检核对了 GPT-6 Luna、实际图片输入、两组增量传输和 Hub 追加式工具声明。' +
    '本机模拟覆盖自动压缩恢复、失效响应 ID 的一次回退、普通 400 不回退，及未取得终结用量时的预算保护。', '')
}
if (ranking) {
  lines.push('目录 ' + ranking.indexed + ' 条。固定查询 ' + ranking.queries.length + ' 条，有目标 ' + ranking.matched +
    ' 条，前四命中 ' + percentage(ranking.hitAt4) + '，命中题平均首次排名 ' + (ranking.meanFirstRank?.toFixed(2) ?? '—') +
    '。无匹配题仍返回候选 ' + ranking.returnedOnNoMatch +
    '/' + ranking.noMatch + '。', '')
  const exact = row => row.query === row.target?.split(':').at(-1)
  const chinese = row => /\p{Script=Han}/u.test(row.query)
  const hitRate = predicate => {
    const queries = ranking.queries.filter(row => row.target && predicate(row))
    return queries.filter(row => row.rank).length + '/' + queries.length
  }
  lines.push('按预标注的工具 ID 核对，精确名称查询 ' + hitRate(exact) +
    '，英文描述 ' + hitRate(row => !exact(row) && !chinese(row)) +
    '，中文描述 ' + hitRate(row => !exact(row) && chinese(row)) + '。', '')
}
lines.push('## 首次运行结果', '', '| 会话 | 验收 | 实发 | 体积 | 输入峰值 | 缓存读占比 | 已结算 | 未结算 | 压缩 | 耗时 |',
  '|---|---|---:|---:|---:|---:|---:|---:|---|---:|')
for (const row of data) lines.push('| ' + [row.trial, row.case ? (row.checksPassed ?? 0) + '/30' : row.pass ? '通过' : '未通过',
  row.sent, size(row.outputKB), row.peakInput, percentage(row.cacheRate), money(row.settledUSD), row.pendingRequests,
  row.case ? row.compact ? '已保存' : '未确认' : '—', row.elapsedMs ? duration(row.elapsedMs) : '—'].join(' | ') + ' |')

for (const group of ['A', 'B']) {
  const selected = data.filter(row => row.case > 0 && row.group === group)
  const successful = selected.filter(row => row.pass).length
  if (selected.length) lines.push('', group + ' 组 ' + successful + '/' + selected.length + ' 次通过。全部尝试的已结算费用 ' +
    money(sum(selected, row => row.settledUSD)) + '。' + (successful
      ? '每次成功交付已结算费用 ' + money(sum(selected, row => row.settledUSD) / successful) + '。'
      : '每次成功交付费用暂无分母。'))
}
const differences = []
lines.push('', '## 配对差异', '')
for (const seed of [1, 2, 3]) {
  const a = trials.find(x => x.result.seed === seed && x.result.group === 'A')
  const b = trials.find(x => x.result.seed === seed && x.result.group === 'B')
  if (!a || !b) { lines.push('样本 ' + seed + ' 未形成配对。', ''); continue }
  const aTurn = a.result.turns?.filter(turn => turn.settled) ?? []
  const bTurn = b.result.turns?.filter(turn => turn.settled) ?? []
  const phases = new Set(aTurn.filter(turn => bTurn.some(other => other.phase === turn.phase)).map(turn => turn.phase))
  if (a.result.compaction?.committed && b.result.compaction?.committed) phases.add('manual_compaction')
  const common = trial => trial.rows.filter(row => row.sent && phases.has(row.phase))
  const commonA = common(a), commonB = common(b)
  const a0 = aggregate(commonA, a.result), b0 = aggregate(commonB, b.result)
  const bothCompleted = aTurn.length === 10 && bTurn.length === 10 && phases.has('manual_compaction')
  if (bothCompleted && !(a0.pendingRequests || b0.pendingRequests)) differences.push(b0.settledUSD - a0.settledUSD)
  const stats = [...new Set(commonA.map(row => row.phase))].map(phase => ({
    phase, a: commonA.filter(row => row.phase === phase), b: commonB.filter(row => row.phase === phase),
  }))
  const difference = stats.find(item => item.a.length !== item.b.length)
  const aFirst = a.rows.find(row => row.sent), bFirst = b.rows.find(row => row.sent)
  lines.push('**样本 ' + seed + '**。' + (bothCompleted ? '两组均完成十轮。' :
    '共同完成 ' + Math.min(aTurn.length, bTurn.length) + ' 轮，以下按这些业务节点对账。'), '')
  if (aFirst && bFirst) {
    lines.push('首条实发 A ' + size(aFirst.requestKB) + '、B ' + size(bFirst.requestKB) +
      '。其中顶层工具定义 A ' + aFirst.tools.length + ' 个（' + size(aFirst.toolKB) + '），B ' +
      bFirst.tools.length + ' 个（' + size(bFirst.toolKB) + '）。', '')
  }
  if (!stats.length) continue
  lines.push('共同节点 A ' + a0.sent + ' 条、' + size(a0.outputKB) + '、' + money(a0.settledUSD) + '，B ' +
    b0.sent + ' 条、' + size(b0.outputKB) + '、' + money(b0.settledUSD) + '。' +
    (difference ? '生成次数首次出现差异的阶段为 `' + difference.phase + '`（A ' +
      difference.a.length + '，B ' + difference.b.length + '）。' : '各阶段生成次数一致。'), '',
    '| 阶段 | A 实发 | B 实发 | A 文件变化 | B 文件变化 | A / B 已结算 | B 搜索 | 重复检查 A / B |',
    '|---|---:|---:|---:|---:|---:|---:|---:|')
  for (const entry of stats) {
    const touched = trial => trial.result.turns?.find(t => t.phase === entry.phase)?.changes?.length ?? 0
    lines.push('| ' + [entry.phase, entry.a.length, entry.b.length, touched(a), touched(b),
      money(costs(entry.a).settled) + ' / ' + money(costs(entry.b).settled), sum(entry.b, r => r.search),
      sum(entry.a, r => r.duplicateReads) + ' / ' + sum(entry.b, r => r.duplicateReads)].join(' | ') + ' |')
  }
  if (difference?.phase === 'ledger') {
    const shell = rows => sum(rows, row => row.calls?.filter(call => call.method === 'pwsh').length)
    lines.push('', '台账阶段 A 发出 ' + shell(difference.a) + ' 次 PowerShell 调用并通过 MCP 查 SQLite。B 发出 ' +
      shell(difference.b) + ' 次 PowerShell 调用，搜索次数为零。两组各更新台账与异常 CSV。')
  }
  const review = stats.find(entry => entry.phase === 'visual_review')
  if (review && sum(review.b, row => row.search)) {
    const browser = rows => sum(rows, row => row.calls?.filter(call => /browser_/.test(call.method)).length)
    lines.push('', '验片阶段 A 有 ' + browser(review.a) + ' 次浏览器调用，B 有 ' + browser(review.b) +
      ' 次。B 的 Hub 搜索出现在请求 ' + review.b.filter(row => row.search).map(row => '#' + row.request).join('、') +
      '。两组该阶段各更新 ' + a.result.turns.find(turn => turn.phase === review.phase).changes.length +
      ' / ' + b.result.turns.find(turn => turn.phase === review.phase).changes.length + ' 个文件。')
  }
  lines.push('', '共同节点 B−A 费用差 ' + money(b0.settledUSD - a0.settledUSD) + '。其中普通输入 ' +
    money(b0.ordinaryUSD - a0.ordinaryUSD) + '，缓存读 ' + money(b0.cacheReadUSD - a0.cacheReadUSD) +
    '，缓存写 ' + money(b0.cacheWriteUSD - a0.cacheWriteUSD) + '，输出 ' +
    money(b0.outputUSD - a0.outputUSD) + '。', '')
  lines.push('共同节点顶层工具定义累计 A ' + size(a0.topLevelToolKB) + '、B ' + size(b0.topLevelToolKB) +
    '，Hub 追加声明 ' + size(b0.additionalToolsKB) + '。Hub 观察到的挂载最多 ' + b0.observedMounts +
    ' 个。' + (b0.observedMounts >= 30 ? '挂载满额后通过 hub_exec 调用 ' + b0.exactAtFullMount + ' 次。'
      : '挂载满额未覆盖。'), '')
  if (a0.settledUSD > 0 && a0.outputKB > 0) {
    lines.push('截至共同节点，Hub 的发送体积变化 ' + percentage(b0.outputKB / a0.outputKB - 1) +
      '，已结算费用变化 ' + percentage(b0.settledUSD / a0.settledUSD - 1) + '。', '')
  }
}
if (differences.length) {
  differences.sort((a, b) => a - b)
  const lo = differences[Math.floor((differences.length - 1) / 2)], hi = differences[Math.floor(differences.length / 2)]
  lines.push('已完成配对的费用中位差（B−A） ' + money((lo + hi) / 2) + '。', '')
} else {
  lines.push('配对费用中位差未覆盖。', '')
}
const projectTrials = reported.filter(x => x.result.seed > 0)
if (projectTrials.length) {
  lines.push('## 压缩与后续文字轮次', '',
    '| 会话 | 压缩前输入 token | 人工摘要体积 | 压缩后首条输入 token | 恢复增量的请求 | 回忆前 / 后 | 后两轮重带工具结果 | 后两轮重带图片 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|')
  for (const { result, rows } of projectTrials) {
    const sent = rows.filter(row => row.sent)
    const before = sent.findLast(row => row.phase === 'memory_before' && row.units)
    const summaries = sent.filter(row => row.phase === 'manual_compaction')
    const first = sent.find(row => row.phase === 'package' && !row.compaction)
    const incremental = first && sent.find(row => row.request > first.request && row.hasPrev && !row.compaction)
    const followups = sent.filter(row => row.phase === 'memory_after' || row.phase === 'text_followup')
    const score = wholeData.find(row => row.trial === result.id)
    const recall = value => value == null ? '未覆盖' : value + '/4'
    lines.push('| ' + [result.id, before?.units?.input ?? '—', summaries.length ? size(sum(summaries, row => row.requestKB)) : '—',
      first?.units?.input ?? '—', incremental?.request ?? '—', recall(score.recallBefore) + ' · ' + recall(score.recallAfter),
      followups.length ? size(sum(followups, row => row.replayedOutputKB)) : '—',
      followups.length ? size(sum(followups, row => row.replayedImageKB)) : '—'].join(' | ') + ' |')
  }
  lines.push('')
  for (const { result, rows } of projectTrials) {
    const summary = rows.find(row => row.sent && row.phase === 'manual_compaction')
    if (summary) {
      lines.push('- ' + result.id + ' 摘要请求 #' + summary.request + ' 携带工具结果 ' + size(summary.outputKB) +
        ' 和重新发送的图片 ' + size(summary.replayedImageKB) + '。压缩前后各用一组不同事实评分。')
    }
  }
  lines.push('')
}
lines.push('## 复核说明', '',
  '- 竖版源片核对使用有效画面的颜色中位数，允许等比缩放后留边。验片页识别 video 元素与 source 子元素中的实际片源。正式产物统一复核，原始评分单独保留。',
  '- 实发体积为交给 HTTPS 客户端的最终 JSON，以 1 KB = 1,000 字节计算。单独序列化的工具结果与嵌入图片尺寸可能重叠。',
  '- Host 上下文估算来自本机 TokenMeter。输入 token 与费用以可核验的终结回执为准。关联不到终结用量的记录保留预算预留。',
  '- 重复检查以同一业务阶段、工具、参数及可观察到的相同结果为依据。没有随请求带回结果的工具调用缺少这一归因依据。',
  '- 定价按 Luna 官方 Global Standard，30 分钟缓存写入，输入超过 272,000 token 时使用长上下文费率。推理 token 计入输出一次。 [模型费率](https://developers.openai.com/api/docs/models/gpt-6-luna) · [缓存费率](https://developers.openai.com/api/docs/guides/prompt-caching)',
  '- 档位覆盖按已核对的上游峰值从 64,000、128,000、256,000 token 判断。', '')
for (const row of wholeData.filter(x => x.case > 0)) {
  const crossed = [64000, 128000, 256000].filter(x => row.peakInput >= x)
  lines.push('- ' + row.trial + (crossed.length ? ' 覆盖 ' + crossed.map(tokens => (tokens / 1000) + 'k').join('、') : ' 未到 64k') + '。' +
    (row.stop ? '停止原因是' + row.stop + '。' : ''))
}
const covered = Math.max(0, ...wholeData.filter(row => row.case > 0).map(row => row.peakInput))
const uncovered = [64000, 128000, 256000].filter(tokens => tokens > covered)
if (uncovered.length) lines.push('- 本轮未覆盖 ' + uncovered.map(tokens => tokens / 1000 + 'k').join('、') + '。')
if (formal?.uncertain && !resumed) lines.push('- 全轮因存在无法核实用量的实发请求而暂停。')
}
const clean = real.map(row => ({
  trial: row.trial, group: row.group, sample: row.case, turn: row.turn, phase: row.phase, request: row.request, kind: row.kind,
  timeUTC: row.time, sent: row.sent, status: row.status, terminal: row.terminal, usageVerified: row.usageVerified,
  blocked: row.blocked, errorType: row.errorType, errorCode: row.errorCode, errorParam: row.errorParam,
  realKB: row.sent ? row.requestKB : undefined, preparedKB: row.preparedKB, toolKB: row.toolKB,
  pwshToolKB: row.pwshToolKB, additionalToolsKB: row.additionalToolsKB, outputKB: row.outputKB, imageKB: row.imageKB, replayedImageKB: row.replayedImageKB,
  replayedOutputKB: row.replayedOutputKB, imageRefs: row.imageRefs, tools: row.tools?.length,
  additionalTools: row.additionalTools, observedMounts: row.observedMounts,
  hostEstimate: row.hostInputTokens, wireReconstructionEstimate: row.contextTokensEstimate,
  hasPrev: row.hasPrev, previousRef: row.previousHash, session: row.sessionHash, input: row.units?.input,
  ordinary: row.units?.ordinary, cacheRead: row.units?.read, cacheWrite30m: row.units?.write30m, cacheWrite12h: row.units?.write12h,
  output: row.units?.output, reasoning: row.reasoning, requestedModel: row.requestModel ?? 'gpt-6-luna',
  model: row.actualModel, serviceTier: row.serviceTier, firstMs: row.firstMs,
  durationMs: row.durationMs, costUSD: row.costUSD, reservedUSD: row.reserveUSD, calls: row.calls?.map(call => call.method),
  business: row.business, searches: row.search, spillReadbacks: row.spillReadbacks,
  recoveredUsage: row.recoveredUsage, repeatedChecks: row.duplicateReads, errors: row.parameterErrors,
}))
const requestColumns = Object.keys(clean[0] ?? { trial: null, request: null, sent: null, status: null, realKB: null, costUSD: null })
const summaryColumns = Object.keys(data[0] ?? { trial: null, pass: null, sent: null, settledUSD: null })
await Promise.all([
  writeFile(join(root, 'report.md'), lines.join('\n') + '\n'),
  writeFile(join(root, 'requests.csv'), '\uFEFF' + csv(clean, requestColumns)),
  writeFile(join(root, 'summary.csv'), '\uFEFF' + csv(wholeData, summaryColumns)),
  ...(comparison ? [
    writeFile(join(root, 'pairs.json'), JSON.stringify({ pairs: comparison.pairResults, groups: comparison.groups,
      eligible: comparison.eligible }, null, 2) + '\n'),
    writeFile(join(root, 'phases.csv'), '\uFEFF' + csv(comparison.phaseRows,
      Object.keys(comparison.phaseRows[0] ?? { seed: null, phase: null, group: null, sent: null, kb: null }))),
  ] : []),
  writeFile(join(root, 'checks.json'), JSON.stringify(reported.map(({ result }) => ({
    trial: result.id, checks: result.checks ?? [], originalPassed: result.originalPassed, memory: result.memory, compaction: result.compaction,
  })), null, 2) + '\n'),
])
console.log(JSON.stringify({ report: join(root, 'report.md'), trials: data.length, requests: real.length,
  completed: formal?.complete ?? false, settledUSD: c.settled, pendingBoundUSD: c.held }))
