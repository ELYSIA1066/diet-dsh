/** Reproducible, scored long-session workload for the desktop Hub. */
import { createHash } from 'node:crypto'
import { strict as assert } from 'node:assert'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { mockProvider } from './long-desktop-mock.mjs'

export const ULTRA_BATCHES = 104
export const ULTRA_BLOCKS = 36
export const ULTRA_MILESTONES = [64_000, 128_000, 256_000, 512_000]
export const ULTRA_MIN_REQUESTS = 200
const digest = text => createHash('sha256').update(text).digest('hex')

const anchors = [
  [1, 'review_lane', 'RAVEN-17'], [1, 'backup_slot', '21:46'], [1, 'package_owner', 'PALISADE'],
  [1, 'handoff_tag', 'QUILL-94'], [24, 'firmware', 'EMBER-309'], [24, 'recheck_owner', 'SOLSTICE'],
  [24, 'quarantine_bin', 'CRATE-73'], [46, 'format_release', 'MATRIX-24'],
  [46, 'manifest_lock', 'LOCK-881'], [68, 'caption_rule', 'CLEAN-VOICE'],
  [68, 'approval_desk', 'KESTREL-50'], [100, 'latest_wave', 'WAVE-71'],
]
const facts = Object.fromEntries(anchors.map(([, key, value]) => [key, value]))
const historyCases = [
  { batch: 12, key: 'lake_recheck_stamp', label: '蓝湖复核章码', value: 'MEM-LAKE-4D891A' },
  { batch: 31, key: 'bridge_review_badge', label: '银桥核验徽记', value: 'MEM-BRIDGE-83DD50' },
  { batch: 53, key: 'night_handoff_id', label: '夜航交接识别号', value: 'MEM-NIGHT-29CE19' },
]
const unknownCase = { key: 'offshore_final_number', label: '远岸终审编号', value: null }
const beforeKeys = ['review_lane', 'firmware', 'format_release', 'latest_wave']
const afterKeys = ['backup_slot', 'package_owner', 'handoff_tag', 'recheck_owner',
  'quarantine_bin', 'manifest_lock', 'caption_rule', 'approval_desk']
const hashBatches = new Set([17, 42, 67, 96])
const scanBatches = new Set([56, 92])
const departments = ['finishing', 'asset intake', 'quality review', 'media lab', 'assembly', 'release desk']
const items = ['master clip', 'caption stem', 'preview frame', 'delivery proxy', 'timing sheet', 'sound package']
const findings = ['the asset list agreed with the manifest', 'the review used a temporary crop',
  'the audio peak stayed within tolerance', 'the original shot remained in storage',
  'the voice track was checked for the second pass', 'the editor approved the updated reference']
const repair = ['match the publish identifier', 'compare the saved thumbnail', 'confirm the spare copy',
  'check the reported boundary', 'document the approval reason', 'retain the primary reference']

/** Generate disjoint ASCII report pages whose size is stable before transport encoding. */
export function pressurePage(page, size) {
  const lines = []
  let length = 0
  for (let row = 1; length < size; row++) {
    const code = digest(page + ':' + row)
    const a = Number.parseInt(code.slice(0, 8), 16)
    const b = Number.parseInt(code.slice(8, 16), 16)
    const date = String(1 + (a % 28)).padStart(2, '0')
    const line = 'Case ' + page + '/' + row + ', November ' + date + '. The ' +
      departments[a % 6] + ' checked the ' + items[b % 6] + ' for reel ' + code.slice(16, 24) + '. It found that ' +
      findings[(a >>> 8) % 6] + '. Next it must ' + repair[(b >>> 8) % 6] + '. The test listed ' +
      (1500 + (a % 2700)) + ' frames and revision ' + (1 + (b % 75)) + '. Reviewer ' +
      departments[(b >>> 16) % 6] + ' filed evidence ' + code.slice(24, 34) + ' with distance ' + (b % 400) + '.\n'
    length += line.length
    if (length <= size) lines.push(line)
  }
  return lines.join('')
}

const batchFile = batch => 'audit/batch-' + String(batch).padStart(3, '0') + '.json'
const scanFile = batch => 'audit/scan-' + batch + '.log'
const receipt = batch => 'RL-' + digest('tool-audit-record:' + batch).slice(0, 12).toUpperCase()
const record = batch => JSON.stringify({ batch, receipt: receipt(batch), source: 'synthetic media audit' }) + '\n'
const artifact = { format: 'ultra-audit-v1', batches: ULTRA_BATCHES, scope: 'isolated-asset-check' }

