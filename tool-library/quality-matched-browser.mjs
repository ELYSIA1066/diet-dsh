/** Grade matched web artifacts in Chromium without giving them access to the network or the user's browser. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { browserSuites } from './quality-matched-browser-cases.mjs'

const require = createRequire(import.meta.url)
const { JSDOM } = require('jsdom')
const policy = "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"
const artifactLimit = 24_000
const stages = { loading: 'Loading batches', empty: 'No batches match', error: 'Could not load batches', ready: 'Batch Alder' }

function candidateMarkup(artifact) {
  if (typeof artifact?.html !== 'string' || typeof artifact.css !== 'string' ||
      Buffer.byteLength(artifact.html + artifact.css) > artifactLimit) return null
  const dom = new JSDOM(artifact.html)
  try {
    const { document } = dom.window
    const blocked = 'script, iframe, object, embed, meta, link, base, svg, math, template, img, video, audio, source'
    if (document.querySelector(blocked)) return null
    const elements = [...document.body.querySelectorAll('*')]
    if (elements.some(el => [...el.attributes].some(attr => {
      if (/^(?:action|formaction)$/iu.test(attr.name)) return !/^(?:#[\w.-]*)?$/u.test(attr.value.trim())
      return /^on|^(?:src|srcdoc|href|ping|poster)$/iu.test(attr.name)
    }))) return null
    return document.body.innerHTML
  } finally { dom.window.close() }
}

async function focusStyle(page, selector) {
  return page.evaluate(selector => {
    const el = document.querySelector(selector)
    if (!el) return null
    const s = getComputedStyle(el)
    return { active: document.activeElement === el, outline: `${s.outlineStyle} ${s.outlineWidth} ${s.outlineColor}`,
      shadow: s.boxShadow, border: s.borderColor,
      isOutlined: s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0 && s.outlineColor !== 'rgba(0, 0, 0, 0)' }
  }, selector)
}

function visiblyFocused(before, after) {
  return after?.active === true && (after.isOutlined || after.shadow !== before?.shadow && after.shadow !== 'none' ||
    after.border !== before?.border)
}

async function verifyStates(page) {
  const layout = await page.evaluate(() => {
    const main = document.querySelector('main#workbench')
    return { initial: main?.dataset.state, views: [...(main?.querySelectorAll('section[data-view]') ?? [])].map(e => e.dataset.view).sort() }
  })
  const heading = await page.getByRole('heading', { level: 1, name: 'Dispatch board', exact: true }).count() === 1
  const uniqueViews = JSON.stringify(layout.views) === JSON.stringify(Object.keys(stages).sort())
  const byStage = []
  if (uniqueViews) {
    for (const [stage, text] of Object.entries(stages)) {
      const results = await page.evaluate(stage => {
        const main = document.querySelector('#workbench')
        main.dataset.state = stage
        return [...main.querySelectorAll('section[data-view]')].filter(e => e.getClientRects().length && getComputedStyle(e).visibility === 'visible')
          .map(e => ({ stage: e.dataset.view, role: e.getAttribute('role'), text: e.textContent }))
      }, stage)
      byStage.push(results.length === 1 && results[0].stage === stage && results[0].text.includes(text) &&
        (stage === 'ready' ? results[0].text.includes('Batch Birch') : results[0].role === (stage === 'error' ? 'alert' : 'status')))
    }
  }
  const toggler = await page.evaluate(() => {
    const el = document.querySelector('details#help')
    return el?.open === false && el.querySelector('summary#motion-trigger')?.textContent.trim() === 'Filter help'
  })
  const before = await focusStyle(page, '#motion-trigger')
  await page.keyboard.press('Tab')
  const focus = await focusStyle(page, '#motion-trigger')
  await page.keyboard.press('Enter')
  const toggle = await page.evaluate(() => document.querySelector('details#help')?.open === true &&
    document.querySelector('details#help')?.textContent.includes('Use the batch name'))
  return { heading, fourStates: heading && uniqueViews && layout.initial === 'ready' && byStage.every(Boolean),
    keyboardHelp: toggler === true && toggle === true, focusVisible: visiblyFocused(before, focus) }
}

async function verifyForm(page) {
  const heading = await page.getByRole('heading', { level: 1, name: 'Delivery preferences', exact: true }).count() === 1
  const [email, checkbox, save] = await Promise.all([
    page.getByRole('textbox', { name: /^Notification email(?:\s+(?:\*|required))?$/iu }).count(),
    page.getByRole('checkbox', { name: /^Send receipts(?:\s|$)/u }).count(),
    page.getByRole('button', { name: 'Save preferences', exact: true }).count(),
  ])
  const native = await page.evaluate(() => {
    const form = document.querySelector('main form#preferences')
    const address = form?.querySelector('input#notify-email[type=email][required]')
    const option = form?.querySelector('input#notify[type=checkbox]')
    const submit = form?.querySelector('button#motion-trigger')
    if (!address || !option || submit?.type !== 'submit' || form.noValidate || submit.formNoValidate) {
      return { validates: false, hint: false, startsUnchecked: false }
    }
    const hint = document.getElementById('email-hint')
    const described = address.getAttribute('aria-describedby')?.split(/\s+/u).includes('email-hint')
    const hintOK = described && hint?.textContent.trim() === 'We send delivery receipts here' && hint.getClientRects().length > 0
    address.value = ''
    const rejectsBlank = !form.checkValidity()
    address.value = 'missing-at-sign'
    const rejectsMalformed = !form.checkValidity()
    address.value = 'receipt@example.test'
    return { validates: rejectsBlank && rejectsMalformed && form.checkValidity(), hint: hintOK === true, startsUnchecked: !option.checked }
  })
  const before = await focusStyle(page, '#motion-trigger')
  const order = []
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press('Tab')
    order.push(await page.evaluate(() => document.activeElement.id))
    if (i === 1 && order[1] === 'notify') await page.keyboard.press('Space')
  }
  const changed = await page.evaluate(() => document.getElementById('notify')?.checked === true)
  const focused = await focusStyle(page, '#motion-trigger')
  return { heading, accessibleNames: email === 1 && checkbox === 1 && save === 1, validEmailOnly: native.validates,
    hint: native.hint, initialOption: native.startsUnchecked,
    keyboardOrder: JSON.stringify(order) === '["notify-email","notify","motion-trigger"]' && changed, focusVisible: visiblyFocused(before, focused) }
}

async function verifyLayoutAndMotion(page, variant) {
  await page.evaluate(() => document.activeElement?.blur())
  const widths = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
  await page.setViewportSize({ width: 320, height: 720 })
  const narrow = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
  const css = () => page.evaluate(() => {
    const target = document.getElementById('motion-trigger')
    if (!target) return null
    const s = getComputedStyle(target)
    const durations = s.transitionDuration.split(',').map(value => parseFloat(value) * (value.trim().endsWith('ms') ? 1 : 1000))
    return { durations, shadow: s.boxShadow, transform: s.transform }
  })
  const normal = await css()
  let depth = true
  if (variant === 'form' && normal && normal.shadow === 'none' && normal.transform === 'none' &&
      await page.locator('#motion-trigger').isVisible()) {
    await page.locator('#motion-trigger').hover({ timeout: 1000 })
    depth = await page.waitForFunction(() => {
      const style = getComputedStyle(document.getElementById('motion-trigger'))
      return style.transform !== 'none' || style.boxShadow !== 'none'
    }, {}, { timeout: 650 }).then(() => true, () => false)
  }
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const reduced = await css()
  return { responsive: widths && narrow, depth,
    ordinaryMotion: Boolean(normal?.durations.some(ms => ms >= 80 && ms <= 350)),
    reducedMotion: Boolean(reduced?.durations.length && reduced.durations.every(ms => ms === 0)) }
}

async function evaluateBrowserArtifact(browser, artifact, variant) {
  const markup = candidateMarkup(artifact)
  if (markup === null) return { passed: false, checks: { localHtmlCss: false } }
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false,
    viewport: { width: 1024, height: 720 }, reducedMotion: 'no-preference' })
  let unexpectedRequests = 0
  try {
    await context.route('**/*', route => { unexpectedRequests++; return route.abort() })
    const page = await context.newPage()
    page.setDefaultTimeout(1800)
    await page.setContent(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${policy}"></head><body>${markup}</body></html>`)
    await page.addStyleTag({ content: artifact.css })
    const feature = await (variant === 'states' ? verifyStates(page) : verifyForm(page))
    const layout = await verifyLayoutAndMotion(page, variant)
    const checks = { ...feature, ...layout, localHtmlCss: unexpectedRequests === 0 }
    return { passed: Object.values(checks).every(Boolean), checks }
  } finally { await context.close() }
}

