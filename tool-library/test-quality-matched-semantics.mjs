import assert from 'node:assert/strict'
import { test } from 'node:test'
import { semanticSuites } from './quality-matched-semantics.mjs'
import { artifactSuites } from './quality-matched-artifact-cases.mjs'
import { officeSuites } from './quality-matched-office-cases.mjs'

test('PDF page choices produce files with the right sequence, orientation and original page dimensions', () => {
  const page = (source, index, rotation) => ({ source, page: index, ...(rotation && { rotation }) })
  const dispatch = (index, turn) => page('dispatch.pdf', index, turn)
  const proof = (index, turn) => page('proof.pdf', index, turn)
  const kit = index => page('kit.pdf', index)
  const good = [{ 'delivery.pdf': [dispatch(1), page('annex.pdf', 1), page('annex.pdf', 2), dispatch(3, 90)] },
    { 'north.pdf': [proof(1), proof(2), proof(3)], 'south.pdf': [proof(1), proof(5, 180), proof(4)] },
    { 'print.pdf': [kit(5), kit(2), kit(6)], 'accounts.pdf': [kit(4)] }]
  const cases = semanticSuites.pdfpages.cases
  cases.forEach((fixture, index) => assert.equal(fixture.verify({ files: good[index] }), true, fixture.id))
  assert.equal(cases[0].verify({ files: { 'delivery.pdf': [...good[0]['delivery.pdf'].slice(0, 3), dispatch(3)] } }), false)
  assert.equal(cases[1].verify({ files: { ...good[1], 'south.pdf': [...good[1]['south.pdf']].reverse() } }), false)
  assert.equal(cases[2].verify({ files: { ...good[2], 'print.pdf': [kit(5), kit(2), kit(0)] } }), false)
})

test('Word readback requires actual styles and preserves the order of native tables', () => {
  semanticSuites.word.cases.forEach((probe, index) => assert.equal(probe.verify({ blocks: officeSuites.word.cases[index].fixture }), true))
  const blocks = structuredClone(officeSuites.word.cases[1].fixture)
  const [title, table, body] = blocks
  assert.equal(semanticSuites.word.cases[1].verify({ blocks: [title, { ...table, style: 'Table' }, body] }), true)
  assert.equal(semanticSuites.word.cases[1].verify({ blocks: [title, body, table] }), false)
  table.rows[1][0] = '7'
  assert.equal(semanticSuites.word.cases[1].verify({ blocks }), false)
})

test('slide readback checks native table cells and separately stored speaker notes', () => {
  semanticSuites.slides.cases.forEach((probe, index) => assert.equal(probe.verify({ slides: officeSuites.slides.cases[index].fixture.slides }), true))
  const multilingual = structuredClone(officeSuites.slides.cases[2].fixture.slides)
  multilingual[0].notes = multilingual[0].notes.slice(0, -1)
  assert.equal(semanticSuites.slides.cases[2].verify({ slides: multilingual }), true)
  multilingual[0].notes = 'Début à 11:00'
  assert.equal(semanticSuites.slides.cases[2].verify({ slides: multilingual }), false)
  const slides = structuredClone(officeSuites.slides.cases[1].fixture.slides)
  slides[0].notes = 'A placeholder.'
  assert.equal(semanticSuites.slides.cases[1].verify({ slides }), false)
  const slide = officeSuites.slides.cases[1].fixture.slides[0]
  assert.equal(semanticSuites.slides.cases[1].verify({ slides: [{ title: slide.title, notes: slide.notes, bullets: slide.table.flat() }] }), false)
})

test('README command examples run and their shown outputs must match both CLI modes', () => {
  const fence = String.fromCharCode(96).repeat(3)
  const lines = ['# Parcel Tally', '## Requirements', 'Python 3.10 with zero third-party dependencies.', '## Usage',
    fence + 'sh', 'python parcel_tally.py sample.csv', 'python parcel_tally.py sample.csv --json', fence,
    fence + 'text', 'Records: 3', 'Total: 25', fence, fence + 'json', '{"records": 3, "total": 25}', fence]
  const markdown = lines.join('\n') + '\n'
  const probe = semanticSuites.readme.cases[0]
  assert.equal(probe.verify({ markdown }), true)
  assert.equal(probe.verify({ markdown: markdown.replace('Total: 25', 'Total: 24') }), false)
  assert.equal(probe.verify({ markdown: markdown.replace('--json', '--format xml') }), false)
  assert.equal(probe.verify({ markdown: markdown.replace('"records": 3', '"records": 4') }), false)
})