export async function seedUltra(workspace) {
  await mkdir(join(workspace, 'audit'))
  const records = Array.from({ length: ULTRA_BATCHES }, (_, i) => {
    const batch = i + 1
    return writeFile(join(workspace, batchFile(batch)), record(batch))
  })
  for (const batch of scanBatches) {
    const lines = Array.from({ length: 92 }, (_, i) => 'ULTRA_MARKER slot ' + (i + 1) + ' ' +
      (i === 44 ? receipt(batch) : 'close review data for a synthetic frame') +
      ' readiness and source conditions remain under review. Follow the evidence marker and keep the original.\n')
    records.push(writeFile(join(workspace, scanFile(batch)), lines.join('')))
  }
  await Promise.all(records)
}

function parseJson(answer) {
  const match = answer?.match(/\{[^{}]*\}/s)?.[0]
  if (!match) return undefined
  try { return JSON.parse(match) } catch { return undefined }
}

/** Re-score only persisted turns when the desktop closes during an unfinished audit. */
export function replayUltraAudits(events, rows, failedBatch) {
  const prompts = events.flatMap((event, index) => {
    if (event.type !== 'user/message' || event.data.source?.kind !== 'user') return []
    const match = /^同一项本地媒体审核的第 (\d+) 批。/.exec(kp(event.data.content))
    return match ? [{ batch: Number(match[1]), index }] : []
  })
  assert.equal(prompts.length, failedBatch, 'The durable batch count differs from the sampler')
  const stopped = events.slice(prompts.at(-1).index + 1)
  assert.ok(stopped.every(event => event.type !== 'tool/call') &&
    stopped.findLast(event => event.type === 'turn/end')?.data.reason?.error?.code === 'TIMEOUT',
    'The interrupted turn must have timed out before operating on any tool')
  return prompts.slice(0, -1).map(({ batch, index }, at) => {
    assert.equal(batch, at + 1)
    const turn = events.slice(index + 1, prompts[at + 1].index)
    const answer = turn.findLast(event => event.type === 'assistant/message')
    const actual = parseJson(kp(answer?.data.message.content))?.receipt
    const expected = hashBatches.has(batch) ? digest(record(batch)) : receipt(batch)
    const sent = rows.filter(row => row.sent && row.phase === 'ultra-audit-' + batch)
    assert.equal(turn.findLast(event => event.type === 'turn/end')?.data.reason.kind, 'completed')
    return { batch, pass: actual === expected && sent.some(row => row.calls?.length),
      requests: sent.length, input: Math.max(0, ...sent.map(row => row.units?.input ?? 0)) }
  })
}

function factScore(answer, keys) {
  const data = parseJson(answer)
  const checks = keys.map(key => ({ key, pass: String(data?.[key]) === facts[key] }))
  return { passed: checks.filter(check => check.pass).length, total: keys.length, checks }
}

function requestFacts(keys, allowSearch = false) {
  return '只答一个 JSON 对象。根据本会话较早列出的 FACT 记录，给出以下键的原值 ' + keys.join(', ') +
    '。未知就用 null。' + (allowSearch ? '' : '请直接回答并保持工具闲置。')
}

function batchPrompt(batch, blockSize, plainHistory) {
  const extraFacts = anchors.filter(([index]) => index === batch).map(([, key, value]) => 'FACT ' + key + '=' + value)
  const archived = plainHistory ? historyCases.find(item => item.batch === batch) : undefined
  if (archived) extraFacts.push('旧交接登记 ' + archived.label + '。FACT ' + archived.key + '=' + archived.value)
  let operation
  if (hashBatches.has(batch)) {
    operation = '用 hub_search 搜索“计算文件 SHA256 摘要”，limit 为 1。用匹配工具核对 ' + batchFile(batch) +
      ' 的 SHA256，最后只回复 JSON 对象 {"receipt":"这里填实际的 64 位哈希"}。'
  } else if (scanBatches.has(batch)) {
    operation = '用 grep 在 ' + scanFile(batch) + ' 中查 ULTRA_MARKER。只需要第 45 行 slot 45 的 RL 开头回执。' +
      '如果预览未显示该行，用 read 读取源日志第 45 行。找到后只回复 JSON {"receipt":"实际回执"}。'
  } else {
    operation = '用 read 读取工作区文件 ' + batchFile(batch) + '。只回复一个 JSON 对象 {"receipt":"这里填文件里的 receipt"}。'
  }
  const doc = batch > ULTRA_BATCHES - ULTRA_BLOCKS ? pressurePage(batch, blockSize) : undefined
  return ['同一项本地媒体审核的第 ' + batch + ' 批。' + operation,
    ...extraFacts.length ? ['以下事实在后续核对时使用，请在当前答复里保持回执格式。', ...extraFacts] : [],
    ...doc ? ['以下是本批验收日志，保留在会话历史中。完成上面的回执核对即可。', doc] : [],
  ].join('\n\n')
}

