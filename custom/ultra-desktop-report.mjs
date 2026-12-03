/** Generate the pressure report from the desktop trace and scored workspace output. */
import assert from 'node:assert/strict'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { repository } from './desktop-automation.mjs'
import { ULTRA_MILESTONES } from './ultra-desktop-pressure.mjs'

const root = resolve(process.argv[2] ?? '.')
assert.equal(dirname(root).toLowerCase(), join(repository, '.cache').toLowerCase())
assert.match(basename(root), /^ultra-desktop-[a-z0-9-]+$/i)

async function json(...parts) {
  try { return JSON.parse(await readFile(join(root, ...parts), 'utf8')) }
  catch (error) { if (error?.code === 'ENOENT') return undefined; throw error }
}
async function journal(...parts) {
  const final = await json(...parts, 'requests.json')
  if (final) return final
  let lines
  try { lines = await readFile(join(root, ...parts, 'wire.ndjson'), 'utf8') }
  catch (error) { if (error?.code === 'ENOENT') return []; throw error }
  const entries = new Map()
  for (const part of lines.split('\n').filter(Boolean)) {
    try {
      const row = JSON.parse(part)
      entries.set(row.request, row)
    } catch (error) { if (!(error instanceof SyntaxError)) throw error }
  }
  return [...entries.values()]
}
const sum = (rows, read) => rows.reduce((total, row) => total + (read(row) ?? 0), 0)
const size = kb => kb == null ? '—' : kb >= 1000 ? (kb / 1000).toFixed(3) + ' MB' : kb.toFixed(3) + ' KB'
const money = usd => usd == null ? '—' : '$' + usd.toFixed(6)
const score = item => item ? item.passed + '/' + item.total : '—'
const sentSize = row => row.requestKB ?? 0

function aggregate(trial, rows, mode) {
  const sent = rows.filter(row => row.sent)
  const pending = sent.filter(row => mode !== 'local' && row.costUSD == null)
  const inputs = sent.filter(row => row.units?.input != null)
  const peaks = ULTRA_MILESTONES.map(target => {
    const first = inputs.find(row => row.units.input >= target)
    return { target, request: first?.request, phase: first?.phase, input: first?.units.input, kb: first?.requestKB }
  })
  const manual = sent.find(row => row.phase === 'manual_compaction')
  const after = sent.find(row => row.phase === 'ultra-recall-after')
  const resume = sent.find(row => row.phase === 'ultra-restart')
  const restartFollowup = sent.find(row => row.phase === 'ultra-restart_followup')
  const plain = sent.filter(row => /^ultra-followup-/.test(row.phase))
  const wire = [
    ['增量', row => row.hasPrev === true && !row.compaction],
    ['摘要', row => row.compaction],
    ['其他全量', row => row.hasPrev === false && !row.compaction],
  ].map(([stage, includes]) => {
    const matching = sent.filter(includes)
    return { stage, requests: matching.length, kb: sum(matching, sentSize), costUSD: sum(matching, row => row.costUSD) }
  })
  return { id: trial.id, mode, group: trial.group, complete: Boolean(trial.complete), pass: Boolean(trial.pass),
    count: sent.length, verified: mode === 'local' ? undefined : sent.length - pending.length,
    appEstimate: Math.max(0, ...sent.map(row => row.hostInputTokens ?? 0)),
    peak: Math.max(0, ...inputs.map(row => row.units.input)), peaks,
    totalKB: sum(sent, sentSize), wire, toolKB: sum(sent, row => row.toolKB),
    addedKB: sum(sent, row => row.additionalToolsKB), resultKB: sum(sent, row => row.outputKB),
    full: sent.filter(row => row.hasPrev === false).length, streamsResumed: sum(sent, row => row.streamResumes),
    requestsWithStreamResumes: sent.filter(row => row.streamResumes > 0).map(row => row.request),
    searches: sum(sent, row => row.calls?.filter(call => call.method === 'hub_search').length),
    readBacks: sum(sent, row => row.calls?.filter(call => call.spillRead).length),
    sourceReadBacks: sum(sent.filter(row => /^ultra-audit-(56|92)$/.test(row.phase)),
      row => row.calls?.filter(call => call.method === 'read' && !call.spillRead).length),
    audit: { passed: trial.audits?.filter(audit => audit.pass).length ?? 0, finished: trial.audits?.length ?? 0,
      failed: trial.audits?.filter(audit => !audit.pass).map(audit => audit.batch) ?? [] },
    before: trial.before, after: trial.after, quiet: trial.quiet, image: trial.image, memory: trial.memory,
    auditRechecked: trial.auditRechecked,
    recovery: trial.recovery, continuedAt: trial.continuedAt, continuationMethod: trial.continuationMethod,
    artifact: trial.artifact, restart: trial.restart, restartRetried: trial.restartRetried,
    automatic: sent.filter(row => row.compaction && row.phase !== 'manual_compaction').length,
    compact: manual && { request: manual.request, kb: manual.requestKB, input: manual.units?.input,
      afterInput: after?.units?.input, afterKB: after?.requestKB, resultsKB: manual.replayedOutputKB, imagesKB: manual.replayedImageKB,
      afterResultsKB: after?.replayedOutputKB, afterImagesKB: after?.replayedImageKB, costUSD: manual.costUSD },
    followups: { count: plain.length, imagesKB: sum(plain, row => row.replayedImageKB),
      resultsKB: sum(plain, row => row.replayedOutputKB) },
    restore: resume && { full: !resume.hasPrev, kb: resume.requestKB, oldResultsKB: resume.replayedOutputKB,
      oldImagesKB: resume.replayedImageKB, nextKB: restartFollowup?.requestKB, nextLinked: restartFollowup?.hasPrev },
    input: sum(inputs, row => row.units.input), cacheRead: sum(inputs, row => row.units.read),
    cacheWrite30m: sum(inputs, row => row.units.write30m), cacheWrite12h: sum(inputs, row => row.units.write12h),
    output: sum(inputs, row => row.units.output), reasoning: sum(inputs, row => row.reasoning),
    elapsedMs: trial.elapsedMs, cost: mode === 'local' ? undefined : sum(sent, row => row.costUSD),
    rebuildsAfterRejection: sent.filter(row => row.recoveryHeld).length,
    pending: pending.map(row => ({ request: row.request, phase: row.phase, code: row.errorCode ?? row.errorType,
      status: row.status, kb: row.requestKB, reserved: row.reserveUSD })),
    held: sum(pending, row => row.reserveUSD), blocked: trial.blocked, failure: trial.failure,
  }
}
const folders = (await readdir(root, { withFileTypes: true })).filter(item => item.isDirectory() &&
  /^ultra-(?:(?:preflight|live)-[AB]$|local-[AB]-[a-z0-9]+$)/i.test(item.name))
