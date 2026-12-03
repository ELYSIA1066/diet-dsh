/** Exercise the actual embedded Hub document loader without running Skill instructions. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EmbeddedHubEngine } from '../custom/embedded-hub-engine.mjs'

const library = dirname(fileURLToPath(import.meta.url))
const root = resolve(process.argv[2])
const engine = new EmbeddedHubEngine({
  snapshotPath: join(library, 'mcp-snapshot.json'),
  skillsPath: join(library, 'skills.json'),
  tagsPath: join(library, 'tags.json'),
  stateDirectory: join(root, 'skill-state'),
})
const catalogue = process.argv[3] ? resolve(process.argv[3]) : join(root, 'review-cards.json')
const cards = JSON.parse(await readFile(catalogue, 'utf8')).filter(card => card.t === 'S')
const items = cards.map(card => engine.itemByKey.get(card.key))
assert.ok(items.length && items.every(item => item?.origin === 'skill'))
const schemas = new Map()
const scope = {}
const rows = []

async function measure(item) {
  const started = performance.now()
  try {
    const schema = JSON.stringify(item.inputSchema)
    if (!schemas.has(schema)) schemas.set(schema, engine.validator.getValidator(item.inputSchema))
    // These entries share the same document request contract.
    engine.validators.set(item, schemas.get(schema))
    const source = await readFile(item.file)
    const document = source.toString('utf8').replace(/^\uFEFF/, '')
    const prefix = 'Skill ' + item.name + '\nBase directory ' + item.sourceRoot + '\n\n'
    let offset = 0
    let pages = 0
    let replyKB = 0
    do {
      const reply = await engine.execute(item.key, pages === 0 ? {} : { offset }, { scope })
      const [body, notice] = reply.content
      assert.ok(!reply.isError && body.type === 'text' && body.text.startsWith(prefix),
        'Loader result does not match the selected Skill document')
      const fragment = body.text.slice(prefix.length)
      const end = offset + fragment.length
      const truncated = end < document.length
      assert.ok(fragment.length <= 12_000 && document.slice(offset, end) === fragment,
        'Skill page exceeded its limit or differed from the source')
      assert.equal(reply.structuredContent?.truncated, truncated)
      if (truncated) {
        const nextOffset = reply.structuredContent?.nextOffset
        assert.ok(nextOffset === end && end > offset && notice?.text.includes('nextOffset (' + nextOffset + ')'),
          'Expected an advancing offset and a model-visible continuation')
        offset = nextOffset
      } else {
        assert.equal(reply.structuredContent.nextOffset, undefined)
        assert.equal(notice, undefined)
        offset = end
      }
      pages++
      replyKB += reply.content.reduce((size, part) => size + Buffer.byteLength(part.text, 'utf8') / 1000, 0)
    } while (offset < document.length)
    return {
      key: item.key, status: 'passed', whole: pages === 1, continuationAdvertised: pages > 1, pages, replyKB,
      sourceKB: source.length / 1000,
      sourceHash: createHash('sha256').update(source).digest('hex'),
      elapsedMs: performance.now() - started,
    }
  } catch (error) {
    return { key: item.key, status: 'failed', error: error.message, elapsedMs: performance.now() - started }
  }
}

try {
  for (let index = 0; index < items.length; index += 32) {
    rows.push(...await Promise.all(items.slice(index, index + 32).map(measure)))
  }
  assert.equal(rows.length, items.length)
  await writeFile(join(root, 'skill-loads.ndjson'), rows.map(row => JSON.stringify(row)).join('\n') + '\n', { flag: 'wx' })
  const passed = rows.filter(row => row.status === 'passed')
  console.log(JSON.stringify({ total: rows.length, passed: passed.length, whole: passed.filter(row => row.whole).length,
    continued: passed.filter(row => row.continuationAdvertised).length, calls: passed.reduce((sum, row) => sum + row.pages, 0) }))
  if (passed.length !== rows.length) process.exitCode = 1
} finally {
  engine.closeAll()
}