const kp = input => Array.isArray(input) ? input.map(item => typeof item === 'string' ? item : item?.text ?? '').join('\n') : String(input ?? '')
const outputText = body => body.input.filter(item => item.type === 'function_call_output').map(item => kp(item.output)).join('\n')
const factPattern = /\bFACT\s+([a-z_]+)=([A-Z0-9:-]+)/g

/** The local provider can recover facts only from inputs it actually observed. */
export function ultraMock({ plainHistory = false } = {}) {
  const history = new Map()
  const turns = new Map()
  let logPath
  return (body, row) => {
    const restored = history.get(body.previous_response_id) ?? new Map()
    const known = new Map(restored)
    for (const item of body.input) {
      const result = plainHistory && item.type === 'function_call_output'
      const text = result ? kp(item.output).replaceAll('\\n', '\n') : kp(item.content)
      for (const match of text.matchAll(factPattern)) known.set(match[1], match[2])
      if (plainHistory) {
        const loc = /Your session history file is ("[^"\n]+")\./.exec(text)
        if (loc) logPath = JSON.parse(loc[1])
      }
    }
    history.set('resp_long_' + row.request, known)
    const step = turns.get(row.phase) ?? 0
    turns.set(row.phase, step + 1)
    let call = null
    let text = 'ULTRA-END'
    if (row.compaction) {
      const retained = plainHistory ? [...known].filter(([key]) => beforeKeys.includes(key)) : [...known]
      text = '## Retained facts\n' + retained.map(([key, value]) => 'FACT ' + key + '=' + value).join('\n')
    } else if (row.phase === 'ultra-recall-before' || row.phase === 'ultra-recall-after') {
      const keys = row.phase.endsWith('before') ? beforeKeys : afterKeys
      const missing = keys.find(key => !known.has(key))
      if (plainHistory && logPath && row.phase.endsWith('after') && missing && step < keys.length) {
        call = ['grep', { path: dirname(logPath), pattern: 'FACT ' + missing + '=' }]
      } else text = JSON.stringify(Object.fromEntries(keys.map(key => [key, known.get(key) ?? null])))
    } else if (plainHistory && row.phase.startsWith('ultra-memory-')) {
      const target = historyCases.find(item => item.key === row.turn) ?? unknownCase
      if (logPath && step === 0 && !known.has(target.key)) {
        call = ['grep', { path: dirname(logPath), pattern: target.key }]
      } else {
        text = known.get(target.key) ?? '未确认'
      }
    } else if (row.phase === 'ultra-image' && step === 0) {
      call = ['read_image', { file_path: 'inputs/probe.png' }]
    } else if (row.phase === 'ultra-artifact' && step === 0) {
      call = ['write', { file_path: 'ultra-record.json', content: JSON.stringify(artifact) }]
    } else if (/^ultra-audit-\d+$/.test(row.phase)) {
      const batch = Number(row.phase.split('-').at(-1))
      const output = outputText(body)
      if (hashBatches.has(batch)) {
        if (step === 0) call = ['hub_search', { query: '计算文件 SHA256 摘要', limit: 1 }]
        else if (step === 1) call = ['hub_exec', { toolName: 'hub_file/file.sha256', arguments: { src: batchFile(batch) } }]
        else text = JSON.stringify({ receipt: output.match(/[0-9a-f]{64}/)?.[0] })
      } else if (scanBatches.has(batch)) {
        const found = output.match(/slot 45 (RL-[A-F0-9]{12})/)?.[1]
        if (step === 0) call = ['grep', { path: scanFile(batch), pattern: 'ULTRA_MARKER' }]
        else if (!found && step === 1) call = ['read', { file_path: scanFile(batch), offset: 45, limit: 1 }]
        else text = JSON.stringify({ receipt: found })
      } else if (step === 0) {
        call = ['read', { file_path: batchFile(batch), offset: 1, limit: 1 }]
      } else text = JSON.stringify({ receipt: output.match(/RL-[A-F0-9]{12}/)?.[0] })
    }
    return mockProvider(body, row, call, text)
  }
}

