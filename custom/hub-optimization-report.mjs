/** Summarize the paired Hub comparison from the measured desktop ledger. */
const phases = [
  'inventory', 'ledger', 'previews_v1', 'visual_review', 'revision', 'revision_review',
  'memory_before', 'manual_compaction', 'package', 'memory_after', 'text_followup',
]
const discoveries = ['inventory', 'ledger', 'visual_review', 'package']
const sum = (rows, field) => rows.reduce((total, row) => total + (row[field] ?? 0), 0)

function phaseSummary(trial, phase) {
  const rows = trial?.rows.filter(row => row.sent && row.phase === phase) ?? []
  if (!rows.length) return undefined
  return {
    sent: rows.length, kb: sum(rows, 'requestKB'), fixedKB: sum(rows, 'toolKB'),
    addedKB: sum(rows, 'additionalToolsKB'), resultKB: sum(rows, 'outputKB'), imageKB: sum(rows, 'imageKB'),
    replayedResultKB: sum(rows, 'replayedOutputKB'), replayedImageKB: sum(rows, 'replayedImageKB'),
    searches: sum(rows, 'search'), readbacks: sum(rows, 'spillReadbacks'),
    cacheRead: rows.reduce((total, row) => total + (row.units?.read ?? 0), 0),
    cacheWrite: rows.reduce((total, row) => total + (row.units?.write30m ?? 0) + (row.units?.write12h ?? 0), 0),
    output: rows.reduce((total, row) => total + (row.units?.output ?? 0), 0),
    cost: sum(rows, 'costUSD'), unsettled: rows.filter(row => row.costUSD == null).length,
    complete: phase === 'manual_compaction' ? Boolean(trial.result.compaction?.committed)
      : Boolean(trial.result.turns?.find(turn => turn.phase === phase)?.settled),
  }
}

