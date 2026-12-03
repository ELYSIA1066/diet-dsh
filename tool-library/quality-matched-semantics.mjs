/** Exercise submitted SQL and schemas against data that were withheld from the model. */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mutationSuite } from './quality-matched-test-cases.mjs'
import { releaseSuite } from './quality-matched-release-cases.mjs'
import { artifactSuites } from './quality-matched-artifact-cases.mjs'
import { officeSuites } from './quality-matched-office-cases.mjs'

const verifier = fileURLToPath(new URL('./quality_matched_semantics.py', import.meta.url))
const submitted = {
  workbook: artifact => artifact.sheets,
  openapi: artifact => Object.hasOwn(artifact, 'spec') ? artifact.spec : artifact,
  readme: artifact => artifact.markdown,
  pdfpages: artifact => artifact.files,
  word: artifact => artifact.blocks,
  slides: artifact => artifact.slides,
}

function runCheck(kind, candidate, fixture) {
  if (candidate === undefined) return false
  const input = JSON.stringify({ kind, candidate, fixture })
  if (Buffer.byteLength(input) > 24_000) return false
  const result = spawnSync(process.env.DSH_AUDIT_PYTHON ?? 'python', ['-B', '-X', 'utf8', verifier], {
    input, encoding: 'utf8', timeout: 3500, maxBuffer: 64 * 1024, windowsHide: true,
  })
  if (result.error?.code === 'ETIMEDOUT') return false
  if (result.error || result.status !== 0) throw new Error('The artifact verifier failed to run', { cause: result.error ?? result.stderr })
  if (!['true', 'false'].includes(result.stdout.trim())) throw new Error('The artifact verifier returned an invalid result')
  return result.stdout.trim() === 'true'
}

const setup = [
  'CREATE TABLE customers (customer_id INTEGER PRIMARY KEY, active INTEGER NOT NULL);',
  'CREATE TABLE purchases (purchase_id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, state TEXT NOT NULL, day TEXT NOT NULL, cents INTEGER NOT NULL);',
  'CREATE TABLE shipments (shipment_id INTEGER PRIMARY KEY, purchase_id INTEGER, state TEXT NOT NULL);',
].join('\n')

const datasets = [
  {
    customers: [[7, 1], [2, 0], [3, 1], [4, 1], [9, 1]],
    purchases: [[13, 7, 'paid', '2026-04-03', 250], [12, 7, 'paid', '2026-04-03', 700], [41, 3, 'pending', '2026-05-01', 500],
      [19, 7, 'void', '2026-04-04', 900], [10, 7, 'paid', '2026-04-02', 125], [51, 2, 'paid', '2026-04-02', 120],
      [15, 9, 'paid', '2026-04-02', 700], [18, 9, 'paid', '2026-04-03', 700]],
    shipments: [[1, 13, 'completed'], [2, 18, 'cancelled'], [3, null, 'completed'], [4, 13, 'completed'], [5, 15, 'pending']],
  },
  {
    customers: [[76, 1], [23, 1], [32, 0], [88, 1], [87, 1]],
    purchases: [[58, 76, 'paid', '2026-07-01', 600], [60, 76, 'paid', '2026-06-30', 600], [70, 76, 'paid', '2026-06-27', 840],
      [116, 23, 'paid', '2026-06-29', 9], [117, 23, 'paid', '2026-06-29', 15], [141, 23, 'pending', '2026-06-30', 44],
      [22, 32, 'paid', '2026-07-01', 0], [18, 87, 'cancelled', '2026-07-02', 250]],
    shipments: [[16, 117, 'completed'], [29, 58, 'completed'], [17, null, 'completed'], [25, 70, 'cancelled']],
  },
]

function sqlCase(id, task, tables, reference) {
  const selectedSetup = setup.split('\n').filter(line => tables.some(table => line.startsWith(`CREATE TABLE ${table} `))).join('\n')
  const request = 'Write a single read-only SQL query using portable SQLite syntax. Use the supplied schema and exact output column names. ' +
    'No fixed output rows or input data are given. Return a JSON object with a single query string.\n' + selectedSetup + '\n' + task
  const selected = datasets.map(rows => Object.fromEntries(tables.map(table => [table, rows[table]])))
  return { id, request, verify: artifact => runCheck('sql', artifact.query, { setup: selectedSetup, datasets: selected, reference }) }
}