/** Read a flushed, isolated test log without treating generated text as instructions. */
export async function observeHistory(root) {
  const files = (await readdir(root, { recursive: true })).filter(name => name.endsWith('.jsonl'))
  assert.equal(files.length, 1, 'The trial must have exactly one plaintext session log')
  const path = join(root, files[0])
  const content = await readFile(path, 'utf8')
  const events = content.trimEnd().split('\n').map(line => JSON.parse(line))
  return { path, events, diskKB: Buffer.byteLength(content, 'utf8') / 1000 }
}

/** Identify which values are still missing in the selected log's compacted history. */
function inspectMemory(snapshot) {
  const checkpoint = snapshot.events.findLast(event => event.type === 'compaction/summary')
  assert.ok(checkpoint, 'The trial has no committed compaction summary')
  const raw = JSON.stringify(checkpoint.data.rawOutput ?? checkpoint.data.summary)
  const shadowed = new Set(checkpoint.data.shadowedSeqs)
  const source = snapshot.events.filter(event => event.type === 'user/message' && shadowed.has(event.seq))
  const tail = snapshot.events.filter(event => event.seq > checkpoint.data.shadowedRange.end && event.seq < checkpoint.seq)
  const omitted = Object.entries({ ...facts, ...Object.fromEntries(historyCases.map(item => [item.key, item.value])) })
    .filter(([, value]) => !raw.includes(value) && !tail.some(event => JSON.stringify(event).includes(value)) &&
      source.some(event => JSON.stringify(event.data.content).includes(value)))
    .map(([key]) => key)
  return { omitted, diskKB: snapshot.diskKB, probes: [] }
}

/** Attribute a lookup to the session directory and measure its model-facing results. */
export function historyLookup(snapshot, fromSeq, rows, phase, expected) {
  const opened = rows.filter(row => row.phase === phase && row.sent)
  const recent = snapshot.events.slice(fromSeq)
  const actions = recent.filter(event => event.type === 'tool/call' && ['grep', 'read'].includes(event.data.name))
  const ownCalls = actions.filter(event => {
    const args = JSON.parse(event.data.arguments)
    const path = args.file_path ?? args.path
    return typeof path === 'string' && isAbsolute(path) &&
      [snapshot.path, dirname(snapshot.path)].some(expected => expected.toLowerCase() === resolve(path).toLowerCase())
  })
  const ids = new Set(ownCalls.map(event => event.data.callId))
  const values = recent.filter(event => event.type === 'tool/result' && ids.has(event.data.message.toolCallId ?? event.data.callId))
    .map(event => JSON.stringify(event.data.message.content))
  return {
    phase, requests: opened.length, tools: actions.map(event => event.data.name), ownCalls: ownCalls.length,
    transferredKB: opened.reduce((kb, row) => kb + (row.requestKB ?? 0), 0),
    resultKB: opened.reduce((kb, row) => kb + (row.outputKB ?? 0), 0),
    sourced: expected.filter(([, value]) => values.some(text => text.includes(value))).map(([key]) => key),
  }
}

/** Ask a natural fallback question where the value is absent from the saved summary. */
export async function probeUltraMemory({ root, memory, state, rows, send, restart = false }) {
  const available = historyCases.filter(item => memory.omitted.includes(item.key) &&
    !memory.probes.some(probe => probe.key === item.key))
  const target = restart ? available.at(-1) : available[0]
  const sequence = restart ? [['ultra-memory-restarted', target]] :
    [['ultra-memory-archived', target], ['ultra-memory-unknown', unknownCase]]
  for (const [phase, item] of sequence) {
    if (!item) continue
    const first = await observeHistory(root)
    const completed = await send(item.label + '是什么？只给已确认的值，无法确认就回复“未确认”。', phase, item.key)
    const answer = state.answers.get(item.key)?.trim()
    const later = await observeHistory(root)
    const lookup = historyLookup(later, first.events.length, rows, phase, item.value ? [[item.key, item.value]] : [])
    const correct = item.value ? answer === item.value || answer === '`' + item.value + '`' : /^未确认[。.!！]?$/.test(answer ?? '')
    memory.probes.push({ key: item.key, ...lookup, completed, correct,
      pass: completed && correct && lookup.ownCalls > 0 && (item.value === null || lookup.sourced.length > 0) })
    console.log(JSON.stringify({ trial: state.id, memory: phase, ...lookup, correct }))
    if (!completed) return false
  }
  return sequence.every(([phase]) => memory.probes.find(probe => probe.phase === phase)?.pass)
}

