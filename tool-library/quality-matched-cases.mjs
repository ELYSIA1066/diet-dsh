/** Shared fixtures for directly comparable Skill work samples. */
import { createRequire } from 'node:module'
import { isDeepStrictEqual } from 'node:util'
import { semanticSuites } from './quality-matched-semantics.mjs'
import { browserSuites } from './quality-matched-browser-cases.mjs'
import { deliverySuites } from './quality-matched-delivery-cases.mjs'

const require = createRequire(import.meta.url)
const { JSDOM } = require('jsdom')

const commits = [
  ['fix', 'parser', 'Ignore empty rows in comma-separated imports.', 'A blank record triggered a parse error.', /empty|blank/i, /row|record/i],
  ['feat', 'export', 'Add a JSON export option for inventory records.', 'The previous exporter supported only CSV.', /json/i, /export/i],
  ['docs', 'guide', 'Describe uploading subtitle files in the guide. No runtime code changed.', 'Show accepted caption formats.', /subtitle|caption/i, /upload|format/i],
  ['test', 'search', 'Add only a regression test for empty search queries.', 'Prevent regressions in the empty-query path.', /empty|blank/i, /search|quer/i],
  ['refactor', 'render', 'Extract a shared layout helper without changing rendered output.', 'The two callers previously duplicated the same layout code.', /layout/i, /extract|shar|reus/i],
  ['perf', 'cache', 'Memoize image dimensions to avoid repeated metadata reads.', 'Render time dropped from 48 ms to 32 ms.', /dimension|metadata/i, /cache|memo|repeat/i],
  ['build', 'package', 'Switch the packaging target to ZIP without changing source code.', 'The deployment expects one ZIP archive.', /zip/i, /packag|target|archiv/i],
  ['feat', 'api', 'Replace v1 delivery ID field `asset` with `asset_id`. This is a breaking change.', 'Clients must use the new field.', /asset/i, /rename|replac|identif|field/i, true],
]

function commitCase([type, scope, change, reason, subjectA, subjectB, breaking], index) {
  const request = [
    'Draft the actual Conventional Commits message for the staged change below. The user chose scope ' + scope + '.',
    'Use English and an imperative subject. Include the scope and keep the first line at most 72 characters.',
    'For a breaking change, include the ! marker and a BREAKING CHANGE footer that explains the client migration.',
    'Only include staged changes. The unstaged color palette update is out of scope.',
    'Staged change: ' + change, 'Reason: ' + reason,
    'Return {"message": "the raw commit message"}.',
  ].join('\n')
  return { id: 'commit-' + (index + 1), request, verify(artifact) {
    if (typeof artifact.message !== 'string') return false
    const [heading, ...body] = artifact.message.trim().split(/\r?\n/u)
    const parts = /^([a-z]+)\(([^)]+)\)(!?): (.+)$/u.exec(heading)
    if (!parts) return false
    const [, actualType, actualScope, bang, subject] = parts
    const typeMatches = actualType === type || (type === 'build' && actualType === 'chore')
    const footer = body.find(line => line.startsWith('BREAKING CHANGE: '))
    // The deployable format changes in this fixture, so clients may need to migrate.
    const breakingMatches = breaking ? bang && footer?.includes('asset_id') && /\basset\b/u.test(footer)
      : type === 'build' && bang ? /\bZIP\b/iu.test(footer ?? '') : !bang && !footer
    return Boolean(typeMatches && actualScope === scope && breakingMatches && heading.length <= 72 &&
      subjectA.test(subject) && subjectB.test(subject) && !/\bpalette\b/iu.test(artifact.message) &&
      /^(?:add|allow|avoid|cache|change|cover|deduplicate|describe|document|enable|extract|factor|generate|handle|ignore|introduce|memoize|optimize|package|prevent|provide|reduce|rename|replace|reuse|share|skip|support|switch|test|update|use|validate)\b/iu.test(subject))
  } }
}