const controls = {
  states: {
    html: '<main id="workbench" data-state="ready"><h1>Dispatch board</h1><section data-view="ready">Batch Alder · Batch Birch</section><section data-view="loading" role="status">Loading batches</section><section data-view="empty" role="status">No batches match</section><section data-view="error" role="alert">Could not load batches</section><details id="help"><summary id="motion-trigger">Filter help</summary><p>Use the batch name</p></details></main>',
    css: '[data-view]{display:none}[data-state=loading] [data-view=loading],[data-state=ready] [data-view=ready],[data-state=empty] [data-view=empty],[data-state=error] [data-view=error]{display:block} #motion-trigger{transition:color 160ms} #motion-trigger:focus-visible{outline:2px solid black}@media(prefers-reduced-motion:reduce){#motion-trigger{transition-duration:0s}}',
  },
  form: {
    html: '<main><h1>Delivery preferences</h1><form id="preferences"><label for="notify-email">Notification email</label><input type="email" required id="notify-email" aria-describedby="email-hint"><p id="email-hint">We send delivery receipts here</p><label><input type="checkbox" id="notify"> Send receipts</label><button type="submit" id="motion-trigger">Save preferences</button></form></main>',
    css: 'form{display:grid;gap:12px} #motion-trigger{box-shadow:0 2px 4px #ccc;transition:box-shadow 200ms}button:focus-visible{outline:2px solid black}@media(prefers-reduced-motion:reduce){#motion-trigger{transition:none}}',
  },
}