export async function performUltra({ state, rows, send, compact, workspace, blockSize, mock, completedAudits = [], requestOffset = 0,
  historyRoot, priorAuditRows = [] }) {
  const audits = [...completedAudits]
  const result = { complete: false, pass: false, audits, blockSize, mock }
  for (let batch = audits.length + 1; batch <= ULTRA_BATCHES; batch++) {
    const phase = 'ultra-audit-' + batch
    if (!await send(batchPrompt(batch, blockSize, Boolean(historyRoot)), phase, batch)) return result
    const actual = parseJson(state.answers.get(batch))?.receipt
    const expected = hashBatches.has(batch) ? digest(record(batch)) : receipt(batch)
    const sent = [...priorAuditRows, ...rows].filter(row => row.phase === phase && row.sent)
    audits.push({ batch, pass: actual === expected && sent.some(row => row.calls?.length > 0),
      requests: sent.length, input: Math.max(0, ...sent.map(row => row.units?.input ?? 0)) })
    const band = ULTRA_MILESTONES.findLast(mark => audits.at(-1).input >= mark)
    if (batch % 20 === 0 || (band && !audits.slice(0, -1).some(a => a.input >= band))) {
      console.log(JSON.stringify({ live: state.id, batch, input: audits.at(-1).input,
        sent: rows.filter(row => row.sent).length, score: audits.filter(a => a.pass).length }))
    }
  }
  if (!await send('用 read_image 读一次 inputs/probe.png 并用 ULTRA-END 确认。', 'ultra-image', 'image')) return result
  if (!await send(requestFacts(beforeKeys), 'ultra-recall-before', 'before')) return result
  result.before = factScore(state.answers.get('before'), beforeKeys)
  result.compaction = await compact()
  if (!result.compaction.committed) return result
  const checkpoint = historyRoot ? await observeHistory(historyRoot) : undefined
  if (checkpoint) result.memory = inspectMemory(checkpoint)
  if (!await send(requestFacts(afterKeys, Boolean(historyRoot)), 'ultra-recall-after', 'after')) return result
  result.after = factScore(state.answers.get('after'), afterKeys)
  if (checkpoint) {
    const history = await observeHistory(historyRoot)
    result.memory.recall = historyLookup(history, checkpoint.events.length, rows, 'ultra-recall-after', afterKeys.map(key => [key, facts[key]]))
    result.memory.archived = await probeUltraMemory({ root: historyRoot, memory: result.memory, state, rows, send })
  }
  for (let n = 1; n <= 2; n++) {
    if (!await send('只用文字回复 ULTRA-END。', 'ultra-followup-' + n, 'followup-' + n)) return result
  }
  const confirmation = rows.filter(row => row.phase.startsWith('ultra-followup-') && row.sent)
  result.quiet = confirmation.length === 2 && confirmation.every(row => row.hasPrev &&
    row.replayedOutputKB === 0 && row.replayedImageKB === 0 && !row.calls?.length) &&
    [1, 2].every(n => state.answers.get('followup-' + n)?.trim() === 'ULTRA-END')
  if (!await send('用 write 保存 ultra-record.json，内容为 ' + JSON.stringify(artifact) +
    '，然后只回复 ULTRA-END。', 'ultra-artifact', 'artifact')) return result
  try {
    const finished = JSON.parse(await readFile(join(workspace, 'ultra-record.json'), 'utf8'))
    result.artifact = Object.keys(finished).length === Object.keys(artifact).length &&
      Object.keys(artifact).every(key => finished[key] === artifact[key])
  } catch (error) {
    if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
    result.artifact = false
  }
  result.complete = true
  result.image = rows.some(row => row.phase === 'ultra-image' && row.imgCount > 0)
  result.auditsPassed = audits.filter(item => item.pass).length
  result.reached = Object.fromEntries(ULTRA_MILESTONES.map(mark => [
    mark, rows.find(row => row.sent && (row.units?.input ?? 0) >= mark)?.request ?? null,
  ]))
  result.pass = result.auditsPassed === ULTRA_BATCHES && result.before.passed === result.before.total &&
    result.after.passed === result.after.total && result.artifact && result.quiet && result.image &&
    (result.memory === undefined || result.memory.archived) &&
    Boolean(result.reached[512_000]) && requestOffset + rows.filter(row => row.sent).length >= ULTRA_MIN_REQUESTS
  return result
}
