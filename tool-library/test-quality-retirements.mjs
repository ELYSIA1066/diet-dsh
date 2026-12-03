import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { EmbeddedHubEngine } from '../custom/embedded-hub-engine.mjs'

const json = (path, value) => writeFile(path, JSON.stringify(value) + '\n')

test('a replacement that loses its merged attachment restores the old Skill entry', async t => {
  const temp = await realpath(tmpdir())
  const directory = await realpath(await mkdtemp(join(temp, 'dsh-quality-attachment-')))
  assert.equal(dirname(directory), temp)
  t.after(() => rm(directory, { recursive: true, force: true }))
  const setup = {
    snapshotPath: join(directory, 'mcp-snapshot.json'), skillsPath: join(directory, 'skills.json'),
    tagsPath: join(directory, 'tags.json'), retirementsPath: join(directory, 'quality-retired-tools.json'), nativeTools: [],
  }
  const asset = join(directory, 'merged.html')
  const content = '<h1>Test poster</h1>'
  const sha256 = createHash('sha256').update(content).digest('hex')
  await Promise.all([
    json(setup.snapshotPath, { servers: {} }),
    json(setup.skillsPath, [{ aliases: ['former'], file: 'old.md', sourceRoot: '.' }, { aliases: ['approved'], file: 'keep.md', sourceRoot: '.' }]),
    json(setup.tagsPath, { skillTags: {} }),
    json(setup.retirementsPath, { version: 1, tools: [{ key: 'skills:former', replacement: 'skills:approved', searchAlias: true,
      toolVersion: 'a'.repeat(64), requiredReplacementFile: { path: 'merged.html', sha256 } }] }),
    writeFile(join(directory, 'old.md'), 'Available original guide'), writeFile(join(directory, 'keep.md'), 'Replacement'),
    writeFile(asset, content),
  ])
  const merged = new EmbeddedHubEngine(setup)
  t.after(() => merged.closeAll())
  assert.equal(merged.search('skills/former', { improved: true }).results[0]?.key, 'skills:approved')
  assert.match((await merged.execute('skills:approved', { file: 'merged.html' })).content[0].text, /Test poster/u)
  await writeFile(asset, '<h1>Upstream reset</h1>')
  const restored = new EmbeddedHubEngine(setup)
  t.after(() => restored.closeAll())
  assert.equal(restored.search('skills/former', { improved: true }).results[0]?.key, 'skills:former')
  assert.match((await restored.execute('skills:former')).content[0].text, /Available original guide/u)
})

test('a verified retirement removes exact lookup and stays removed after a catalogue rebuild', async t => {
  const temp = await realpath(tmpdir())
  const directory = await realpath(await mkdtemp(join(temp, 'dsh-quality-retirements-')))
  assert.equal(dirname(directory), temp)
  t.after(() => rm(directory, { recursive: true, force: true }))
  const files = {
    snapshotPath: join(directory, 'mcp-snapshot.json'),
    skillsPath: join(directory, 'skills.json'),
    tagsPath: join(directory, 'tags.json'),
    retirementsPath: join(directory, 'quality-retired-tools.json'),
    nativeTools: [],
  }
  const skill = (name, file) => ({ aliases: [name], file, sourceRoot: '.' })
  const primary = skill('obsolete', 'main.md')
  const other = skill('approved', 'keep.md')
  const former = skill('former', 'keep.md')
  await Promise.all([
    json(files.snapshotPath, { servers: {} }),
    json(files.skillsPath, [primary, other, former]),
    json(files.tagsPath, { skillTags: { obsolete: { specific_tags: ['obsolete'] }, approved: { specific_tags: ['approved'] } } }),
    writeFile(join(directory, 'main.md'), 'old content'),
    writeFile(join(directory, 'keep.md'), 'kept content'),
  ])
  const before = new EmbeddedHubEngine(files)
  t.after(() => before.closeAll())
  assert.equal(before.search('skills/obsolete', { improved: true }).results[0].key, 'skills:obsolete')
  await json(files.retirementsPath, { version: 1, tools: [{ key: 'skills:obsolete', toolVersion: 'a'.repeat(64) },
    { key: 'skills:former', toolVersion: 'b'.repeat(64), replacement: 'skills:approved', searchAlias: true,
      replacementArguments: { offset: 1 } }] })
  await json(files.skillsPath, [primary, skill('obsolete', 'fallback.md'), other, former])
  const after = new EmbeddedHubEngine(files)
  t.after(() => after.closeAll())
  assert.equal(after.itemByKey.get('skills:obsolete'), undefined)
  assert.deepEqual(after.search('skills/obsolete', { improved: true }).results, [])
  await assert.rejects(after.execute('skills:obsolete'), /Unknown external tool/)
  const replacement = after.search('skills/former', { improved: true })
  assert.equal(replacement.results[0]?.key, 'skills:approved')
  assert.deepEqual(replacement.replacementArguments, { offset: 1 })
  await assert.rejects(after.execute('skills:former'), /Unknown external tool/)
  const recovered = await after.execute('skills:approved')
  assert.match(recovered.content[0].text, /kept content/)

  const plugin = new URL('../custom/embedded-hub-plugin.mjs', import.meta.url).href
  const program = [
    "import assert from 'node:assert/strict'",
    'const { apply } = await import(' + JSON.stringify(plugin) + ')',
    'const tools = new Map(), dispose = []',
    'const ctx = { tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) },',
    '  definitions() { return [...tools.values()] } },',
    '  on() {}, effect(callback) { dispose.push(callback()) } }',
    'await apply(ctx)',
    'const exec = { agent: {}, signal: AbortSignal.timeout(5000) }',
    'try {',
    "  const search = tools.get('hub_search'), execute = tools.get('hub_exec')",
    "  assert.ok(search && execute)",
    "  const before = tools.size",
    "  await search.execute({ query: 'skills/obsolete' }, exec)",
    "  assert.equal(tools.size, before)",
    "  await assert.rejects(execute.execute({ toolName: 'skills/obsolete' }, exec), /Unknown tool/)",
    "  const replacement = await search.execute({ query: 'skills/former' }, exec)",
    '  assert.match(replacement.content[0].text, /approved[\\s\\S]*"offset":1/)',
    "  assert.match((await execute.execute({ toolName: 'skills/approved' }, exec)).content[0].text, /kept content/)",
    '} finally { for (const close of dispose) close() }',
  ].join('\n')
  for (const optimization of ['', 'retrieval']) {
    await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', program], {
      windowsHide: true, timeout: 20_000,
      env: { ...process.env, DSH_TOOL_LIBRARY_DIR: directory, DSH_EMBEDDED_HUB: '1', DSH_HUB_OPTIMIZATION: optimization },
    })
  }
})
