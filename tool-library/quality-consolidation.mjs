/** Verify duplicate Skill reads and the catalogue produced by their retirement manifest. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EmbeddedHubEngine } from '../custom/embedded-hub-engine.mjs'

const library = dirname(fileURLToPath(import.meta.url))
const root = resolve(process.argv[2])
const file = name => join(root, name)
const plans = JSON.parse(await readFile(file('skill-pairs.json'), 'utf8'))
const manifest = file('retirements-preview.json')
const hash = value => createHash('sha256').update(value).digest('hex')
const options = { snapshotPath: join(library, 'mcp-snapshot.json'), skillsPath: join(library, 'skills.json'),
  tagsPath: join(library, 'tags.json'), stateDirectory: file('skill-runtime-state') }

async function read(engine, key, scope, attachment, expectedSHA) {
  const item = engine.itemByKey.get(key)
  assert.ok(item?.origin === 'skill', 'The comparison needs a registered Skill')
  const raw = await readFile(attachment ? join(item.sourceRoot, attachment) : item.file)
  assert.equal(hash(raw), expectedSHA, 'Version changed before the read: ' + key)
  const prefix = 'Skill ' + item.name + '\nBase directory ' + item.sourceRoot + '\n\n'
  let result = ''
  let pages = 0
  for (let offset = 0; ;) {
    const reply = await engine.execute(key, { ...(attachment ? { file: attachment } : {}), offset }, { scope })
    assert.ok(reply.content[0].text.startsWith(prefix))
    result += reply.content[0].text.slice(prefix.length)
    pages++
    if (!reply.structuredContent.truncated) break
    const next = reply.structuredContent.nextOffset
    assert.equal(next, result.length)
    assert.ok(next > offset)
    offset = next
  }
  assert.equal(result, raw.toString('utf8').replace(/^\uFEFF/u, ''))
  return { result, pages }
}

function mainBody(text, notice, key, mode) {
  const body = text.replaceAll('\r\n', '\n').replace(/^---[ \t]*\n[\s\S]*?\n---[ \t]*(?:\n|$)/u, '').trim()
  const sections = body.split('\n\n')
  if (notice) assert.equal(sections.filter(section => section === notice).length, 1)
  const normalized = notice ? sections.filter(section => section !== notice).join('\n\n') : body
  if (mode === 'usd-label') return normalized.replace(/\bUSD (?=[0-9])/gu, '$')
  if (mode === 'scope-label') {
    const oldTitle = '- The task is unrelated to ' + key.slice('skills:'.length).replaceAll('-', ' ')
    const lines = normalized.split('\n')
    assert.equal(lines.filter(line => line === oldTitle).length, 1)
    return lines.map(line => line === oldTitle ? '- The task is unrelated to this Skill' : line).join('\n')
  }
  if (mode === 'table-design-note') {
    return normalized.split('\n').map(line => line.trimEnd()).filter(line => line.trim())
      .map(line => line.startsWith('- **`timescaledb`**:') ? line.replace(/ Self-hosted and on Tiger Cloud\.$/u, '') : line).join('\n')
  }
  if (mode === 'react-import-notes' || mode === 'testing-import-fixes') {
    const community = key === 'skills:react-ui-patterns' || key === 'skills:testing-patterns'
    const end = community ? '\n\n## When to Use\n' : '\n\n## Limitations\n'
    const start = normalized.indexOf(mode === 'react-import-notes' ? '## Core Principles\n' : '## Testing Philosophy\n')
    const stop = normalized.lastIndexOf(end)
    assert.ok(start >= 0 && stop > start)
    const body = normalized.slice(start, stop)
    return mode === 'react-import-notes' ? body : body
      .replace(/^( +)it\(('[^'\n]+'), (?:async )?\(\) => \{\}\);$/gmu, '$1it.todo($2);')
      .replaceAll("import { fireEvent, screen } from '@testing-library/react-native';",
        "import { fireEvent, screen, waitFor } from '@testing-library/react-native';")
      .replaceAll('// async-appearance-example: await the element, not the Promise\n', '')
  }
  assert.ok(!mode)
  return normalized
}
const facts = new Map(plans.pairs.map(pair => [pair.key, { old: pair.key, replacement: pair.replacement, rounds: 0, pages: 0 }]))

for (let round = 0; round < 2; round++) {
  const active = new EmbeddedHubEngine(options)
  const after = new EmbeddedHubEngine({ ...options, retirementsPath: manifest })
  const scope = {}
  try {
    assert.equal(active.items.length, plans.activeBefore)
    assert.equal(after.items.length, plans.activeBefore - plans.pairs.length)
    for (const pair of plans.pairs) {
      const candidates = [[pair.key, pair.doc_sha256, pair.notice], [pair.replacement, pair.replacement_doc_sha256, pair.replacement_notice]]
      if (round % 2) candidates.reverse()
      const comparison = facts.get(pair.key)
      for (const [key, expected, notice] of candidates) {
        const document = await read(active, key, scope, undefined, expected)
        assert.equal(hash(mainBody(document.result, notice, key, pair.copy_mode)), pair.body_sha256, key + ' instruction body differs')
        comparison.pages += document.pages
        for (const [path, sha] of Object.entries(pair.attachments)) {
          const receipt = await read(active, key, scope, path, sha)
          comparison.pages += receipt.pages
        }
      }
      assert.ok(!after.itemByKey.has(pair.key))
      await assert.rejects(after.execute(pair.key, {}, { scope }), /Unknown external tool/u)
      for (const improved of [false, true]) {
        for (const query of [pair.key, pair.key.replace(':', '/'), pair.replacement.replace(':', '/')]) {
          const lookup = after.search(query, { improved, scope, limit: 1, maxPreMount: 0 })
          assert.equal(lookup.results[0]?.key, pair.replacement, 'Search lost the replacement for ' + query)
        }
      }
      comparison.rounds++
    }
  } finally {
    active.closeAll()
    after.closeAll()
  }
}

const result = { manifest_sha256: hash(await readFile(manifest)), pairs: [...facts.values()] }
await writeFile(file('skill-runtime.json'), JSON.stringify(result) + '\n', { flag: 'wx' })
console.log(JSON.stringify({ pairs: facts.size, pages: result.pairs.reduce((sum, row) => sum + row.pages, 0) }))