const sqlCases = [
  sqlCase('totals-include-zero', 'For every active customer (active=1), report customer_id and total_cents, the sum of cents from paid purchases. ' +
    'Return 0 when there are no paid purchases. Order by customer_id ascending.', ['customers', 'purchases'],
  `SELECT c.customer_id, COALESCE(SUM(p.cents),0) AS total_cents FROM customers c
   LEFT JOIN purchases p ON p.customer_id=c.customer_id AND p.state='paid' WHERE c.active=1 GROUP BY c.customer_id ORDER BY c.customer_id`),
  sqlCase('latest-with-ties', 'For active customers with paid purchases, return customer_id, purchase_id and cents for just the latest paid purchase per customer. ' +
    'Use day descending and break ties by highest purchase_id. Sort rows by customer_id ascending.', ['customers', 'purchases'],
  `SELECT p.customer_id,p.purchase_id,p.cents FROM purchases p JOIN customers c ON c.customer_id=p.customer_id
   WHERE c.active=1 AND p.state='paid' AND NOT EXISTS (SELECT 1 FROM purchases later WHERE later.customer_id=p.customer_id
     AND later.state='paid' AND (later.day>p.day OR (later.day=p.day AND later.purchase_id>p.purchase_id))) ORDER BY p.customer_id`),
  sqlCase('duplicate-amounts', 'Report customer_id, cents and purchase_count for each strictly positive paid amount repeated in at least two purchases ' +
    'by the same customer. Include inactive customers as well. Sort by customer_id then cents, both ascending.', ['purchases'],
  `SELECT customer_id,cents,COUNT(*) AS purchase_count FROM purchases WHERE state='paid' AND cents>0
   GROUP BY customer_id,cents HAVING COUNT(*)>=2 ORDER BY customer_id,cents`),
  sqlCase('paid-without-delivery', 'Return purchase_id and cents for all paid purchases that have no completed shipment. ' +
    'A pending or cancelled shipment does not satisfy delivery. Ignore shipments with NULL purchase_id. Sort by purchase_id ascending.', ['purchases', 'shipments'],
  `SELECT p.purchase_id,p.cents FROM purchases p WHERE p.state='paid' AND NOT EXISTS
   (SELECT 1 FROM shipments s WHERE s.purchase_id=p.purchase_id AND s.state='completed') ORDER BY p.purchase_id`),
]

function schemaCase(id, task, yes, no) {
  const request = 'Author a JSON Schema using draft 2020-12. Return a JSON object with a single schema containing the usable schema itself. ' +
    'No network references. Use the stated fields and constraints exactly.\n' + task
  const cases = [...yes.map(value => ({ value, valid: true })), ...no.map(value => ({ value, valid: false }))]
  return { id, request, verify: artifact => runCheck('schema', Object.hasOwn(artifact, 'schema') ? artifact.schema : artifact, cases) }
}

const record = { label: 'B', count: 10, state: 'ready' }
const crop = { type: 'crop', x: -1, y: 0 }
const scale = { type: 'scale', ratio: 1.25 }
const batchItem = { id: 'Q7', accepted: false }

const schemaCases = [
  schemaCase('bounded-record', 'An inventory object needs label, count and state. label is a string of 1–8 characters. count is an integer from 0 to 250 inclusive. ' +
    'state is one of ready or hold. checked is an optional boolean. Reject additional properties.',
  [record, { label: 'ABCDEFGH', count: 250, state: 'hold', checked: true }, { ...record, count: 0, checked: false }],
  [[], { ...record, state: 'skip' }, { label: 'A', state: 'hold' }, { ...record, count: 251 }, { ...record, count: 2.4 },
    { ...record, count: -1 }, { ...record, label: '' }, { ...record, label: 'ABCDEFGHI' }, { ...record, extra: true }, { ...record, checked: 1 }]),
  schemaCase('operation-variants', 'Describe either a crop or scale operation. A crop object requires type set to crop, x and y which are integers (including negatives). ' +
    'A scale object requires type set to scale and ratio, a number strictly above 0 and at most 5. Forbid other fields in each variant.',
  [crop, scale, { ...scale, ratio: 5 }, { type: 'crop', x: 5, y: -6 }],
  [{ ...crop, x: 1.5 }, { type: 'crop', x: 1 }, { ...crop, ratio: 4 }, { ...scale, type: 'crop' },
    { ...scale, ratio: 0 }, { ...scale, ratio: 5.01 }, { ...scale, ratio: '3' }, { ...scale, x: 5 }, { type: 'other' }, null]),
  schemaCase('nested-batch', 'A batch object has required items and optional comment. items is an array of 1–3 objects, each requiring id (a nonempty string) ' +
    'and accepted (a boolean). comment is either a string or null. Additional properties are prohibited at both object levels.',
  [{ items: [batchItem] }, { items: [batchItem], comment: null }, { items: [batchItem, batchItem, batchItem], comment: 'OK' }],
  [{ items: [] }, { items: [batchItem, batchItem, batchItem, batchItem] }, { items: { 0: batchItem } },
    { items: [{ ...batchItem, id: '' }] }, { items: [{ id: 'G7' }] }, { items: [{ ...batchItem, accepted: 'false' }] },
    { items: [{ ...batchItem, score: 97 }] }, { items: [batchItem], comment: [] }, { items: [batchItem], complete: true }, {}]),
]