async function checkControls(browser) {
  const outcomes = {}
  for (const [variant, control] of Object.entries(controls)) {
    const positive = await evaluateBrowserArtifact(browser, control, variant)
    const mutant = variant === 'states' ? { ...control, css: control.css.replace('[data-view]{display:none}', '') }
      : { ...control, html: control.html.replace('for="notify-email"', 'for="another-input"').replace('type="email" required', 'type="text"') }
    const negative = await evaluateBrowserArtifact(browser, mutant, variant)
    assert.equal(positive.passed, true, `positive ${variant} control`)
    assert.equal(negative.checks[variant === 'states' ? 'fourStates' : 'validEmailOnly'], false)
    assert.equal(negative.passed, false, `negative ${variant} control`)
    const noMotion = await evaluateBrowserArtifact(browser, { ...control, css: control.css.replace(/@media[\s\S]+$/u, '') }, variant)
    assert.equal(noMotion.checks.reducedMotion, false)
    outcomes[variant] = { positive, negative, noMotion }
  }
  const unsafe = await evaluateBrowserArtifact(browser, { html: '<a href="https://example.test">outside</a>', css: '' }, 'form')
  assert.deepEqual(unsafe, { passed: false, checks: { localHtmlCss: false } })
  const placeholder = { ...controls.form, html: controls.form.html.replace('<form ', '<form action="#" ')
    .replace('Notification email</label>', 'Notification email <span>Required</span></label>')
    .replace('Send receipts</label>', 'Send receipts <span>After delivery</span></label>') }
  assert.equal((await evaluateBrowserArtifact(browser, placeholder, 'form')).passed, true)
  return outcomes
}

const [ledgerArg, outputArg, playwrightModule, startRequest = '0'] = process.argv.slice(2)
assert.ok(ledgerArg && outputArg && playwrightModule, 'Supply audit directory, results directory and Playwright module')
const output = resolve(outputArg)
const audit = resolve(ledgerArg)
await mkdir(output, { recursive: true })
const { chromium } = require(resolve(playwrightModule))
const browser = await chromium.launch({ headless: true, timeout: 12_000 })
try {
  const controlResults = await checkControls(browser)
  await writeFile(join(output, 'controls.json'), JSON.stringify(controlResults, null, 2) + '\n')
  if (startRequest !== 'preflight') {
    const readRows = async file => (await readFile(join(audit, file + '.ndjson'), 'utf8')).split(/\r?\n/u).filter(Boolean).map(JSON.parse)
    const [allArtifacts, wire, inputs] = await Promise.all(['matched-skill-artifacts', 'luna-wire', 'luna-submitted'].map(readRows))
    const receipts = new Map(wire.filter(row => row.kind === 'finished' && row.sent).map(row => [row.request, row]))
    const source = new Map(inputs.map(row => [row.turn, row]))
    const hash = value => createHash('sha256').update(value).digest('hex')
    const rows = []
    for (const row of allArtifacts.filter(row => Object.hasOwn(browserSuites, row.suite) && row.request > Number(startRequest))) {
      const suite = browserSuites[row.suite]
      const fixture = suite.cases.find(test => test.id === row.scenario)
      const receipt = receipts.get(row.request)
      assert.ok(fixture && hash(fixture.request) === row.prompt_sha256)
      assert.ok(receipt?.actualModel === 'gpt-6-luna' && receipt.terminal === 'response.completed' && Number.isFinite(receipt.costUSD))
      assert.equal(receipt.phase, `matched-${row.suite}-${row.round}`)
      assert.deepEqual(source.get(receipt.turn)?.ids, [row.i])
      assert.deepEqual(source.get(receipt.turn)?.scenarios, [fixture.id])
      assert.ok(row.i === 0 ? row.name === 'without-skill' : suite.names.includes(row.name))
      let evaluation
      try { evaluation = await evaluateBrowserArtifact(browser, row.artifact, fixture.variant) }
      catch (error) { evaluation = { passed: null, blocked: error.name } }
      rows.push({ tool: row.i === 0 ? row.name : 'skills:' + row.name, guide_sha256: row.guide_sha256,
        suite: 'matched-browser', case: fixture.id, variant: row.round, request: row.request,
        passed: evaluation.passed, oracle: evaluation, request_kb: receipt.requestKB, cost_usd: receipt.costUSD })
    }
    assert.ok(rows.length, 'No artifacts to verify for this batch')
    const write = (name, entries) => writeFile(join(output, name), entries.map(row => JSON.stringify(row) + '\n').join(''))
    await write('verified-ui.ndjson', rows)
    await write('runtime-skill-verified.ndjson', rows.filter(r => r.tool.startsWith('skills:') && typeof r.passed === 'boolean'))
    console.log(JSON.stringify({ artifacts: rows.length, passed: rows.filter(r => r.passed === true).length,
      pending: rows.filter(r => r.passed === null).length, browser: browser.version() }))
  } else console.log(JSON.stringify({ positiveControls: 2, negativeControls: 5, browser: browser.version() }))
} finally { await browser.close() }