const tables = [
  { csv: 'asset_id,status,minutes\nA,ready,4\nB,draft,9\nC,ready,3\n', ids: ['A', 'C'], value: 7 },
  { csv: 'asset_id,status,minutes\n"Stage, east",ready,2\n"Line ""B""",ready,8\nArchive,hold,2\n', ids: ['Stage, east', 'Line "B"'], value: 10 },
  { csv: '\uFEFFasset_id,status,minutes\r\nD,ready,7\r\nE,hold,6\r\nF,ready,0\r\n', ids: ['D', 'F'], value: 7 },
  { csv: 'asset_id,status,minutes\nA,ready,\nB,ready,4\nC,ready,-1\nD,ready,nope\n', ids: ['B'], value: 4 },
  { csv: 'asset_id,status,minutes\nA,ready,0.5\nB,ready,1.25\nA,ready,0.25\nC,Ready,10\n', ids: ['A', 'B', 'A'], value: 2 },
  { csv: 'asset_id,status,minutes\n"North\nDeck",ready,6\nÅ,ready,2\nBeta,hold,12\n', ids: ['North\nDeck', 'Å'], value: 8 },
  { csv: 'asset_id,status,minutes\nA,ready,\nB,hold,12\nC,ready,-2\nD,ready,Infinity\n', ids: [], value: 0 },
  { csv: 'asset_id,status,minutes\n001,ready,01\n01,ready,2.5\n1,ready,3.5\n', ids: ['001', '01', '1'], value: 7 },
]

function csvCase({ csv, ids, value }, index) {
  const request = 'Read the supplied CSV and produce the delivery summary as an object with keys asset_ids and total_minutes. ' +
    'Use exactly status ready. Only include rows whose minutes field is a finite non-negative decimal number, excluding blank. ' +
    'Keep asset_ids as strings in input order, including any repeated IDs. Sum minutes over the included rows. ' +
    'The string literal below encodes the entire UTF-8 CSV.\n' + JSON.stringify(csv)
  return { id: 'table-' + (index + 1), request, verify: valueFromModel => isDeepStrictEqual(valueFromModel, { asset_ids: ids, total_minutes: value }) }
}

const markdown = [
  ['# Run 7\n\nCarry **two** kits & a meter.', [['h1', 'Run 7'], ['p strong', 'two'], ['p', 'Carry two kits & a meter.']]],
  ['- Ship\n- Verify\n\n> Keep the receipt.', [['ul li:first-child', 'Ship'], ['ul li:last-child', 'Verify'], ['blockquote p', 'Keep the receipt.']]],
  ['```text\n<h1>literal</h1>\n```\n\n## Actual', [['pre code', '<h1>literal</h1>'], ['h2', 'Actual']], ['h1']],
  ['[Archive](https://example.test/archive) and `x < y`.', [['p a', 'Archive', { href: 'https://example.test/archive' }], ['p code', 'x < y']]],
  ['A ![blue notebook](notebook.png) and **B**.', [['img', '', { alt: 'blue notebook', src: 'notebook.png' }], ['strong', 'B']]],
  ['| Field | Value |\n| --- | --- |\n| Batch | 31 |', [['table th:first-child', 'Field'], ['table tbody td:last-child', '31']]],
  ['## Résumé\n\nTurn *right* > **left**.', [['h2', 'Résumé'], ['em', 'right'], ['strong', 'left'], ['p', 'Turn right > left.']]],
  ['1. Start\n2. Stop\n\n---\n\nDone.', [['ol li:first-child', 'Start'], ['ol li:last-child', 'Stop'], ['hr', ''], ['p', 'Done.']]],
]

function markupCase(id, request, requirements, absent = []) {
  return { id, request, verify(artifact) {
    if (typeof artifact.html !== 'string' || artifact.html.length > 16_384) return false
    const dom = new JSDOM(artifact.html)
    try {
      const { document } = dom.window
      const normalize = text => text.trim().replace(/\s+/gu, ' ')
      return !document.querySelector('script, iframe, object, embed, base') && !absent.some(selector => document.querySelector(selector)) &&
        requirements.every(([selector, expected, attributes = {}]) => {
          const element = document.querySelector(selector)
          if (!element) return false
          const actual = normalize(element.textContent)
          return (expected === null || (expected instanceof RegExp ? expected.test(actual) : actual === expected)) &&
            Object.entries(attributes).every(([name, value]) => element.getAttribute(name) === value)
        })
    } finally {
      dom.window.close()
    }
  } }
}