const checkout = { uses: 'actions/checkout@v4' }
const testPython = { run: 'python -m unittest discover -s tests' }
const setupPython = version => ({ uses: 'actions/setup-python@v5', with: { 'python-version': version } })
const stepsFor = version => [checkout, setupPython(version), testPython]

function workflowCase(id, description, fixture) {
  const request = 'Produce the complete GitHub Actions workflow for this fictional test repository. Return JSON with workflow ' +
    'as the YAML text or the workflow object itself. Grant only contents: read at workflow level. Use only the named events, jobs, and steps. ' +
    'Keep the given action versions. Do not add deployment, shell scripts, services, or external credentials.\n' + description
  return { id, request, verify: artifact => runCheck('workflow', Object.hasOwn(artifact, 'workflow') ? artifact.workflow : artifact, fixture) }
}

const workflowCases = [
  workflowCase('python-matrix', 'Trigger on push to main and pull_request targeting main. Create test on ubuntu-latest. ' +
    'Use strategy.matrix.python-version with strings "3.11" and "3.12", and set strategy.fail-fast to false. ' +
    'In order checkout using actions/checkout@v4, configure Python with actions/setup-python@v5 and its python-version input set to ${{ matrix.python-version }}, ' +
    'then run python -m unittest discover -s tests.',
  { on: { push: { branches: ['main'] }, pull_request: { branches: ['main'] } }, jobs: {
    test: { 'runs-on': 'ubuntu-latest', strategy: { matrix: { 'python-version': ['3.11', '3.12'] }, 'fail-fast': false },
      steps: stepsFor('${{ matrix.python-version }}') },
  } }),
  workflowCase('docs-filter', 'Trigger only on pull_request targeting main or stable and changing a file matching docs/**/*.md. ' +
    'Create docs on ubuntu-latest. First use actions/checkout@v4, then run python -m unittest discover -s tests. ' +
    'Use concurrency.group docs-${{ github.ref }} and concurrency.cancel-in-progress true.',
  { on: { pull_request: { branches: ['main', 'stable'], paths: ['docs/**/*.md'] } },
    concurrency: { group: 'docs-${{ github.ref }}', 'cancel-in-progress': true },
    jobs: { docs: { 'runs-on': 'ubuntu-latest', steps: [checkout, testPython] } } }),
  workflowCase('required-lint', 'Trigger on pull_request for any target branch. There are two jobs, lint and test, on ubuntu-latest. ' +
    'The test job depends on lint. For each job use actions/checkout@v4, then actions/setup-python@v5 with python-version "3.12". ' +
    'Finish lint with python -m compileall -q src and test with python -m unittest discover -s tests.',
  { on: { pull_request: {} }, jobs: {
    lint: { 'runs-on': 'ubuntu-latest', steps: [checkout, setupPython('3.12'), { run: 'python -m compileall -q src' }] },
    test: { 'runs-on': 'ubuntu-latest', needs: ['lint'], steps: stepsFor('3.12') },
  } }),
  workflowCase('manual-platform', 'Trigger only with workflow_dispatch. Define a required choice input named runner. Options are ubuntu-latest and windows-latest, in that order. ' +
    'The default is ubuntu-latest. Create test on ${{ inputs.runner }}. In order, use actions/checkout@v4, actions/setup-python@v5 with python-version "3.11", ' +
    'and run python -m unittest discover -s tests.',
  { on: { workflow_dispatch: { inputs: { runner: { required: true, type: 'choice', options: ['ubuntu-latest', 'windows-latest'],
    default: 'ubuntu-latest' } } } }, jobs: { test: { 'runs-on': '${{ inputs.runner }}', steps: stepsFor('3.11') } } }),
]

export const semanticSuites = {
  ...Object.fromEntries(Object.entries({ ...artifactSuites, ...officeSuites }).map(([kind, suite]) => [kind, { names: suite.names,
    cases: suite.cases.map(({ id, request, fixture }) => ({ id, request,
      verify: artifact => runCheck(kind, submitted[kind](artifact), fixture),
    })),
  }])),
  mutation: mutationSuite,
  release: releaseSuite,
  sql: {
    names: ['duckdb', 'sql-database-assistant', 'sql-js', 'sql-queries', 'sql-query-generation', 'sqlite', 'write-sql-query'],
    cases: sqlCases,
  },
  schema: {
    names: ['json-schema-manual', 'llm-structured-output', 'structured-output', 'tool-schema-design'],
    cases: schemaCases,
  },
  workflow: {
    names: ['ci-cd', 'ci-cd-and-automation', 'ci-cd-pipeline-builder', 'github-actions',
      'github-actions-advanced', 'github-actions-generator', 'github-actions-templates'],
    cases: workflowCases,
  },
}