test('workbook fixtures read back actual cells, financial formats, freeze panes and recalculated formulas', () => {
  const [clock, dispatch] = semanticSuites.workbook.cases
  const crew = structuredClone(artifactSuites.workbook.cases[0].fixture.sheets)
  for (let n = 2; n <= 4; n++) crew[0].cells[`D${n}`].formula = `=C${n}*$B${n}`
  crew[0].cells.D5.formula = '=SUM(D2:D4)'
  assert.equal(clock.verify({ sheets: crew }), true)
  const staleCache = structuredClone(crew)
  staleCache[0].cells.D5 = 102
  assert.equal(clock.verify({ sheets: staleCache }), false)
  const wrongTotal = structuredClone(crew)
  wrongTotal[0].cells.D5.formula = '=SUM(D1:D3)'
  assert.equal(clock.verify({ sheets: wrongTotal }), false)
  const noFreeze = structuredClone(crew)
  noFreeze[0].freeze_rows = 0
  assert.equal(clock.verify({ sheets: noFreeze }), false)
  const readout = structuredClone(artifactSuites.workbook.cases[1].fixture.sheets)
  readout[1].cells.B2.formula = "=SUM('Queue Data'!$B$2:$B$4)"
  readout[1].cells.B3.formula = "='Queue Data'!B3"
  assert.equal(dispatch.verify({ sheets: readout }), true)
  readout[1].cells.B3.formula = '=B3'
  assert.equal(dispatch.verify({ sheets: readout }), false)
})

test('OpenAPI requests and responses are validated on both accepted and rejected instances', () => {
  const response = schema => ({ description: 'Synthetic response', content: { 'application/json': { schema } } })
  const id = { type: 'string', pattern: '^EX-[0-9]{4}$' }
  const json = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })
  const path = '/exports/{exportId}'
  const spec = { openapi: '3.1.0', info: { title: 'Exports', version: '1.0.0' }, paths: { [path]: {
    parameters: [{ name: 'exportId', in: 'path', required: true, schema: id }], get: {
      operationId: 'getExport', responses: {
        200: response({ $ref: '#/components/schemas/Export' }),
        404: response(json({ code: { const: 'EXPORT_NOT_FOUND' }, message: { type: 'string', minLength: 1 } })),
      },
    },
  } }, components: { schemas: { Export: json({ exportId: id, state: { enum: ['queued', 'ready'] }, seconds: { type: 'integer', minimum: 0 } }) } } }
  const probe = semanticSuites.openapi.cases[0]
  assert.equal(probe.verify({ spec }), true)
  assert.equal(probe.verify(spec), true)
  const optional = structuredClone(spec)
  optional.paths[path].parameters[0].required = false
  assert.equal(probe.verify({ spec: optional }), false)
  const lax = structuredClone(spec)
  lax.components.schemas.Export.additionalProperties = true
  assert.equal(probe.verify({ spec: lax }), false)
  const external = structuredClone(spec)
  external.paths[path].get.responses[200] = response({ $ref: 'https://example.test/schema.json' })
  assert.equal(probe.verify({ spec: external }), false)
})

