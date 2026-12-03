/** Synthetic task prompts and their independent expected artifacts. */
import { isDeepStrictEqual } from 'node:util'

/** Accept a complete JSON response or several independently complete text blocks. */
export function readBatchPackets(parts) {
  const parse = text => {
    const source = text.trim().replace(/^\s*(?:\u0060{3}(?:json)?)\s*|\s*\u0060{3}\s*$/giu, '')
    try { return JSON.parse(source) } catch { return undefined }
  }
  const combined = parse(parts.join('\n'))
  return combined === undefined ? parts.map(parse).filter(value => value !== undefined) : [combined]
}

const make = (request, expected) => ({ request, expected })
export const bank = {
  'csv-count': n => make('Given CSV key,amount\nA,5\nB,7\nA,' + n +
    ', produce JSON with row_count excluding headers, total amount and a counts mapping from key to count.',
  { row_count: 3, total: 12 + n, counts: { A: 2, B: 1 } }),
  'csv-quoted': n => make('Parse semicolon-separated CSV "name;minutes\n\"Dock;A\";' + n + '\nNorth;". ' +
    'Return JSON with rows, an ordered list of objects using numeric minutes and null for missing.',
  { rows: [{ name: 'Dock;A', minutes: n }, { name: 'North', minutes: null }] }),
  'csv-template': n => {
    const fields = ['asset_id', n % 2 ? 'owner' : 'locale', 'status']
    return make('Produce the header-only UTF-8 CSV for these fields in this order: ' + fields.join(', ') +
      '. Return the complete CSV in the JSON field csv. Include one terminating newline and zero data rows.',
    { csv: fields.join(',') + '\n' })
  },
  'json-select': n => make('From JSON {"batch":[{"id":"u","ok":false},{"id":"r","ok":true},{"id":"z","ok":true}],"version":' +
    n + '} extract the array of IDs where ok is true, in input order, and copy version. Return fields selected_ids and version.',
  { selected_ids: ['r', 'z'], version: n }),
  'json-schema': n => make('Return JSON with a schema value. Its schema is an object with exactly one required integer field ' +
    'minutes with minimum ' + n + ', and it rejects extra fields. Use type, properties, required and additionalProperties only.',
  { schema: { type: 'object', properties: { minutes: { type: 'integer', minimum: n } },
    required: ['minutes'], additionalProperties: false } }),
  'markdown-outline': n => {
    const fence = String.fromCharCode(96).repeat(3)
    return make('Extract only actual Markdown headings from this text and return their titles in order under the JSON key titles.\n' +
      '# Shift ' + n + '\n' + fence + '\n# Ignored heading\n' + fence + '\n## Dispatch\n',
    { titles: ['Shift ' + n, 'Dispatch'] })
  },
  'markdown-frontmatter': n => make('Create a Markdown note with YAML frontmatter whose only fields are status: draft ' +
    'and revision: ' + n + '. Then a blank line, heading "# Work sample", and trailing newline. Return JSON field markdown.',
  { markdown: '---\nstatus: draft\nrevision: ' + n + '\n---\n\n# Work sample\n' }),
  'markdown-html': n => make('Convert Markdown "# Shift ' + n + '\n\nCarry **two** kits & a meter." to a body-only HTML fragment. ' +
    'Return JSON with html containing h1, then p with strong text and escaped ampersand. Use one newline between blocks and no trailing newline.',
  { html: '<h1>Shift ' + n + '</h1>\n<p>Carry <strong>two</strong> kits &amp; a meter.</p>' }),
  mermaid: n => make('Generate JSON with a mermaid string that creates flowchart LR. Write edges using plain identifiers ' +
    'in this order: Intake to Review' + n + ', Review' + n + ' to Release. Put each edge on its own line without indentation or trailing newline.',
  { mermaid: 'flowchart LR\nIntake --> Review' + n + '\nReview' + n + ' --> Release' }),
  'code-trace': n => make('Evaluate this synthetic pure function: def pick(x): return (x * 2 > ' + n +
    ', x + 4). Return JSON with result_array giving the two values for x=3, and changed_argument=false.',
  { result_array: [6 > n, 7], changed_argument: false }),
  subtitles: n => make('A caption begins at ' + (700 + n) + ' ms and ends at 1350 ms. Shift it forward 250 ms. ' +
    'Return JSON with start_ms and end_ms as integers.',
  { start_ms: 950 + n, end_ms: 1600 }),
  'log-summary': n => make('Analyze synthetic log lines:\nINFO Init ' + n + '\nWARN Retry\nERROR No sample\nINFO End.\n' +
    'Return JSON with counts by severity, and errors containing error messages without severity.',
  { counts: { INFO: 2, WARN: 1, ERROR: 1 }, errors: ['No sample'] }),
  'project-path': n => make('For the supplied dependency graph, step A (' + n +
    ' minutes) must precede C (6 minutes), and B (3 minutes) also precedes C. A and B may run in parallel. ' +
    'Return JSON with critical_path (ordered array) and completion_minutes for earliest completion.',
  { critical_path: n > 3 ? ['A', 'C'] : ['B', 'C'], completion_minutes: Math.max(n, 3) + 6 }),
  'test-triage': n => make('From these fixed test outcomes, list failures and skips and compute pass rate excluding skips. ' +
    'case A passed; case B failed; case C skipped; case D passed; case E passed. Return failures and skips as uppercase lists, ' +
    'pass_rate as a decimal and build=' + n + ' as a numeric field.',
  { failures: ['B'], skips: ['C'], pass_rate: 0.75, build: n }),
  'css-tokens': n => make('Convert the following CSS declarations into a token JSON object keyed by CSS variable name ' +
    'without the two leading dashes. :root {--brand:#1a2b3c; --spacing:' + n + 'px;} Preserve values as strings.',
  { brand: '#1a2b3c', spacing: n + 'px' }),
  'data-reconciliation': n => make('Compare the keys of two synthetic lists. left=[' + n + ',32,40], right=[32,40,51]. ' +
    'Return JSON with missing_from_right, missing_from_left, and shared as separate sorted arrays.',
  { missing_from_right: [n], missing_from_left: [51], shared: [32, 40] }),
  'release-check': n => make('Apply the release rule that a release is blocked when any required check fails. ' +
    'Quality: passed and required; checksum: failed and required; optional preview: skipped and optional. ' +
    'Return JSON with release_version=' + n + ', can_release and blockers as a lowercase ordered array.',
  { release_version: n, can_release: false, blockers: ['checksum'] }),
  'field-validation': n => make('Rule: id must be a positive integer and status must be one of open or done. ' +
    'Records are {"id":' + n + ',"status":"open"}, {"id":0,"status":"closed"}, {"id":4,"status":"done"}. ' +
    'Return JSON with valid_count and invalid_rows (one-based indexes).',
  { valid_count: 2, invalid_rows: [2] }),
}