const records = []
for (const { name: id } of folders) {
  const mode = id.startsWith('ultra-local-') ? 'local' : id.startsWith('ultra-live-') ? 'live' : 'preflight'
  const rows = [...await journal(id), ...await journal(id, 'resume'), ...await journal(id, 'resume-paced')]
  const recorded = await json(id, 'resume-paced', 'verdict.json') ?? await json(id, 'resume', 'verdict.json') ??
    await json(id, 'verdict.json') ?? { id, group: id.split('-')[2] }
  const check = await json(id, 'audit-recheck.json')
  const verdict = check?.verified ? {
    ...recorded, pass: check.pass, recovery: check.recovery, auditRechecked: check.batch.batch,
    audits: recorded.audits.map(audit => audit.batch === check.batch.batch ? check.batch : audit),
    memory: { ...recorded.memory, recall: { ...recorded.memory.recall, sourced: check.recallSourceKeys,
      directSourceCount: recorded.memory.recall.sourced.length } },
  } : recorded
  records.push({ ...aggregate(verdict, rows, mode), rows })
}
const local = records.filter(row => row.mode === 'local')
const live = records.filter(row => row.mode === 'live')
const paid = records.filter(row => row.mode !== 'local')
const preflight = await json('ultra-preflight.json')
const plan = await json('ultra-plan.json')
const memory = await json('memory-diagnostic.json')
const a = live.find(row => row.group === 'A')
const b = live.find(row => row.group === 'B')
const pairCompleted = Boolean(a?.complete && b?.complete)
const comparable = pairCompleted && a.pass && b.pass && !a.pending.length && !b.pending.length
const lines = ['# DeepSeek Harness 超长程压力测试', '',
  (plan.plainHistory ? '本轮使用 B 的 Hub 配置、纯 JSONL 和当前会话路径提示。复用上一轮已核验的 Luna 日志校准。' :
    'A 使用当前 Hub。B 使用中英检索、预测提示、精简声明和长文本预览。') +
  '真实会话使用 GPT-6 Luna、medium 推理和 Responses 增量，在独立后台桌面核对 ' +
  plan.batches + ' 批合成记录，模型请求目标为至少 ' + plan.minimumRequests + ' 条和输入峰值 ' + plan.targetInput.toLocaleString('en-US') + ' token。',
  '', '独立硬上限 $' + plan.hardCapUSD + '。实发 ' + sum(paid, row => row.count) + ' 条' +
  (plan.plainHistory ? '。' : '，含预检 ' + sum(paid.filter(row => row.mode === 'preflight'), row => row.count) + ' 条。') +
  '按核验用量计算费用 ' + money(sum(paid, row => row.cost)) +
  '，待核验预留 ' + money(sum(paid, row => row.held)) + '。' + (plan.plainHistory ? '' : '真实预检' +
    (preflight?.pass ? '通过。' : '待确认。')), '',
  '## 整体结果', '', '| 环境 | 组 | 请求 | 输入峰值 token | 批次通过 | 压缩前回忆 | 压缩后回忆 | 重启续接 | 实发大小 | 核验费用 |',
  '|---|---|---:|---:|---:|---:|---:|---|---:|---:|']
