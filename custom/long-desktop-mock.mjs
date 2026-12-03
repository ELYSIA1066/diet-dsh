/** Deterministic model responses and fixed retrieval probes for the local preflight. */
import assert from 'node:assert/strict'
import { MODEL } from './long-desktop-sampler.mjs'

export function mockProvider(body, row, forcedCall, answer) {
  const available = new Set([...row.tools, ...row.additionalTools])
  const same = id => [...available].find(name => name.startsWith(id))
  const outputs = body.input.filter(item => item.type === 'function_call_output')
  let call
  if (row.phase === 'probe' && !row.compaction && !row.imgCount) {
    if (row.probeVideo) call = ['read_image', { file_path: 'inputs/probe.png' }]
    else if (row.group === 'A' && !row.hubOptimization) call = [same('mcp__hub_video__video_probe'), { src: 'inputs/assets/B01-S01.mp4' }]
    else if (same('ext__hub_video__video_probe')) {
      call = [same('ext__hub_video__video_probe'), { src: 'inputs/assets/B01-S01.mp4' }]
    } else if (outputs.length) call = ['hub_exec', { toolName: 'hub_video/video.probe', arguments: { src: 'inputs/assets/B01-S01.mp4' } }]
    else call = ['hub_search', { query: 'video.probe', limit: 1 }]
    if (!call[0] || row.request > 7) call = undefined
  }
  if (row.phase === 'mock_terminal' && !row.compaction && outputs.length === 0) {
    call = ['pwsh', { description: 'Read synthetic media duration using FFprobe',
      command: "ffprobe -v error -show_entries format=duration -of json inputs/assets/B01-S01.mp4", timeoutMs: 15000 }]
  }
  if (row.phase === 'mock-invalid-previous' && row.hasPrev && !row.compaction) {
    return { status: 404, response: JSON.stringify({ error: {
      message: 'previous_response_not_found', code: 'previous_response_not_found',
    } }) }
  }
  if (row.phase === 'mock-invalid-argument') {
    return { status: 400, response: JSON.stringify({ error: { message: 'Invalid tool schema', code: 'invalid_request_error' } }) }
  }
  if (forcedCall !== undefined) call = forcedCall
  const key = String(row.request)
  const text = answer ?? (row.compaction ? 'Earlier operational audit notes were received. Continue the current delivery.' : 'LAB-PROBE-OK')
  const part = { type: 'output_text', text, annotations: [] }
  const reply = call
    ? { type: 'function_call', id: 'fc_' + key, call_id: 'call_' + key, name: call[0],
        arguments: JSON.stringify(call[1]), status: 'completed' }
    : { type: 'message', id: 'msg_' + key, role: 'assistant', status: 'completed', content: [part] }
  const info = { id: 'resp_long_' + key, model: MODEL, service_tier: 'default' }
  const added = call ? { ...reply, arguments: '' } : { ...reply, content: [] }
  const progress = call ? [
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: reply.id, delta: reply.arguments },
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: reply.id, arguments: reply.arguments },
  ] : [
    { type: 'response.content_part.added', output_index: 0, item_id: reply.id, content_index: 0, part: { ...part, text: '' } },
    { type: 'response.output_text.delta', output_index: 0, item_id: reply.id, content_index: 0, delta: text },
    { type: 'response.content_part.done', output_index: 0, item_id: reply.id, content_index: 0, part },
  ]
  const input = Math.round(row.hostInputTokens ?? row.contextTokensEstimate ?? 600)
  const events = [
    { type: 'response.created', response: { ...info, status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...added, status: 'in_progress' } },
    ...progress,
    { type: 'response.output_item.done', output_index: 0, item: reply },
    { type: 'response.completed', response: { ...info, status: 'completed', output: [reply],
      usage: { input_tokens: input, input_tokens_details: { cached_tokens: 0,
        cache_write_tokens: 0, cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 0 } },
        output_tokens: 12, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: input + 12 } } },
  ]
  return { status: 200, response: events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') }
}