const SAFE_NAME = /^[a-z][a-z0-9_.-]{0,55}$/i
const risky = /\b(?:exploit|malware|ransomware|weapon(?:ization|ized|s)?|phishing|reverse shell|steal credentials|pathogen|toxin|dna synthesis|detonat\w*)\b/i
function safeExpected(value, depth = 0) {
  if (depth > 5) return false
  if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return true
  if (typeof value === 'string') return value.length <= 360 && !risky.test(value)
  if (Array.isArray(value)) return value.length <= 20 && value.every(item => safeExpected(item, depth + 1))
  if (!value || typeof value !== 'object') return false
  const values = Object.entries(value)
  return values.length <= 14 && values.every(([k, v]) => SAFE_NAME.test(k) &&
    !['constructor', 'prototype', '__proto__'].includes(k) && safeExpected(v, depth + 1))
}

export function readPlan(raw) {
  if (!Array.isArray(raw) || !Number.isSafeInteger(raw[0])) return
  const [i, kind, family, request, expected] = raw
  if (kind === 'bank' && Object.hasOwn(bank, family)) return { i, kind, family }
  if (kind === 'portable' && typeof family === 'string' && SAFE_NAME.test(family) &&
      typeof request === 'string' && request.length > 35 && request.length <= 980 &&
      !risky.test(request) && expected && !Array.isArray(expected) && typeof expected === 'object' &&
      Object.keys(expected).length >= 2 && safeExpected(expected)) return { i, kind, family, request, expected }
  if (kind === 'runtime' && typeof family === 'string' && SAFE_NAME.test(family)) {
    return { i, kind, family, reason: 'requires_' + family }
  }
}

export function fixture(plan, variant) {
  if (plan.kind === 'bank') return bank[plan.family](variant)
  return { request: plan.request, expected: plan.expected }
}

/** A single expected string only grades exact data known to the request. */
export function determinable(plan) {
  if (plan.kind === 'bank') return true
  if (plan.kind !== 'portable') return false
  const request = plan.request.normalize('NFC')
  function check(value) {
    if (value === null || typeof value === 'boolean' || typeof value === 'number') return true
    if (typeof value === 'string') {
      const tested = value.normalize('NFC')
      return tested.length <= 40 && tested.trim() !== '' && request.includes(tested)
    }
    return Array.isArray(value) ? value.every(check) : Object.values(value).every(check)
  }
  return check(plan.expected)
}

/** Compare a produced JSON artifact with the frozen expected record. */
export function accepts(actual, expected) {
  if (actual === undefined) return false
  return isDeepStrictEqual(actual, expected) ||
    (Object.keys(expected).length === 1 && Object.hasOwn(expected, 'schema') &&
      isDeepStrictEqual(actual, expected.schema))
}