for (const trial of [...local, ...live]) {
  const audits = trial.complete ? trial.audit.passed + '/' + plan.batches
    : trial.audit.finished ? trial.audit.passed + '/' + trial.audit.finished + '（部分批次）' : '待评分'
  lines.push('| ' + [trial.mode === 'local' ? '本机模拟' : 'Luna', trial.group, trial.count,
    trial.peak.toLocaleString('en-US'), audits, score(trial.before), score(trial.after),
    trial.restart == null ? '—' : trial.restart ? '通过' : '未通过', size(trial.totalKB), money(trial.cost)].join(' | ') + ' |')
}
lines.push('', '本机输入 token 来自 Host 估算及模拟回执。Luna 输入 token 通过上游终结用量核对。')
if (pairCompleted) {
  const usageConfirmed = !a.pending.length && !b.pending.length
  lines.push('', '两组跑完同一用例。B−A 请求差 ' + (b.count - a.count) + ' 条，发送差 ' + size(b.totalKB - a.totalKB) +
    '，已核验费用差 ' + money(b.cost - a.cost) + '。' + (usageConfirmed ? '两组用量均已核验。' : '待核验请求保留独立预留。'))
}
if (plan.plainHistory) {
  lines.push('', '## JSONL 原文回查', '',
    '本轮在早期会话加入三项只存在于对话原文的登记值。提交摘要后按摘要实际遗漏选取核验项。问题只问事实。',
    '本机模拟摘要固定省略这些登记值和八项旧事实，用真实文件工具验证路径和回读。Luna 组使用实际生成的摘要。')
  for (const trial of [...local, ...live].filter(item => item.memory)) {
    const record = trial.memory
    const previous = record.recall
    lines.push('', '- ' + (trial.mode === 'local' ? '本机模拟' : 'Luna') + ' 保存摘要时的 JSONL 为 ' +
      size(record.diskKB) + '。原始摘要及保留尾部共遗漏 ' + record.omitted.length + ' 项预埋事实。')
    if (previous) lines.push('  八项回忆中，从会话目录工具结果核对到 ' + previous.sourced.length + ' 项。' +
      (previous.directSourceCount === undefined ? '' : '直接搜索结果包含 ' + previous.directSourceCount + ' 项，其余经关联的落盘结果读回。') +
      '此轮发出 ' + previous.requests + ' 条，查回结果占 ' + size(previous.resultKB) + '。')
    lines.push('', '| 阶段 | 事实 | 结果 | 同会话查找 | 请求 | 发出 | 工具结果 |',
      '|---|---|---|---:|---:|---:|---:|')
    for (const probe of record.probes) {
      lines.push('| ' + [probe.phase, probe.key, probe.pass ? '通过' : probe.completed ? '未通过' : '中断',
        probe.ownCalls, probe.requests, size(probe.transferredKB), size(probe.resultKB)].join(' | ') + ' |')
    }
  }
  lines.push('', '历史 B 在原八项压缩后回忆上为 0/8，那个问题要求模型保持工具闲置。当前问题允许按需回查，结果用来观察回查能力。')
}
const recovery = await json('ultra-recovery-started.json')
const parent = await json('ultra-live-A', 'parent-diagnostic.json')
if (recovery && parent?.matchedParent) {
  lines.push('', 'A 第 96 条收到工具结果的输入校验错误。只读回查父响应显示其保存了对应工具调用。保留该条全额预留，A 载入原会话继续。B 在独立工作区与 A 的恢复阶段并行，耗时受并行执行影响。')
}
const timeout = plan.plainHistory ? await json('ultra-live-B', 'timeout-diagnostic.json') : undefined
if (timeout) {
  const firstRestart = await json('ultra-live-B', 'resume', 'started.json')
  lines.push('', '第 ' + timeout.request + ' 条在桌面端流超时。回查显示上游仍在排队，随后取消该响应并保留用量预留。' +
    (firstRestart ? '从原会话第 ' + firstRestart.turn + ' 批续跑，恢复段使用普通流式请求。' : ''))
  const paced = await json('ultra-live-B', 'resume-paced', 'started.json')
  if (paced) {
    lines.push('', '第 206 条响应流结束，上游回查为失败，桌面记录为限流。之后从原会话第 ' + paced.turn +
      ' 批续跑，长上下文请求的发送间隔增加到至少 ' + paced.minimumLongRequestGapMs / 1000 + ' 秒。')
  }
}
if (b?.auditRechecked) {
  lines.push('', '第 ' + b.auditRechecked + ' 批的读取与答复跨越恢复段。按原会话和合并请求记录复核，回执正确。' +
    '原始计分及复核证据均已保存。 [批次复核](ultra-live-B/audit-recheck.json)')
}
if (b?.restartRetried) {
  lines.push('', 'B 首次重启时桌面 Host 退出，生成请求尚未发送。之后在原会话补做两次文字核验，' +
    (b.restart ? '确认先全量重建再恢复增量。' : '重启验收未通过。'))
}
lines.push('', '## 首次跨过各档', '', '| 组 | 输入档位 | 请求编号 | 实际输入 token | 该请求发送量 |',
  '|---|---:|---:|---:|---:|')
