/** Grade generated test vectors against correct behavior and distinct implementations with seeded defects. */
import { isDeepStrictEqual } from 'node:util'

function fixture(id, spec, valid, correct, variants) {
  const request = 'Write a small unit test suite for the fictional pure function below. Return JSON with a cases array. ' +
    'Each entry must be {"name":"descriptive label","args":[...],"expected":...}. Use at most twelve distinct input cases. ' +
    'The runner invokes the function using args and compares its result to expected. Cover normal cases and important boundaries. ' +
    'The tests must agree with the stated contract and will also be run against unseen faulty implementations.\n' + spec

  function evaluate(artifact) {
    const cases = artifact?.cases
    const possible = Object.keys(variants).length
    if (!Array.isArray(cases) || !cases.length || cases.length > 12) {
      return { passed: false, valid: false, correct_cases: 0, possible, detected: [] }
    }
    const seen = new Set()
    let correctCases = 0
    for (const row of cases) {
      if (!row || typeof row.name !== 'string' || !row.name.trim() || !Array.isArray(row.args) ||
          !Object.hasOwn(row, 'expected') || !valid(row.args)) continue
      const key = JSON.stringify(row.args)
      if (seen.has(key) || !isDeepStrictEqual(correct(...row.args), row.expected)) continue
      seen.add(key)
      correctCases++
    }
    const sound = correctCases === cases.length
    const detected = sound ? Object.entries(variants).filter(([, run]) =>
      cases.some(row => !isDeepStrictEqual(run(...row.args), row.expected))).map(([name]) => name) : []
    return { passed: sound && detected.length === possible, valid: sound, correct_cases: correctCases, possible, detected }
  }
  return { id, request, evaluate, verify: artifact => evaluate(artifact).passed }
}

const integer = value => Number.isSafeInteger(value) && Math.abs(value) <= 1000
const record = value => value && typeof value === 'object' && !Array.isArray(value)
const clamp = (value, high) => Math.max(0, Math.min(value, high))

function clipping(start, end, duration, { normalize = true, inclusiveEnd = false, includeEmpty = false, round = false } = {}) {
  let first = normalize ? Math.min(start, end) : start
  let last = normalize ? Math.max(start, end) : end
  if (round) { first = Math.round(first / 5) * 5; last = Math.round(last / 5) * 5 }
  first = clamp(first, duration)
  last = clamp(last + Number(inclusiveEnd), duration)
  return last > first || (includeEmpty && last === first) ? [first, last] : null
}

const interval = fixture('clip-interval',
  'clip(start, end, duration) accepts three integer ticks between -1000 and 1000; duration is positive. ' +
  'Swap the endpoints when start is greater than end. Then clamp both endpoints to the closed bounds 0 and duration. ' +
  'The interval is half-open and its end is never advanced. Return null when its clamped length is zero, otherwise return [start, end]. ' +
  'Output ticks are exact, with no rounding.',
  args => args.length === 3 && args.every(integer) && args[2] > 0,
  clipping, {
    reversed_endpoints: (s, e, d) => clipping(s, e, d, { normalize: false }),
    no_lower_clamp: (s, e, d) => {
      const a = Math.min(Math.min(s, e), d), b = Math.min(Math.max(s, e), d)
      return b > a ? [a, b] : null
    },
    no_upper_clamp: (s, e) => {
      const a = Math.max(0, Math.min(s, e)), b = Math.max(0, Math.max(s, e))
      return b > a ? [a, b] : null
    },
    inclusive_end: (s, e, d) => clipping(s, e, d, { inclusiveEnd: true }),
    empty_range_retained: (s, e, d) => clipping(s, e, d, { includeEmpty: true }),
    ticks_rounded: (s, e, d) => clipping(s, e, d, { round: true }),
  })

function scanPages(pages, options = {}) {
  const selected = new Map()
  const stop = options.skipEmpty ? pages.findIndex(page => !page.length) : -1
  const input = stop === -1 ? pages : pages.slice(0, stop)
  for (const page of input) {
    for (const { id, seconds, ready } of page) {
      if ((ready || options.includeUnready) && (id.length > 0 || options.includeEmptyId)) {
        const key = options.caseFold ? id.toLowerCase() : id
        if (options.last || !selected.has(key)) selected.set(key, { id, seconds })
      }
    }
  }
  const rows = [...selected.values()]
  return options.sortIds ? rows.sort((a, b) => a.id.localeCompare(b.id, 'en')) : rows
}