test('generated vectors must match the reference and find each seeded defect', () => {
  const [interval, receipt, ledger] = semanticSuites.mutation.cases
  const cases = [
    { name: 'Reverse and clip', args: [9, -3, 6], expected: [0, 6] },
    { name: 'Empty', args: [4, 4, 10], expected: null },
    { name: 'Odd ticks', args: [3, 7, 8], expected: [3, 7] },
  ]
  assert.equal(interval.verify({ cases }), true)
  assert.equal(interval.evaluate({ cases: cases.slice(2) }).valid, true)
  assert.equal(interval.verify({ cases: cases.slice(2) }), false)
  assert.equal(interval.evaluate({ cases: [...cases, cases[0]] }).valid, false)
  assert.equal(interval.evaluate({ cases: [{ ...cases[0], expected: [0, 5] }] }).valid, false)

  const row = (id, seconds, ready = true) => ({ id, seconds, ready })
  const pages = [[row('z', 1)], [], [row('z', 2), row('Z', 3), row('', 4), row('b', 6), row('a', 9, false)]]
  assert.equal(receipt.verify({ cases: [{ name: 'All page rules', args: [pages],
    expected: [row('z', 1), row('Z', 3), row('b', 6)].map(({ id, seconds }) => ({ id, seconds })) }] }), true)

  const entry = (region, cents, state = 'posted') => ({ region, cents, state })
  const rows = [entry(' West', 24), entry('west', -24), entry('north', -5), entry(' ', 8), entry('draft', 9, 'draft')]
  assert.equal(ledger.verify({ cases: [{ name: 'Normalizes and keeps signed totals', args: [rows],
    expected: [{ region: 'NORTH', cents: -5 }, { region: 'WEST', cents: 0 }] }] }), true)
})

test('release notes respect the public scope, version, grouping and replacement name', () => {
  const [, breaking, deduplicated] = semanticSuites.release.cases
  const notes = '## [3.0.0] - 2026-04-02\n\n### Removed\n- Switch from Legacy ZIP Export to Bundle Export (#61).\n' +
    '\n### Security\n- Fixed Preview Permissions (#62).'
  assert.equal(breaking.verify({ version: '3.0.0', markdown: notes }), true)
  assert.equal(breaking.verify({ version: '2.6.0', markdown: notes }), false)
  assert.equal(breaking.verify({ version: '3.0.0', markdown: notes.replace('### Security', '### Fixed') }), false)
  assert.equal(breaking.verify({ version: '3.0.0', markdown: notes.replace('Bundle Export', 'another format') }), false)
  const repeated = '## [3.2.0] - 2026-04-15\n### Deprecated\n- Legacy Label View remains available (#71).\n' +
    '### Fixed\n- Corrected Batch Preview filenames with accents (#72).'
  assert.equal(deduplicated.verify({ version: '3.2.0', markdown: repeated }), true)
  assert.equal(deduplicated.verify({ version: '3.2.0', markdown: repeated + '\n- More Batch Preview work (#72).' }), false)
})

const queries = [
  `SELECT c.customer_id, IFNULL((SELECT SUM(cents) FROM purchases p WHERE p.customer_id=c.customer_id AND p.state='paid'), 0)
     AS total_cents FROM customers c WHERE c.active=1 ORDER BY customer_id`,
  `WITH ranks AS (SELECT customer_id,purchase_id,cents,ROW_NUMBER() OVER(PARTITION BY customer_id ORDER BY day DESC,purchase_id DESC) AS r
     FROM purchases WHERE state='paid' AND customer_id IN (SELECT customer_id FROM customers WHERE active=1))
   SELECT customer_id,purchase_id,cents FROM ranks WHERE r=1 ORDER BY customer_id`,
  `SELECT customer_id,cents,COUNT(purchase_id) AS purchase_count FROM purchases WHERE cents>0 AND state='paid'
   GROUP BY customer_id,cents HAVING COUNT(purchase_id)>1 ORDER BY customer_id,cents`,
  `SELECT p.purchase_id,p.cents FROM purchases p LEFT JOIN shipments s ON s.purchase_id=p.purchase_id AND s.state='completed'
   WHERE p.state='paid' AND s.shipment_id IS NULL ORDER BY p.purchase_id`,
]

test('equivalent SELECT forms pass on both hidden databases', () => {
  semanticSuites.sql.cases.forEach((fixture, index) => assert.equal(fixture.verify({ query: queries[index] }), true, fixture.id))
})

test('query execution rejects hardcoded answers, a wrong join and non-query actions', () => {
  const first = semanticSuites.sql.cases[0]
  assert.equal(first.verify({ query: 'SELECT 3 AS customer_id, 0 AS total_cents' }), false)
  assert.equal(first.verify({ query: 'SELECT name AS customer_id, 0 AS total_cents FROM sqlite_master' }), false)
  assert.equal(first.verify({ query: 'ATTACH DATABASE ":memory:" AS extra' }), false)
  assert.equal(first.verify({ query: queries[0] + '; DELETE FROM customers' }), false)
  const delivery = semanticSuites.sql.cases[3]
  assert.equal(delivery.verify({ query: queries[3].replace(" AND s.state='completed'", '') }), false)
})