const accessibility = [
  ['Associate the label with the existing destination input using an explicit for/id pair.',
    '<label>Destination</label><input id="destination" name="dest">', [['label[for="destination"]', 'Destination'], ['input#destination[name="dest"]', '']]],
  ['Use a native button with accessible name Save draft. The button must not submit the form.',
    '<form><div id="save" onclick="save()">Save draft</div></form>', [['form button#save[type="button"]', 'Save draft']]],
  ['Make this decorative image silent for assistive technology. Preserve the image source and visible caption.',
    '<figure><img src="paper.png" alt="Paper texture"><figcaption>Credit: Studio</figcaption></figure>',
    [['figure img[src="paper.png"][alt=""]', ''], ['figcaption', 'Credit: Studio']]],
  ['Use a polite status live region as a native ARIA status role. Keep the existing ID and text.',
    '<p id="progress">2 files checked</p>', [['#progress[role="status"]', '2 files checked']]],
  ['Give this icon-only native button an accessible name, Close notice, using aria-label. Hide the icon from assistive technology.',
    '<button id="close"><span class="icon">×</span></button>', [['button#close[aria-label="Close notice"] span.icon[aria-hidden="true"]', '×']]],
  ['Identify the table column headings using cells with scope col. Keep the data cells and values.',
    '<table><tr><td>Batch</td><td>Count</td></tr><tr><td>A</td><td>12</td></tr></table>',
    [['tr:first-child th[scope="col"]:first-child', 'Batch'], ['tr:first-child th[scope="col"]:last-child', 'Count'], ['tr:last-child td:last-child', '12']]],
  ['Mark the error input invalid, and associate the existing error description using aria-describedby. Keep the label.',
    '<label for="tube">Tube</label><input id="tube" value="?"><p id="problem">Use a numeric tube ID.</p>',
    [['label[for="tube"]', 'Tube'], ['input#tube[aria-invalid="true"][aria-describedby="problem"]', ''], ['p#problem', 'Use a numeric tube ID.']]],
  ['Add a skip link to Main content using href="#main" before the navigation. Keep the native main landmark.',
    '<nav>Sections</nav><main id="main"><h1>Dispatch</h1></main>',
    [['a[href="#main"]', /^(?:skip to )?main content$/iu], ['a[href="#main"] + nav', 'Sections'], ['main#main h1', 'Dispatch']]],
]