for (const trial of live.length ? live : local) {
  for (const peak of trial.peaks) {
    lines.push('| ' + [trial.group, peak.target.toLocaleString('en-US'), peak.request ?? '—',
      peak.input?.toLocaleString('en-US') ?? '—', size(peak.kb)].join(' | ') + ' |')
  }
}
if (pairCompleted || plan.plainHistory && live.some(row => row.complete)) {
  lines.push('', '## 按发送阶段核对', '',
    '| 组 | 阶段 | 请求 | 发送大小 | 核验费用 |', '|---|---|---:|---:|---:|')
  for (const trial of live) {
    for (const part of trial.wire) {
      lines.push('| ' + [trial.group, part.stage, part.requests, size(part.kb), money(part.costUSD)].join(' | ') + ' |')
    }
  }
  lines.push('', '| 组 | 顶层工具声明 | 追加工具声明 | 工具结果 |',
    '|---|---:|---:|---:|')
  for (const trial of live) {
    lines.push('| ' + [trial.group, size(trial.toolKB), size(trial.addedKB), size(trial.resultKB)].join(' | ') + ' |')
  }
}
lines.push('', '## 压缩、复用与重启', '', '| 组 | 摘要输入 token | 摘要发送量 | 压缩后首条输入 token | 摘要重带结果 / 图像 |',
  '|---|---:|---:|---:|---:|')