const receiptFields = ' rows with id (0–12 ASCII letters, digits, underscores or hyphens), ' +
  'seconds (an integer from -1000 to 1000), and ready (a Boolean). Ignore rows whose ready is false and rows whose id is the empty string. IDs are case-sensitive. ' +
  'For each remaining ID keep the first eligible occurrence and return {id, seconds} objects in order of that first occurrence.'

const validPages = args => args.length === 1 && Array.isArray(args[0]) && args[0].length <= 8 && args[0].every(page =>
  Array.isArray(page) && page.length <= 12 && page.every(row => record(row) && typeof row.id === 'string' &&
    /^[A-Za-z0-9_-]{0,12}$/u.test(row.id) && integer(row.seconds) && typeof row.ready === 'boolean'))

const receiptDefects = {
  stops_at_empty_page: p => scanPages(p, { skipEmpty: true }),
  includes_ineligible: p => scanPages(p, { includeUnready: true }),
  accepts_empty_id: p => scanPages(p, { includeEmptyId: true }),
  case_insensitive_id: p => scanPages(p, { caseFold: true }),
  last_duplicate_wins: p => scanPages(p, { last: true }),
  sorts_ids: p => scanPages(p, { sortIds: true }),
}

const receipt = fixture('merge-page-receipts-valid-input',
  'The only valid input to merge(pages) contains zero through eight pages, each with zero through twelve' + receiptFields +
  ' Visit every supplied page, continuing after empty pages. Outside those input bounds the behavior is unspecified. Use only valid inputs in the tests.',
  validPages, scanPages, receiptDefects)

const formerReceipt = fixture('merge-page-receipts',
  'merge(pages) visits up to eight pages even if a page is empty. Each page has at most twelve' + receiptFields,
  validPages, scanPages, receiptDefects)

function subtotal(rows, options = {}) {
  const groups = new Map()
  for (const row of rows) {
    const region = (options.noTrim ? row.region : row.region.trim()).toUpperCase()
    if ((!region && !options.emptyRegion) || (!options.noFilter && row.state === 'draft')) continue
    if (options.ignoreNegative && row.cents < 0) continue
    const cents = options.absVal ? Math.abs(row.cents) : row.cents
    groups.set(region, (groups.get(region) ?? 0) + cents)
  }
  const totals = [...groups].filter(([, cents]) => !options.dropZero || cents !== 0)
  return totals.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([region, cents]) => ({ region, cents }))
}

const ledger = fixture('rollup-signed-cents',
  'rollup(rows) receives at most sixteen rows with region (0–12 ASCII letters or spaces), state (posted or draft), and cents (integer from -1000 to 1000). ' +
  'Ignore drafts. Trim leading and trailing spaces and uppercase region. Discard an empty region after trimming. ' +
  'Sum cents by the normalized region, including negative amounts and keeping groups whose total is zero. ' +
  'Return {region, cents} objects sorted by normalized region ascending.',
  args => args.length === 1 && Array.isArray(args[0]) && args[0].length <= 16 && args[0].every(row =>
    record(row) && typeof row.region === 'string' && /^[a-zA-Z ]{0,12}$/u.test(row.region) &&
    integer(row.cents) && ['posted', 'draft'].includes(row.state)),
  subtotal, {
    includes_drafts: p => subtotal(p, { noFilter: true }),
    fails_to_trim: p => subtotal(p, { noTrim: true }),
    keeps_empty_region: p => subtotal(p, { emptyRegion: true }),
    discards_negatives: p => subtotal(p, { ignoreNegative: true }),
    makes_negatives_positive: p => subtotal(p, { absVal: true }),
    loses_zero_totals: p => subtotal(p, { dropZero: true }),
  })

export const mutationSuite = {
  names: ['apply-test-driven-development', 'javascript-testing-patterns', 'python-testing-patterns', 'software-testing',
    'tdd', 'test-driven-development', 'test-generator', 'quality-unit-testing', 'unit-testing-test-generate',
    'vitest', 'vitest-skill', 'write-unit-test', 'code-showcase-testing-patterns', 'testing-patterns'],
  cases: [interval, receipt, ledger],
  archivedCases: [{ ...formerReceipt, reason: 'ambiguous_input_bound' }],
}