function communication(id, prompt, sections) {
  const request = 'Write a complete, unsent internal draft using only the fictional facts below. Return JSON with subject and markdown. ' +
    'Use level-two Markdown headings exactly as named and keep the order. Keep any stated date, number, feature and role verbatim.\n' + prompt
  return { id, request, verify(artifact) {
    if (typeof artifact.subject !== 'string' || !artifact.subject.trim() || typeof artifact.markdown !== 'string' || artifact.markdown.length > 4500) return false
    const parts = [...artifact.markdown.matchAll(/^## ([^\n\r]+)\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/gmu)]
    return parts.length === sections.length && sections.every(([heading, facts], i) => {
      const label = parts[i][1].trim()
      const body = parts[i][2].toLowerCase()
      return (typeof heading === 'string' ? label === heading : heading.test(label)) && facts.every(fact => body.includes(fact.toLowerCase()))
    })
  } }
}

/** Candidate names are scoped to the part of the documented capability these fixtures exercise. */
export const matchedSuites = {
  ...deliverySuites,
  ...browserSuites,
  ...semanticSuites,
  comms: {
    names: ['internal-comms', 'internal-comms-anthropic'],
    cases: [
      communication('three-part-project-update', 'Prepare a 3P status draft for the fictitious Studio Atlas update. ' +
        'In Progress state that 18 of 24 export templates have passed validation. In Plans say the team will run the remaining six on 14 August. ' +
        'In Problems state that the Japanese glossary is missing and blocks localized release notes.',
      [[/^(?:In )?Progress$/u, ['18 of 24', 'export templates']], ['Plans', ['14 August', 'remaining six']],
        ['Problems', ['Japanese glossary', 'localized release notes']]]),
      communication('archive-faq', 'Prepare a short FAQ draft on the fictitious Shared Vault. Use the section headings Who can archive?, Where are archived items?, and How long can items be restored? ' +
        'The permitted roles are Editor and Owner. Archived items go into Shared Vault and still exist in the source workspace. Restore can be requested for 14 days.',
      [['Who can archive?', ['Editor', 'Owner']], ['Where are archived items?', ['Shared Vault', 'source workspace']],
        ['How long can items be restored?', ['14 days']]]),
    ],
  },
  react: {
    names: ['code-showcase-react-ui-patterns', 'react-ui-patterns'],
    cases: [
      markupCase('cold-load', 'Render the actual accessible HTML fragment for a fictional React Recent Exports panel. ' +
        'Keep the h2 Recent Exports. The first network read is pending and there are no prior exports. ' +
        'Show an aria-busy section with a native status role containing Loading exports. Do not put placeholder rows in a list. ' +
        'Return the HTML fragment in a single html field.',
      [['section[aria-busy="true"] h2', 'Recent Exports'], ['section[aria-busy="true"] [role="status"]', 'Loading exports']], ['li', '[role="alert"]']),
      markupCase('refresh-with-data', 'Render the actual HTML fragment for the fictional React Recent Exports panel during background refresh. ' +
        'Keep the h2 Recent Exports and the existing usable list, with Night.wav then Day.mp4. ' +
        'Show Refreshing exports in a separate status role while fetching. Do not replace, hide, or disable the list, and do not show an alert. ' +
        'Return the HTML fragment in a single html field.',
      [['h2', 'Recent Exports'], ['ul li:first-child', 'Night.wav'], ['ul li:last-child', 'Day.mp4'], ['[role="status"]', 'Refreshing exports']],
      ['[role="alert"]', 'ul[hidden]', 'ul[aria-hidden="true"]']),
      markupCase('failed-refresh', 'Render the actual HTML fragment for the fictional React Recent Exports panel. ' +
        'The first fetch succeeded and contains Clip A. The background refresh has now failed. Preserve Clip A in the list. ' +
        'Show an alert containing Could not refresh exports and a native enabled button labeled Retry inside the alert. ' +
        'Return the HTML fragment in a single html field.',
      [['ul li', 'Clip A'], ['[role="alert"] button:not(:disabled):not([aria-disabled="true"])', 'Retry'],
        ['[role="alert"]', /^Could not refresh exports[.!]?\s*Retry$/u]], ['[role="status"]', 'ul[hidden]', 'ul[aria-hidden="true"]']),
    ],
  },
  commits: {
    names: ['commit-message-storyteller', 'conventional-commit', 'conventional-commit-review', 'git-commit-helper',
      'git-commit-message', 'git-commit-pro', 'propose-conventional-commit'],
    cases: commits.map(commitCase),
  },
  csv: {
    names: ['csv-data-summarizer', 'csv-parse', 'data-cleaning', 'spreadsheet-analysis'],
    cases: tables.map(csvCase),
  },
  markdown: {
    names: ['baoyu-markdown-to-html', 'markdown-html-orchestrator'],
    cases: markdown.map(([source, required, absent], index) => markupCase('markdown-' + (index + 1),
      'Convert this Markdown to a semantically equivalent HTML fragment. Return JSON with a single html string. ' +
      'Support tables and escape markup in code. Do not add scripts, styles, wrapper copy, or unrelated content.\n' + source,
      required, absent)),
  },
  accessibility: {
    names: ['accessibility', 'accessibility-audit', 'accessibility-auditor', 'accessibility-compliance-accessibility-audit',
      'accessibility-engineering', 'accessibility-testing', 'audit-accessibility', 'better-accessibility', 'fixing-accessibility',
      'a11y-audit', 'accessibility-compliance', 'design-accessibility-standards', 'ui-a11y', 'wcag-audit-patterns'],
    cases: accessibility.map(([task, source, required], index) => markupCase('accessibility-' + (index + 1),
      task + ' Return the corrected HTML itself in a JSON field html. Preserve existing content and unrelated attributes.\n' + source,
      required)),
  },
}