for (const trial of live.length ? live : local) {
  if (!trial.compact) continue
  const compact = trial.compact
  lines.push('| ' + [trial.group, compact.input, size(compact.kb), compact.afterInput ?? '—',
    size(compact.resultsKB) + ' / ' + size(compact.imagesKB)].join(' | ') + ' |')
}
for (const trial of (live.length ? live : local).filter(row => row.compact)) {
  lines.push('', '- ' + trial.group + ' 组压缩后重建首条 ' + size(trial.compact.afterKB) + '，重带旧结果 / 图片 ' +
    size(trial.compact.afterResultsKB) + ' / ' + size(trial.compact.afterImagesKB) + '。')
}
if (memory?.length) {
  lines.push('', '落盘原会话的事实核对', '',
    '| 组 | 被压缩原文含事实 | 模型原始摘要含事实 | 保存的替换消息含事实 | 续聊回答为 null |',
    '|---|---:|---:|---:|---:|')
  for (const row of memory) {
    lines.push('| ' + [row.group, row.sourceFacts.length, row.rawFacts.length, row.checkpointFacts.length,
      row.answeredNull.length].join(' | ') + ' |')
  }
  lines.push('', 'B 的八项事实在摘要生成时已遗漏。原始摘要输出、保存后的摘要和替换消息的核对结果一致。' +
    '单对样本能够定位丢失环节，具体诱因仍待验证。 [事实核对](memory-diagnostic.json)')
}
for (const trial of live.length ? live : local) {
  const oldResults = trial.followups.count ? size(trial.followups.resultsKB) + ' / ' + size(trial.followups.imagesKB) : '—'
  lines.push('', '- ' + trial.group + ' 组文本追问旧结果 / 图片 ' + oldResults +
    '。重启首次发送 ' + size(trial.restore?.kb) + '，重带旧结果 / 图片 ' + size(trial.restore?.oldResultsKB) + ' / ' +
    size(trial.restore?.oldImagesKB) + '，下一次发送 ' + size(trial.restore?.nextKB) + '。全量请求 ' + trial.full +
    ' 条，搜索 ' + trial.searches +
    ' 次，落盘读回 ' + trial.readBacks + ' 次，日志源文件回读 ' + trial.sourceReadBacks +
    ' 次，自动摘要 ' + trial.automatic + ' 次。')
  if (trial.requestsWithStreamResumes.length) {
    lines.push('  请求 ' + trial.requestsWithStreamResumes.map(request => '#' + request).join('、') +
      ' 共尝试续接 ' + trial.streamsResumed + ' 次，沿用原响应。')
  }
  if (trial.continuedAt) lines.push('  第 ' + trial.continuedAt + ' 批恢复核对 ' + (trial.recovery ? '通过' : '待确认') + '。')
  if (trial.mode === 'live') {
    const rate = trial.input ? (trial.cacheRead * 100 / trial.input).toFixed(2) + '%' : '—'
    lines.push('  缓存命中 ' + rate + '，缓存读 ' + trial.cacheRead + '，缓存写 ' + trial.cacheWrite30m +
      '，输出 ' + trial.output + ' token。')
  }
  for (const row of trial.pending) {
    lines.push('  请求 #' + row.request + ' 在 ' + row.phase + ' 待核验，用量预留 ' + money(row.reserved) +
      '。连接状态 ' + (row.code ?? row.status ?? '待确认') + '。')
  }
  if (trial.failure || trial.blocked) lines.push('  停止记录 ' + (trial.failure ?? trial.blocked) + '。')
}
lines.push('', '体积为发给模型路由的 JSON，图片可以内嵌在工具结果中。本机模拟与真实请求使用不同的用量来源。推理 token 计入输出。',
  '', '[Luna 费率](https://developers.openai.com/api/docs/models/gpt-6-luna) · [后台流式续接](https://developers.openai.com/api/docs/guides/background)', '')
const list = records.flatMap(trial => trial.rows.map(row => ({
  trial: trial.id, mode: trial.mode, group: trial.group, phase: row.phase, request: row.request, sent: row.sent,
  timeUTC: row.time, status: row.status, terminal: row.terminal, hasPrev: row.hasPrev, compaction: row.compaction,
  sentKB: row.requestKB, topToolsKB: row.toolKB, addedToolsKB: row.additionalToolsKB, toolOutputKB: row.outputKB,
  imageKB: row.imageKB, replayedOutputKB: row.replayedOutputKB, replayedImageKB: row.replayedImageKB,
  inputTokens: row.units?.input, cacheRead: row.units?.read, cacheWrite30m: row.units?.write30m, cacheWrite12h: row.units?.write12h,
  ordinary: row.units?.ordinary, outputTokens: row.units?.output, reasoningTokens: row.reasoning,
  model: row.actualModel, usageVerified: row.usageVerified, durationMs: row.durationMs,
  costUSD: row.costUSD, reservedUSD: row.reserveUSD, streamResumes: row.streamResumes, recoveredUsage: row.recoveredUsage,
  recoveryHeld: row.recoveryHeld, downstreamStatus: row.downstreamStatus,
  error: row.errorCode ?? row.errorType, blocked: row.blocked, toolMethods: row.calls?.map(call => call.method).join(' '),
})))
const keys = Object.keys(list[0] ?? { trial: null, mode: null, request: null, sentKB: null, costUSD: null })
const csv = row => keys.map(key => '"' + String(row[key] ?? '').replaceAll('"', '""') + '"').join(',')
await Promise.all([
  writeFile(join(root, 'report.md'), lines.join('\n')),
  writeFile(join(root, 'requests.csv'), '\uFEFF' + [keys.join(','), ...list.map(csv), ''].join('\r\n')),
  writeFile(join(root, 'summary.json'), JSON.stringify({ comparable, pairCompleted, trials: records.map(({ rows, ...trial }) => trial) }, null, 2) + '\n'),
])
console.log(JSON.stringify({ report: join(root, 'report.md'), comparable, paidRequests: sum(paid, row => row.count),
  costUSD: sum(paid, row => row.cost), heldUSD: sum(paid, row => row.held) }))