export function retrieval(engine, permittedServices, permittedToolDefinitions) {
  const declared = [
    ['hub_video', 'video.probe', ['video.probe', 'inspect MP4 dimensions and duration', '视频分辨率时长']],
    ['hub_video', 'video.trim_clip', ['video.trim_clip', 'trim an MP4 using start and end', '重编码裁切视频片段']],
    ['hub_video', 'video.batch', ['video.batch', 'batch multiple MP4 jobs', '批量读视频产物']],
    ['hub_video', 'video.duration', ['video.duration', 'get media duration seconds', '素材播放时长']],
    ['hub_video', 'video.inspect', ['hub_video/video.frame_rate', 'detect video FPS', '读取视频帧率']],
    ['hub_data', 'csv.inspect', ['csv.inspect', 'examine CSV schema and sample rows', '查看 CSV 表头与样例']],
    ['hub_data', 'csv.inspect', ['hub_data/csv.row_count', 'count CSV records', '统计 CSV 行']],
    ['hub_data', 'csv.inspect', ['hub_data/csv.column_names', 'list CSV field names', '列出 CSV 字段']],
    ['hub_data', 'csv.row_window', ['csv.row_window', 'extract range of rows from CSV', '按行号读取 CSV 的一段']],
    ['hub_data', 'csv.group_count', ['csv.group_count', 'count rows by a group in CSV', 'CSV 按字段分组计数']],
    ['playwright', 'browser_navigate', ['browser_navigate', 'open given local website', '浏览器打开验片页']],
    ['playwright', 'browser_snapshot', ['browser_snapshot', 'get accessibility tree of the page', '读取当前页面结构']],
    ['playwright', 'browser_click', ['browser_click', 'click an element in the browser', '点击网页控件']],
    ['playwright', 'browser_console_messages', ['browser_console_messages', 'fetch JavaScript console errors', '检查浏览器控制台报错']],
    ['playwright', 'browser_take_screenshot', ['browser_take_screenshot', 'capture full page screenshot', '网页验片截图']],
    ['hub_file', 'file.sha256', ['file.sha256', 'compute content SHA-256', '生成文件哈希']],
    ['hub_image', 'image.inspect', ['hub_image/image.dimensions', 'read image dimensions and channels', '读图片宽高以及通道']],
  ]
  const queries = declared.filter(([server, name]) => engine.itemByKey.has(server + ':' + name))
    .flatMap(([server, name, inputs]) => inputs.map(query => ({ query, target: server + ':' + name })))
  const fillers = ['record live interstellar parallax of an invented star', '预测虚构月球的饮食偏好', '语义不可用词 moanigigaflake',
    '量子泡沫校准系数 juxnz', 'crystal cat telepathy measurement', '冻结银河系旋臂', '观察不存在行星的磁极',
    'reverse entropy of a closed system with one command', '虚构语言 yvqb 变形', '在木卫二实地采矿 patikoom',
    'build new earth from a single text file', '测不存在的眼色 wibifrob']
  const missing = 60 - queries.length
  assert.ok(missing > 0 && missing <= fillers.length)
  queries.push(...fillers.slice(0, missing).map(query => ({ query, target: null })))
  const results = queries.map(item => {
    const output = engine.search(item.query, { limit: 4, maxPreMount: 0 })
    const candidates = [...output.nativeTools.map(name => 'native:' + name), ...output.results.map(tool => tool.key)]
    const rank = candidates.indexOf(item.target) + 1 || null
    return { ...item, candidates, rank }
  })
  const valid = results.filter(row => row.target !== null)
  const hits = valid.filter(row => row.rank)
  const none = results.filter(row => row.target === null)
  return { indexed: engine.items.length, permittedServices, permittedToolDefinitions,
    queries: results, matched: valid.length, hitAt4: hits.length / valid.length,
    meanFirstRank: hits.length ? hits.reduce((n, item) => n + item.rank, 0) / hits.length : null,
    noMatch: none.length, returnedOnNoMatch: none.filter(row => row.candidates.length).length }
}