export function renderOptimizationReport(offline, ranking, preflight, formal, trials, data, overall, { size, money, diagnostics }) {
  const project = trials.filter(({ result }) => result.seed > 0)
  const groups = {}
  for (const name of ['A', 'B']) {
    const rows = data.filter(row => row.case > 0 && row.group === name)
    const passes = rows.filter(row => row.pass && row.checksPassed === 30).length
    const cost = sum(rows, 'settledUSD')
    const input = sum(rows, 'input')
    const read = sum(rows, 'cacheRead')
    groups[name] = { trials: rows.length, passes, cost, costPerSuccess: passes > 0 ? cost / passes : null,
      input, read, cacheRate: input ? read / input : null, write30m: sum(rows, 'cacheWrite30m'), write12h: sum(rows, 'cacheWrite12h'),
      output: sum(rows, 'output'), reasoning: sum(rows, 'reasoning'),
      ordinaryUSD: sum(rows, 'ordinaryUSD'), readUSD: sum(rows, 'cacheReadUSD'), writeUSD: sum(rows, 'cacheWriteUSD'),
      outputUSD: sum(rows, 'outputUSD') }
  }
  const pairResults = [1, 2, 3].map(seed => {
    const a = project.find(trial => trial.result.seed === seed && trial.result.group === 'A')
    const b = project.find(trial => trial.result.seed === seed && trial.result.group === 'B')
    const metrics = t => t && data.find(row => row.trial === t.result.id)
    const completed = t => Boolean(t?.result.turns?.filter(turn => turn.settled).length === 10 && t.result.compaction?.committed)
    const group = t => t && {
      ...metrics(t), complete: completed(t), coveredSearches: discoveries.filter(phase =>
        t.rows.some(row => row.phase === phase && row.calls?.some(call => call.chineseSearch))).length,
      followupReplayKB: sum(t.rows.filter(row => ['memory_after', 'text_followup'].includes(row.phase)), 'replayedOutputKB'),
      followupImageKB: sum(t.rows.filter(row => ['memory_after', 'text_followup'].includes(row.phase)), 'replayedImageKB'),
    }
    const A = group(a)
    const B = group(b)
    return { seed, A, B, phases: phases.map(phase => ({ phase, A: phaseSummary(a, phase), B: phaseSummary(b, phase) })) }
  })
  const eligible = Boolean(formal?.complete && !formal.uncertain && pairResults.every(({ A, B }) =>
    A?.complete && B?.complete && A.pendingRequests === 0 && B.pendingRequests === 0 &&
    A.coveredSearches === 4 && B.coveredSearches === 4 && B.checksPassed === 30 &&
    Number.isInteger(A.recallAfter) && Number.isInteger(B.recallAfter) && B.recallAfter >= A.recallAfter &&
    B.followupReplayKB === 0 && B.followupImageKB === 0) &&
    groups.A.costPerSuccess != null && groups.B.costPerSuccess != null && groups.B.costPerSuccess <= groups.A.costPerSuccess &&
    Object.values(offline.optimization.stages).some(stage => stage.pass && stage.B?.kb < stage.A?.kb))
  const lines = [
    '# DeepSeek Harness 检索和分阶段精简实测', '',
    'A 为当前 Hub，B 为通过本机验收的候选 Hub。B 启用阶段为 ' + (offline.optimization.enabled.join('、') || '待确认') + '。', '',
    '本机验收 ' + (offline.pass ? '通过' : '未通过') + '。付费预检 ' +
      (preflight ? (preflight.pass ? '通过' : '未通过') : '待执行') + '。正式会话已启动 ' + project.length + '/6。', '',
    '全轮已结算估算 ' + money(overall.settled) + '，保留预留 ' + money(overall.held) +
      '，待结算 ' + overall.unsettled + ' 条，硬上限 $5。', '',
    '## 检索与本机精简量', '',
    '| 120 条固定题 | A | B |', '|---|---:|---:|',
  ]
  for (const [category, title] of Object.entries({ zh: '中文业务前四命中', en: '英文业务前四命中', skill: 'Skill 前四命中',
    exact: '精确查询首位命中', unsupported: '无匹配仍给候选' })) {
    const stats = ranking.stats[category]
    const field = category === 'unsupported' ? 'returned' : category === 'exact' ? 'first' : 'hit4'
    lines.push('| ' + title + ' | ' + stats.A[field] + '/' + stats.A.count + ' | ' + stats.B[field] + '/' + stats.B.count + ' |')
  }
  lines.push('', '| 同一后台模拟流程 | A | 单项候选 | 差额 | 验收 |', '|---|---:|---:|---:|---|')
  for (const [key, title] of Object.entries({ mount: '验片新增挂载声明', declarations: '日常七项固定声明', retention: '三项长文本结果' })) {
    const { A, B, pass } = offline.optimization.stages[key]
    lines.push('| ' + [title, size(A.kb), size(B.kb), size(A.kb - B.kb), pass ? '通过' : '待验证'].join(' | ') + ' |')
  }
  lines.push('', '## 三对真实任务', '',
    '| 素材 | 组 | 评分 | 完成十轮 | 实发 | 体积 | 已结算估算 | 回忆后 | 中文业务检索 |', '|---|---|---:|---|---:|---:|---:|---:|---:|')
  for (const { seed, A, B } of pairResults) {
    for (const [name, row] of [['A', A], ['B', B]]) {
      const grade = row?.checksPassed == null ? '—' : row.checksPassed + '/30' +
        (row.originalChecksPassed == null || row.originalChecksPassed === row.checksPassed ? '' : '（初评 ' + row.originalChecksPassed + '）')
      lines.push('| ' + [seed, name, grade,
        row ? (row.complete ? '是' : '未完成') : '待启动', row?.sent ?? '—', row ? size(row.outputKB) : '—',
        row ? money(row.settledUSD) : '—', row?.recallAfter == null ? '—' : row.recallAfter + '/4', row?.coveredSearches ?? '—'].join(' | ') + ' |')
    }
  }
  lines.push('')
  for (const [name, g] of Object.entries(groups)) {
    lines.push('- ' + name + ' 组成功 ' + g.passes + '/' + g.trials + '。正式尝试费用合计 ' +
      money(g.cost) + '，每次成功交付 ' + (g.costPerSuccess == null ? '暂无成功样本' : money(g.costPerSuccess)) + '。')
  }
  lines.push('', '| 组 | 缓存读 / 输入 token | 缓存命中率 | 30 分钟 / 12 小时写入 token | 输出 token | 普通输入 / 缓存读 / 写入 / 输出费用 |',
    '|---|---:|---:|---:|---:|---:|')
  for (const [name, g] of Object.entries(groups)) {
    lines.push('| ' + [name, g.read + ' / ' + g.input, g.cacheRate == null ? '—' : (100 * g.cacheRate).toFixed(2) + '%',
      g.write30m + ' / ' + g.write12h, g.output,
      [g.ordinaryUSD, g.readUSD, g.writeUSD, g.outputUSD].map(money).join(' / ')].join(' | ') + ' |')
  }
  lines.push('', '## 业务阶段', '',
    '| 素材 | 阶段 | A 实发 | B 实发 | 已配对节省 | A / B 搜索 | A / B 落盘读回 |',
    '|---|---|---:|---:|---:|---:|---:|')
  const phaseRows = []
  for (const pair of pairResults) {
    for (const row of pair.phases) {
      if (!row.A && !row.B) continue
      const { A, B } = row
      const saving = A?.complete && B?.complete ? A.kb - B.kb : undefined
      lines.push('| ' + [pair.seed, row.phase, A ? size(A.kb) : '—', B ? size(B.kb) : '—',
        saving === undefined ? '—' : size(saving), (A?.searches ?? '—') + ' / ' + (B?.searches ?? '—'),
        (A?.readbacks ?? '—') + ' / ' + (B?.readbacks ?? '—')].join(' | ') + ' |')
      for (const name of ['A', 'B']) if (row[name]) phaseRows.push({ seed: pair.seed, phase: row.phase, group: name, ...row[name] })
    }
  }
  if (phaseRows.length === 0) lines.push('| — | 正式任务待启动 | — | — | — | — | — |')
  const completePairs = pairResults.filter(pair => pair.A?.complete && pair.B?.complete && !pair.A.pendingRequests && !pair.B.pendingRequests)
  lines.push('', '完成并结清的配对 ' + completePairs.length + '/3。各组成功交付费用包含该组已结算的正式尝试，完整配对的差额以同一份素材为准。')
  for (const pair of completePairs) {
    lines.push('- 素材 ' + pair.seed + ' 的 B 组实发少 ' + (pair.A.sent - pair.B.sent) + ' 条，少 ' + size(pair.A.outputKB - pair.B.outputKB) +
      '，费用差 B−A 为 ' + money(pair.B.settledUSD - pair.A.settledUSD) + '。')
  }
  const pending = project.flatMap(trial => trial.rows).filter(row => row.sent && row.costUSD == null)
  if (pending.length || diagnostics.some(item => item.checkpoint)) lines.push('', '## 中断与摘要复核', '')
  for (const row of pending) {
    const lookup = diagnostics.find(item => item.trial === row.trial)?.terminal?.lookup
    lines.push('- ' + row.trial + ' 第 ' + row.request + ' 条在 ' + row.phase + ' 实发 ' + size(row.requestKB) +
      '，HTTP ' + (row.status ?? '未回报') + '，连接错误 ' + (row.errorCode ?? row.errorType ?? '未回报') + '。' +
      (lookup?.length ? '响应 ID 回查状态为 ' + lookup.map(item => item.http ?? item.code ?? item.error).join('、') + '。' : '') +
      '保留预留 ' + money(row.reserveUSD) + '。')
  }
  for (const item of diagnostics) {
    if (!item.checkpoint) continue
    const omitted = Object.entries(item.checkpoint.kept).filter(([, kept]) => !kept).map(([fact]) => fact)
    if (omitted.length && item.checkpoint.inSummaryRegion) {
      lines.push('- ' + item.trial + ' 的原始交接消息在摘要覆盖范围内，摘要遗漏 ' + omitted.join('、') + '。')
    }
  }
  lines.push('', '## 启用判定', '', eligible ? '三对通过启用条件。' : '当前证据未达到启用条件。候选沿用隔离配置。', '')
  for (const trial of data.filter(row => row.stop)) lines.push('- ' + trial.trial + ' · ' + trial.stop)
  lines.push('', '体积按最终发送 JSON 计量，以 KB 或 MB 表示。工具结果可内嵌图片。费用按核验的普通输入、缓存读写和输出 token 估算。推理 token 已计入输出。')
  return { lines, pairResults, groups, phaseRows, eligible }
}
