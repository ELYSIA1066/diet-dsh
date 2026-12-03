/** Parse benchmark diagrams with the installed Mermaid grammar and audit the result receipts. */
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { diagramCases, diagramMatches } from './quality-mermaid-cases.mjs'

const [stage, dependency, module, evidence, output] = process.argv.slice(2)
assert.ok(['fixtures', 'results'].includes(stage) && dependency && module)
const require = createRequire(resolve(dependency))
const { JSDOM } = require('jsdom')
const { window } = new JSDOM()
Object.assign(globalThis, { window, document: window.document, DOMParser: window.DOMParser })
const mermaid = (await import(pathToFileURL(resolve(module)).href)).default
mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true })

async function syntax(source) {
  const formatted = source.replace(/^\s*```mermaid\s*\n|\n```\s*$/giu, '')
  return mermaid.parse(formatted, { suppressErrors: true })
}

try {
  for (const task of diagramCases) {
    const golden = [task.header, ...task.lines].join('\n')
    assert.ok(await syntax(golden), 'Fixture diagram does not parse: ' + task.key)
    assert.ok(diagramMatches(golden, task))
    assert.ok(!diagramMatches([task.header, ...task.lines.slice(1)].join('\n'), task))
  }
  if (stage === 'results') {
    const rows = (await readFile(resolve(evidence), 'utf8')).trim().split('\n').map(JSON.parse)
    const cases = new Map(diagramCases.map(task => [task.key, task]))
    const identities = new Set()
    const result = []
    for (const row of rows) {
      const task = cases.get(row.scenario)
      assert.ok(task)
      const identity = row.i + ':' + row.scenario
      assert.ok(!identities.has(identity))
      identities.add(identity)
      const parsed = await syntax(row.mermaid)
      const meets = diagramMatches(row.mermaid, task)
      assert.equal(row.passed, meets)
      const withoutEmptyC4Description = row.mermaid.replace(
        /^(\s*Person\(\s*\w+\s*,\s*"[^"\n]*")\s*,\s*""\s*\)/gmu, '$1)')
      const contentMatches = meets || (task.header.startsWith('C4') && diagramMatches(withoutEmptyC4Description, task))
      result.push({ ...row, diagram_type: parsed?.diagramType ?? null, syntax_valid: Boolean(parsed),
        strict_match: meets, passed: contentMatches && Boolean(parsed) })
    }
    await writeFile(resolve(output), JSON.stringify(result) + '\n')
    console.log(JSON.stringify({ cases: diagramCases.length, artifacts: result.length,
      parsed: result.filter(row => row.syntax_valid).length, passed: result.filter(row => row.passed).length }))
  } else {
    console.log(JSON.stringify({ fixtures: diagramCases.length, parsed: diagramCases.length }))
  }
} finally {
  window.close()
}
