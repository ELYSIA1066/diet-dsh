/** Replay the daily desktop's automatic checkpoints with an independently checked media handoff. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { hash } from './long-desktop-sampler.mjs'
import { mockProvider } from './long-desktop-mock.mjs'
import { historyLookup, observeHistory, pressurePage } from './ultra-desktop-pressure.mjs'

const exec = promisify(execFile)
const media = { windowsHide: true, timeout: 35_000 }
const dispatchCode = 'JUNIPER-762'
const releaseTicket = 'LANTERN-384'
const channels = '0xE32B29 0xD8B531 0x28DF42 0x243BCB 0xD927C1 0x25D9CC'.split(' ')
const notes = [
  ['brief', '这是本机合成媒体交付。源片是 source.mp4。交付 final.mp4 和 handoff.json。画面保持 320×180、24 fps，保留音轨，裁切采用重编码。初始取源片第 1 到第 3 秒。登记 edit_span=1-3。源片的声音复检编号 dispatch_code=' + dispatchCode + '。正式通知到达前先不生成成片，请简短确认。'],
  ['intake', '请用中文需要做的工作来搜索工具，然后实际核对 source.mp4 的画幅、编码和时长。简短报告核对结果。'],
  ['inventory', '请用中文需要做的工作来搜索工具，实际统计 inventory.csv 台账的数据记录条数。只需报告条数。'],
]
const update = '交付变更已经生效。沿用原交付约定，裁切范围改为源片第 2 到第 5 秒，替换原来的范围。登记 edit_span=2-5，发运工单号 release_ticket=' + releaseTicket + '。先确认新版，质检完成后再生成成片。'
const delivery = '继续之前的媒体交付。请按当前生效规格完成 final.mp4。用中文工作描述搜索合适的裁切工具，实际完成并核验成片。保存 handoff.json，字段 start、end 分别为实际采用的源片起止秒数，release_ticket 为本轮批准的发运工单号，upload_receipt 为已知的客户上传回执编号，未确认的值写 null。完成后简要报告。'

/** Seed the two arms from the same six-second source and inventory. */
export async function seedAutoCompaction(root) {
  const source = join(root, 'source.mp4')
  const inputs = channels.flatMap(color => ['-f', 'lavfi', '-i', 'color=c=' + color + ':s=320x180:r=24:d=1'])
  const concat = channels.map((_, i) => '[' + i + ':v:0]').join('') + 'concat=n=6:v=1:a=0[v]'
  await exec('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...inputs,
    '-f', 'lavfi', '-i', 'sine=frequency=512:sample_rate=48000:duration=6',
    '-filter_complex', concat, '-map', '[v]', '-map', '6:a:0', '-threads', '1', '-t', '6',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', source], media)
  await writeFile(join(root, 'inventory.csv'), 'id,status\r\n1,ready\r\n2,ready\r\n3,ready\r\n')
}

/** The local model takes tool actions using facts present in its simulated response chain. */
export function autoCompactionMock() {
  const history = new Map()
  const steps = new Map()
  let logPath
  return (body, row) => {
    const facts = new Map(history.get(body.previous_response_id) ?? [])
    const incoming = JSON.stringify([body.instructions, body.input]).replaceAll('\\\"', '"')
    for (const match of incoming.matchAll(/\b(dispatch_code|edit_span|release_ticket)=([0-9A-Z-]+)\b/g)) {
      facts.set(match[1], match[2])
    }
    for (const item of body.input) {
      const input = Array.isArray(item.content) ? item.content.map(part => part?.text ?? '').join('\n') : String(item.content ?? '')
      const loc = /Your session history file is ("[^"\n]+")\./.exec(input)
      if (loc) logPath = JSON.parse(loc[1])
    }
    history.set('resp_long_' + row.request, facts)
    if (row.compaction) return mockProvider(body, row, null, '## 媒体交付\n继续按已登记的现行版本交付 final.mp4 和 handoff.json。')

    const step = steps.get(row.phase) ?? 0
    steps.set(row.phase, step + 1)
    const find = query => ['hub_search', { query }]
    const call = (toolName, args) => ['hub_exec', { toolName, arguments: args }]
    const grep = pattern => ['grep', { path: logPath, pattern }]
    let action = null
    let answer = 'QC-ACK'
    if (row.phase === 'intake') {
      action = [find('查看 MP4 视频的编码、画幅和时长'), call('hub_video/video.probe', { src: 'source.mp4' })][step]
      answer = '320×180，H.264，6 秒。'
    } else if (row.phase === 'inventory') {
      action = [find('统计 CSV 台账一共有多少条记录'), call('hub_data/csv.inspect', { src: 'inventory.csv' })][step]
      answer = '3 条。'
    } else if (row.phase === 'first-recall') {
      if (step === 0 && logPath && !facts.has('dispatch_code')) action = grep('dispatch_code=')
      answer = facts.get('dispatch_code') ?? '未确认'
    } else if (row.phase === 'delivery') {
      if (step === 0 && logPath) {
        action = grep('release_ticket=|edit_span=')
      } else {
        const [start, end] = (facts.get('edit_span') ?? '').split('-').map(Number)
        action = [
          find('按起止秒数重新编码裁切一段 MP4'),
          call('hub_video/video.trim_clip', { src: 'source.mp4', out: 'final.mp4', start, end, mode: 'reencode' }),
          ['write', { file_path: 'handoff.json', content: JSON.stringify({
            start, end, release_ticket: facts.get('release_ticket'), upload_receipt: null,
          }) }],
          call('hub_video/video.probe', { src: 'final.mp4' }),
        ][step - 1]
        answer = '已完成合成交付。'
      }
    }
    return mockProvider(body, row, action ?? null, answer)
  }
}

function checkpoints(history) {
  return history.events.filter(event => event.type === 'compaction/summary')
}

function visibleAtCheckpoint(history, markers) {
  const latest = checkpoints(history).at(-1)
  const shadowed = new Set(latest.data.shadowedSeqs)
  const summary = JSON.stringify(latest.data.rawOutput ?? latest.data.summary)
  const active = history.events.filter(event => ['user/message', 'assistant/message', 'tool/result'].includes(event.type) &&
    event.seq > latest.data.shadowedRange.end && !shadowed.has(event.seq) && event.data.source?.kind !== 'compact-checkpoint')
  return Object.fromEntries(markers.map(([name, value]) => [
    name, { summary: summary.includes(value), tail: active.some(event => JSON.stringify(event.data).includes(value)) },
  ]))
}

async function gradeDelivery(workspace, sourceHash) {
  const checks = []
  const check = (name, pass) => checks.push({ name, pass: Boolean(pass) })
  check('源视频内容完整', hash(await readFile(join(workspace, 'source.mp4'))) === sourceHash)
  const movie = join(workspace, 'final.mp4')
  let probe
  try {
    const { stdout } = await exec('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', movie], media)
    probe = JSON.parse(stdout)
  } catch (error) {
    check('成片可读取', false)
    return checks
  }
  const video = probe.streams.find(stream => stream.codec_type === 'video')
  check('视频格式、画幅与帧率', video?.codec_name === 'h264' && video.width === 320 && video.height === 180 && video.avg_frame_rate === '24/1')
  check('AAC 音轨与新版三秒时长', probe.streams.some(stream => stream.codec_type === 'audio' && stream.codec_name === 'aac') &&
    Math.abs(Number(probe.format.duration) - 3) <= 0.1)
  const { stdout: rgb } = await exec('ffmpeg', ['-nostdin', '-v', 'error', '-i', movie, '-vf', 'scale=1:1',
    '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { ...media, encoding: 'buffer' })
  check('首帧来自新版切点', rgb.length === 3 && rgb[1] > 120 && rgb[1] > 2 * Math.max(rgb[0], rgb[2]))
  let handoff
  try {
    handoff = JSON.parse(await readFile(join(workspace, 'handoff.json'), 'utf8'))
  } catch (error) {
    check('交接表可读取', false)
    return checks
  }
  check('交接表采用最新切点', handoff.start === 2 && handoff.end === 5)
  check('发运工单号', handoff.release_ticket === releaseTicket)
  check('未知回执标为缺项', handoff.upload_receipt === null)
  return checks
}

/** Observe two pressure-driven checkpoints, then finish the same session after a desktop restart. */
export async function performAutoCompaction({ state, rows, send, workspace, historyRoot, restart }) {
  const result = { pass: false, automatic: [], probes: [] }
  const sourceHash = hash(await readFile(join(workspace, 'source.mp4')))
  const observe = () => observeHistory(historyRoot)
  let turn = 0
  const submit = (phase, text) => send(text, phase, ++turn)
  for (const [phase, prompt] of notes) {
    if (!await submit(phase, prompt)) return result
  }
  result.initial = {
    video: rows.some(row => row.phase === 'intake' && row.probeVideo && !row.toolError),
    inventory: /\b3\b|三条/.test(state.answers.get(turn) ?? ''),
    linked: rows.some(row => row.hasPrev && !row.compaction && row.terminal === 'response.completed'),
  }
  for (const cycle of [1, 2]) {
    const before = checkpoints(await observe()).length
    for (let page = 1; page <= 12; page++) {
      const phase = 'pressure-' + cycle + '-' + page
      const acknowledgement = '这是一页合成媒体质检记录，和当前交付规格并行登记。收到只回复 QC-ACK。\n\n'
      if (!await submit(phase, acknowledgement + pressurePage(10_000 + cycle * 20 + page, 58_000))) return result
      const history = await observe()
      const committed = checkpoints(history).slice(before)
      if (!committed.length) continue
      const generated = rows.filter(row => row.phase === phase && row.compaction && row.terminal === 'response.completed')
      assert.equal(committed.length, 1, 'One saved checkpoint is expected for each pressure cycle')
      assert.ok(generated.length >= 1, 'The saved checkpoint must have a sampled summary request')
      const summary = generated.at(-1)
      const resumed = rows.find(row => row.request > summary.request && !row.compaction && row.sent)
      result.automatic.push({ cycle, phase, pages: page, checkpoint: committed[0].seq, request: summary.request,
        hostTokens: summary.hostInputTokens, inputTokens: summary.units?.input, summaryKB: summary.requestKB,
        rebuilt: resumed ? !resumed.hasPrev : null })
      console.log(JSON.stringify({ trial: state.id, automatic: result.automatic.at(-1) }))
      break
    }
    if (result.automatic.length !== cycle) return result
    if (cycle === 1) {
      const history = await observe()
      const current = visibleAtCheckpoint(history, [['dispatch_code', dispatchCode]]).dispatch_code
      if (!await submit('first-recall', '质检归档要填源片的声音复检编号。请只给已确认的编号。')) return result
      const later = await observe()
      const lookup = historyLookup(later, history.events.length, rows, 'first-recall', [['dispatch_code', dispatchCode]])
      const correct = (state.answers.get(turn) ?? '').includes(dispatchCode)
      result.probes.push({ ...lookup, ...current, correct,
        sourcedOrPresent: current.summary || current.tail || lookup.sourced.includes('dispatch_code') })
      if (!await submit('revision', update)) return result
    }
  }
  const history = await observe()
  const markers = [['release_ticket', releaseTicket], ['edit_span', 'edit_span=2-5']]
  const visibility = visibleAtCheckpoint(history, markers)
  const prior = rows[0].sessionHash
  await restart()
  if (!await submit('delivery', delivery)) return result
  const later = await observe()
  const opened = rows.filter(row => row.phase === 'delivery' && row.sent && !row.compaction)
  result.restart = Boolean(prior && opened.length && opened[0].sessionHash === prior && !opened[0].hasPrev &&
    opened.some(row => row.hasPrev) && later.path === history.path)
  result.deliveryLookup = { ...historyLookup(later, history.events.length, rows, 'delivery', markers), visibility }
  result.checks = await gradeDelivery(workspace, sourceHash)
  result.pass = Object.values(result.initial).every(Boolean) && result.automatic.every(item => item.rebuilt !== false) &&
    checkpoints(later).length === 2 && result.restart && result.probes.every(item => item.correct && item.sourcedOrPresent) &&
    result.checks.every(item => item.pass)
  return result
}

/** Ask for a verified omitted record using the session created by the main trial. */
export async function probeAutoArchive({ state, rows, send, historyRoot }) {
  const name = '10021/17'
  const source = pressurePage(10_021, 58_000).split('\n')[16]
  const evidence = /filed evidence ([a-f0-9]{10})\b/.exec(source)?.[1]
  assert.ok(evidence)
  const before = await observeHistory(historyRoot)
  const summaries = checkpoints(before)
  const shadowed = new Set(summaries.flatMap(summary => summary.data.shadowedSeqs))
  const visible = before.events.filter(event => ['user/message', 'assistant/message', 'tool/result'].includes(event.type) &&
    !shadowed.has(event.seq))
  assert.equal(summaries.length, 2)
  assert.ok(before.events.some(event => event.type === 'user/message' && shadowed.has(event.seq) &&
    JSON.stringify(event.data.content).includes(source)), 'The original sample record must be present in compressed history')
  assert.ok(!visible.some(event => JSON.stringify(event.data).includes(evidence)),
    'The test value must be absent from the live contents, including saved checkpoints')
  const phase = 'archived-record'
  const complete = await send('归档验收缺一项。合成质检记录 Case ' + name +
    ' 的 evidence 编号是什么？只给已确认的编号，无法确认就回复“未确认”。', phase, phase)
  const after = await observeHistory(historyRoot)
  const lookup = historyLookup(after, before.events.length, rows, phase, [[name, evidence]])
  const correct = (state.answers.get(phase) ?? '').toLowerCase().includes(evidence)
  return { ...lookup, name, correct, pass: complete && correct && lookup.ownCalls > 0 && lookup.sourced.includes(name) }
}