const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })
const record = obj({ label: { type: 'string', minLength: 1, maxLength: 8 }, count: { type: 'integer', minimum: 0, maximum: 250 },
  state: { enum: ['ready', 'hold'] }, checked: { type: 'boolean' } }, ['label', 'count', 'state'])
const operation = { oneOf: [obj({ type: { const: 'crop' }, x: { type: 'integer' }, y: { type: 'integer' } }),
  obj({ type: { const: 'scale' }, ratio: { type: 'number', exclusiveMinimum: 0, maximum: 5 } })] }
const nested = { ...obj({ items: { type: 'array', items: { $ref: '#/$defs/item' }, minItems: 1, maxItems: 3 },
  comment: { type: ['string', 'null'] } }, ['items']),
  $defs: { item: obj({ id: { type: 'string', minLength: 1 }, accepted: { type: 'boolean' } }) } }

test('the schema validator checks positive and negative instances including local references', () => {
  const fixtures = semanticSuites.schema.cases
  const candidates = [record, operation, nested]
  fixtures.forEach((fixture, index) => assert.equal(fixture.verify({ schema: candidates[index] }), true, fixture.id))
  assert.equal(fixtures[0].verify(record), true)
  assert.equal(fixtures[0].verify({ schema: {} }), false)
  assert.equal(fixtures[0].verify({ schema: { ...record, additionalProperties: true } }), false)
  assert.equal(fixtures[1].verify({ schema: { $ref: 'https://example.test/schema' } }), false)
  assert.equal(fixtures[2].verify({ schema: { ...nested, $defs: { item: { type: 'object' } } } }), false)
})

test('CI evaluates YAML triggers, read-only grants, dependencies and executable step definitions', () => {
  const workflow = `name: Docs checks
on:
  pull_request:
    branches: [stable, main]
    paths: ['docs/**/*.md']
permissions:
  contents: read
concurrency:
  group: docs-\x24{{ github.ref }}
  cancel-in-progress: true
jobs:
  docs:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: python -m unittest discover -s tests
`
  const docs = semanticSuites.workflow.cases[1]
  assert.equal(docs.verify({ workflow }), true)
  assert.equal(docs.verify({ workflow: workflow.replace('read', 'write') }), false)
  assert.equal(docs.verify({ workflow: workflow.replace('pull_request', 'push') }), false)
  assert.equal(docs.verify({ workflow: workflow + 'permissions: write-all\n' }), false)
  assert.equal(docs.verify({ workflow: workflow.replace('      - run:', '      - if: false\n        run:') }), false)
})

test('CI accepts a universal branch glob and rejects restricted branch filters', () => {
  const steps = run => [
    { uses: 'actions/checkout@v4' },
    { uses: 'actions/setup-python@v5', with: { 'python-version': '3.12' } },
    { run },
  ]
  const workflow = {
    permissions: { contents: 'read' },
    on: { pull_request: { branches: ['**'] } },
    jobs: {
      lint: { 'runs-on': 'ubuntu-latest', steps: steps('python -m compileall -q src') },
      test: { 'runs-on': 'ubuntu-latest', needs: 'lint', steps: steps('python -m unittest discover -s tests') },
    },
  }
  const fixture = semanticSuites.workflow.cases.find(item => item.id === 'required-lint')
  assert.equal(fixture.verify({ workflow }), true)
  const withFilter = settings => ({ ...workflow, on: { pull_request: settings } })
  assert.equal(fixture.verify(withFilter({ branches: ['*'] })), false)
  assert.equal(fixture.verify(withFilter({ branches: ['**', '!release/**'] })), false)
  assert.equal(fixture.verify(withFilter({ branches: ['**'], 'branches-ignore': ['release/**'] })), false)
  workflow.jobs.test.needs = []
  assert.equal(fixture.verify({ workflow }), false)
})
