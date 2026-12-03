import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('the bundled Hub follows the active project for mounted and exact calls, including a project move', async () => {
  const library = fileURLToPath(new URL('../tool-library/', import.meta.url))
  const servers = JSON.parse(await readFile(join(library, 'mcp-snapshot.json'), 'utf8')).servers
  const local = Object.entries(servers).filter(([name]) => name.startsWith('hub_'))
  assert.equal(local.length, 13)
  for (const [, server] of [...local, ['filesystem', servers.filesystem]]) assert.ok(server.args.includes('{workspaceRoot}'))
  execFileSync(servers.hub_file.command, ['-B', '-X', 'utf8', '-c', [
    'import json',
    'from pathlib import Path',
    'from registry import build, DOMAINS, EXTRA_DOMAINS',
    'servers = json.loads(Path("mcp-snapshot.json").read_text(encoding="utf8"))["servers"]',
    'for domain in [*DOMAINS, *EXTRA_DOMAINS]:',
    '    live = build(domain).tools',
    '    contracts = {t["name"]: t["inputSchema"] for t in servers["hub_" + domain]["tools"]}',
    '    assert {name: item.schema for name, item in live.items()} == contracts, domain',
  ].join('\n')], { cwd: library, windowsHide: true, timeout: 30_000 })
  const priorLibrary = process.env.DSH_TOOL_LIBRARY_DIR, priorEnabled = process.env.DSH_EMBEDDED_HUB
  process.env.DSH_TOOL_LIBRARY_DIR = library
  process.env.DSH_EMBEDDED_HUB = '1'
  const root = await mkdtemp(join(tmpdir(), 'dsh-hub-projects-'))
  const handlers = new Map(), definitions = []
  const registry = { register(tool, options) {
    const item = { tool, options }
    definitions.push(item)
    return () => definitions.splice(definitions.indexOf(item), 1)
  } }
  const projects = new Map()
  let dispose
  const ctx = { tools: registry, on(name, callback) { handlers.set(name, callback) },
    get(name) { return name === 'workingDirectory' ? { get: session => projects.get(session.id) } : undefined },
    effect(callback) { dispose = callback() } }
  const run = async (name, agent, args) => {
    const entry = definitions.find(item => item.tool.name === name && (!item.options || item.options.when({ agent })))
    assert.ok(entry, 'missing tool ' + name)
    return entry.tool.execute(args, { agent, signal: new AbortController().signal })
  }
  const canonical = 'hub_file/file.sha256'
  const exact = agent => run('hub_exec', agent, { toolName: canonical, arguments: { src: 'same.txt' } })
  const hash = value => createHash('sha256').update(value).digest('hex')
  try {
    const { apply } = await import('./embedded-hub-plugin.mjs')
    await apply(ctx)
    for (const name of ['one', 'two']) {
      const dir = join(root, name)
      await mkdir(dir)
      await writeFile(join(dir, 'same.txt'), name)
      projects.set(name, dir)
    }
    const agent = id => ({ ctx, session: { id, header: {} } })
    const a = agent('one'), b = agent('two')
    const discovered = await run('hub_search', a, { query: 'file.sha256', limit: 1 })
    const alias = discovered.content[0].text.match(/ext__hub_file__file_sha256/)?.[0]
    assert.ok(alias, discovered.content[0].text)
    const aliasResult = () => run(alias, a, { src: 'same.txt' })
    const [one, two] = await Promise.all([aliasResult(), exact(b)])
    assert.ok(JSON.stringify(one).includes(hash('one')))
    assert.ok(JSON.stringify(two).includes(hash('two')))
    projects.set('one', projects.get('two'))
    assert.ok(JSON.stringify(await aliasResult()).includes(hash('two')))
    handlers.get('agent/disposed')({ agent: b })
    assert.ok(JSON.stringify(await exact(a)).includes(hash('two')))
    const project = projects.get('one')
    execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=size=64x48:rate=24',
      '-t', '2', '-c:v', 'libx264', 'source.mp4'], { cwd: project, windowsHide: true, timeout: 20_000 })
    const video = async (name, args) => JSON.parse((await run('hub_exec', a,
      { toolName: 'hub_video/video.' + name, arguments: args })).content[0].text)
    assert.deepEqual(await video('probe', { src: 'source.mp4' }),
      { duration_s: 2, width: 64, height: 48, video_codec: 'h264', audio_codec: null })
    const metadata = await video('inspect', { src: 'source.mp4' })
    assert.deepEqual(metadata.dimensions, [64, 48])
    assert.equal(metadata.frame_rate, 24)
    assert.deepEqual(metadata.audio_tracks, [])
    const retired = await run('hub_search', a, { query: 'hub_video/video.frame_rate', limit: 1 })
    assert.match(retired.content[0].text, /"report":"frame_rate"/)
    const inspectAlias = retired.content[0].text.match(/ext__hub_video__video_inspect/)?.[0]
    assert.ok(inspectAlias, retired.content[0].text)
    const frameRate = await run(inspectAlias, a, { src: 'source.mp4', report: 'frame_rate' })
    assert.deepEqual(JSON.parse(frameRate.content[0].text), { value: 24 })
    assert.deepEqual(await video('trim_clip', { src: 'source.mp4', start: 0.5, end: '00:00:01.5', out: 'cut.mp4', mode: 'reencode' }),
      { out: 'cut.mp4', mode: 'reencode', requested_duration_s: 1 })
    const batch = await video('batch', { on_error: 'continue', jobs: ['missing.mp4', 'cut.mp4'].map(src => ({ op: 'probe', args: { src } })) })
    assert.ok(batch.results[0].error)
    assert.equal(batch.results[1].result.duration_s, 1)
    assert.equal(batch.skipped, 0)
    execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000',
      '-t', '0.2', '-c:a', 'pcm_s16le', 'tone.wav'], { cwd: project, windowsHide: true, timeout: 20_000 })
    execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', 'source.mp4', '-frames:v', '1',
      '-threads', '1', 'inspect.png'], { cwd: project, windowsHide: true, timeout: 20_000 })
    for (const check of [
      {old:'hub_audio/audio.sample_rate', alias:'ext__hub_audio__audio_inspect', report:'sample_rate', src:'tone.wav', value:16000},
      {old:'hub_image/image.dimensions', alias:'ext__hub_image__image_inspect', report:'dimensions', src:'inspect.png', value:[64,48]},
    ]) {
      const migrated = await run('hub_search', a, { query: check.old, limit: 1 })
      assert.ok(migrated.content[0].text.includes(check.alias))
      assert.ok(migrated.content[0].text.includes(JSON.stringify({ report: check.report })))
      const inspected = await run(check.alias, a, { src: check.src, report: check.report })
      assert.deepEqual(JSON.parse(inspected.content[0].text), { value: check.value })
    }
    projects.delete('one')
    await assert.rejects(aliasResult, /active local workspace/)
  } finally {
    await dispose?.()
    if (priorLibrary === undefined) delete process.env.DSH_TOOL_LIBRARY_DIR
    else process.env.DSH_TOOL_LIBRARY_DIR = priorLibrary
    if (priorEnabled === undefined) delete process.env.DSH_EMBEDDED_HUB
    else process.env.DSH_EMBEDDED_HUB = priorEnabled
    await rm(root, { recursive: true, force: true })
  }
})
