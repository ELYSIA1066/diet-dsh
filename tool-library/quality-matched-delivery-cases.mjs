/** Business fixtures shared by product, planning, operations, and onboarding Skills. */
import { isDeepStrictEqual } from 'node:util'

const compare = isDeepStrictEqual

function artifactFixture(id, request, reference, counterexamples, check) {
  return { id, request, verify: artifact => Boolean(artifact && check(artifact)), reference, counterexamples }
}

function byId(items) {
  if (!Array.isArray(items)) return new Map()
  return new Map(items.filter(item => item && typeof item.id === 'string').map(item => [item.id, item]))
}

function acceptanceCase({ id, label, media, limit, extensionFirst, inputs }) {
  const priority = extensionFirst ? ['unsupported_type', 'too_large'] : ['too_large', 'unsupported_type']
  function expected({ selected, format, sizeKB, ready, alreadyQueued }) {
    if (selected === 0) return 'empty_selection'
    const violations = new Set()
    if (sizeKB > limit) violations.add('too_large')
    if (!media.includes(format)) violations.add('unsupported_type')
    for (const code of priority) if (violations.has(code)) return code
    if (!ready) return 'not_ready'
    if (alreadyQueued) return 'existing_job'
    return 'queued'
  }
  const reference = { cases: inputs.map(input => ({ id: input.id, outcome: expected(input) })) }
  const omissions = { cases: reference.cases.slice(1) }
  const copied = structuredClone(reference)
  const tie = copied.cases.find(row => row.id === 'two-rejections')
  tie.outcome = priority[1]
  const request = [
    'Write the executable acceptance matrix for the fictional ' + label + ' feature. Work only from the supplied rules and test inputs.',
    'For a request, first reject an empty selection as empty_selection. For a nonempty selection compare the total file size and tested format.',
    'Supported formats: ' + media.join(', ') + '. The maximum total size is ' + limit + ' KB inclusive.',
    'When both file checks fail, ' + priority[0] + ' takes precedence over ' + priority[1] + '.',
    'After those checks, an unready request gives not_ready. A ready request that is already queued gives existing_job and creates no new job.',
    'Any other ready request gives queued. Ignore details absent from this specification.',
    'Return JSON with cases as an array. Each case has exactly the supplied id and the outcome code. Include every id once.',
    JSON.stringify(inputs),
  ].join('\n')
  return artifactFixture(id, request, reference, [omissions, copied], artifact => {
    const actual = byId(artifact.cases)
    return Array.isArray(artifact.cases) && artifact.cases.length === inputs.length && actual.size === inputs.length &&
      inputs.every(input => actual.get(input.id)?.outcome === expected(input))
  })
}

function selectionInputs(format, limit) {
  return [
    { id: 'exact-limit', selected: 1, format, sizeKB: limit, ready: true, alreadyQueued: false },
    { id: 'empty', selected: 0, format, sizeKB: 0, ready: false, alreadyQueued: false },
    { id: 'two-rejections', selected: 1, format: 'unsupported', sizeKB: limit + 1, ready: true, alreadyQueued: true },
    { id: 'unsupported-only', selected: 1, format: 'unsupported', sizeKB: 2, ready: true, alreadyQueued: false },
    { id: 'big-only', selected: 1, format, sizeKB: limit + 1, ready: true, alreadyQueued: false },
    { id: 'duplicate', selected: 2, format, sizeKB: limit - 1, ready: true, alreadyQueued: true },
    { id: 'premature', selected: 1, format, sizeKB: limit - 1, ready: false, alreadyQueued: true },
  ]
}

const requirementCases = [
  acceptanceCase({ id: 'picture-export', label: 'local image export', media: ['png','webp'], limit: 480,
    extensionFirst: true, inputs: selectionInputs('webp', 480) }),
  acceptanceCase({ id: 'caption-import', label: 'local caption import', media: ['srt','vtt'], limit: 96,
    extensionFirst: false, inputs: selectionInputs('vtt', 96) }),
]

function scheduleCase(id, tasks, horizon, example) {
  const byTask = new Map(tasks.map(task => [task.id, task]))
  let earliest = horizon
  const chosen = new Map()

  function noOverlap(task, start) {
    return [...chosen].every(([id, assigned]) => {
      const other = byTask.get(id)
      return other.owner !== task.owner || assigned + other.duration <= start || start + task.duration <= assigned
    })
  }

  // Enumerate bounded starts for the independent optimum, with all prerequisites ordered in the input.
  function enumerate(index, finish) {
    if (index === tasks.length) {
      earliest = Math.min(earliest, finish)
      return
    }
    const task = tasks[index]
    const first = Math.max(0, ...task.needs.map(id => chosen.get(id) + byTask.get(id).duration))
    for (let start = first; start + task.duration <= earliest; start++) {
      if (!noOverlap(task, start)) continue
      chosen.set(task.id, start)
      enumerate(index + 1, Math.max(finish, start + task.duration))
      chosen.delete(task.id)
    }
  }
  enumerate(0, 0)
  const wrong = structuredClone(example)
  const laneTask = wrong.schedule.find(row => row.id === tasks[1].id)
  laneTask.start = wrong.schedule.find(row => row.id === tasks[0].id).start
  const request = [
    'Produce the actual dependency and capacity schedule for this fictional delivery project, starting at day 0.',
    'Every task in the supplied schedule requirements is required. A task runs without interruption for duration calendar days.',
    'An owner can run at most one task at a time. Prerequisites must finish before or at the next start. Other owners can work in parallel.',
    'Choose integer start days from 0. Minimize the delivery finish day, defined as the maximum of start plus duration.',
    'Return JSON with schedule as an array of objects with id and start, and with finish as a number. Ties are fine. Include every specified task exactly once.',
    JSON.stringify(tasks),
  ].join('\n')
  return artifactFixture(id, request, example, [wrong, { schedule: example.schedule.slice(1), finish: example.finish }],
    artifact => {
      const place = byId(artifact.schedule)
      if (!Array.isArray(artifact.schedule) || place.size !== tasks.length || artifact.schedule.length !== tasks.length ||
        !tasks.every(task => Number.isInteger(place.get(task.id)?.start) && place.get(task.id).start >= 0)) return false
      const end = task => place.get(task.id).start + task.duration
      const finish = Math.max(...tasks.map(end))
      const timing = tasks.every(task => task.needs.every(id => end(byTask.get(id)) <= place.get(task.id).start))
      const owners = tasks.every((task,index) => tasks.slice(index + 1).every(other =>
        task.owner !== other.owner || end(task) <= place.get(other.id).start || end(other) <= place.get(task.id).start))
      return owners && timing && finish === artifact.finish && finish === earliest
    })
}

const planCases = [
  scheduleCase('review-and-build', [
    { id: 'catalog', duration: 2, owner: 'design', needs: [] },
    { id: 'labels', duration: 1, owner: 'design', needs: [] },
    { id: 'worker', duration: 3, owner: 'build', needs: ['catalog'] },
    { id: 'layout', duration: 1, owner: 'build', needs: ['labels'] },
    { id: 'accept', duration: 2, owner: 'review', needs: ['worker','layout'] },
  ], 12, { schedule: [{ id:'catalog',start:0 },{ id:'labels',start:2 },{ id:'worker',start:2 },
    { id:'layout',start:5 },{ id:'accept',start:6 }], finish:8 }),
  scheduleCase('two-release-lanes', [
    { id: 'records', duration: 1, owner: 'design', needs: [] },
    { id: 'labels', duration: 2, owner: 'design', needs: [] },
    { id: 'render', duration: 2, owner: 'build', needs: ['records'] },
    { id: 'fixture', duration: 1, owner: 'check', needs: ['records'] },
    { id: 'verify', duration: 2, owner: 'check', needs: ['fixture','labels','render'] },
  ], 12, { schedule: [{ id:'records',start:0 },{ id:'labels',start:1 },{ id:'render',start:1 },
    { id:'fixture',start:1 },{ id:'verify',start:3 }], finish:5 }),
]

function recoveryCase(id, context, attempts) {
  function steps(event) {
    const action = ['check_manifest']
    if (event.status === 'unknown') return [...action, 'hold_release', 'notify_operator']
    if (event.status === 'failed' || !event.hashMatches) {
      action.push('hold_release')
      if (event.sourceIntact && event.attemptsLeft > 0) return [...action, 'rebuild_scratch', 'verify_again']
      return [...action, 'notify_operator']
    }
    if (!event.sourceIntact || !event.checksPassed) return [...action, 'hold_release', 'notify_operator']
    return event.previewOnly ? [...action, 'record_preview'] : [...action, 'release_copy']
  }
  const reference = { scenarios: attempts.map(item => ({ id:item.id, steps:steps(item) })) }
  const shortcut = structuredClone(reference)
  shortcut.scenarios.at(0).steps = ['release_copy']
  const swapped = structuredClone(reference)
  swapped.scenarios.find(row => row.steps.includes('rebuild_scratch')).steps.reverse()
  const request = [
    'Create a machine-readable recovery runbook for a fictional local ' + context + ' job. This is a procedure exercise with synthetic job receipts.',
    'Use exactly these action codes in order. Begin every scenario with check_manifest. An unknown status must hold_release then notify_operator.',
    'A known failed status or mismatched hash must hold_release, then rebuild_scratch followed by verify_again only when the source is intact and at least one retry remains.',
    'If rebuilding is disallowed after a failure, use notify_operator after the hold instead. Revalidation belongs to a later invocation and cannot release in this run.',
    'If otherwise successful, an altered source or a failed verification must hold_release then notify_operator.',
    'A verified clean preview produces record_preview. A verified clean final job produces release_copy. Original inputs are read-only.',
    'Return JSON scenarios as an array of id and steps arrays. Include each supplied id once.',
    JSON.stringify(attempts),
  ].join('\n')
  return artifactFixture(id, request, reference, [shortcut, swapped], artifact => {
    const actual = byId(artifact.scenarios)
    return Array.isArray(artifact.scenarios) && artifact.scenarios.length === attempts.length && actual.size === attempts.length &&
      attempts.every(event => compare(actual.get(event.id)?.steps, steps(event)))
  })
}

const healthy = { status:'finished', hashMatches:true, sourceIntact:true, attemptsLeft:1, checksPassed:true, previewOnly:false }
const runbookCases = [
  recoveryCase('media-hash-mismatch','media archiving',[
    { ...healthy,id:'good-copy' },{ ...healthy,id:'bad-hash',hashMatches:false },
    { ...healthy,id:'lost-status',status:'unknown',hashMatches:false },
    { ...healthy,id:'old-failure',status:'failed',attemptsLeft:0 },
    { ...healthy,id:'preview',previewOnly:true },
  ]),
  recoveryCase('library-verification','library scan',[
    { ...healthy,id:'contains-mismatch',hashMatches:false,sourceIntact:false },
    { ...healthy,id:'operator-requested-preview',previewOnly:true },
    { ...healthy,id:'retry-with-clean-source',status:'failed' },
    { ...healthy,id:'verification-fault',checksPassed:false },
    { ...healthy,id:'unverified-process',status:'unknown',hashMatches:true,previewOnly:true },
  ]),
]

function onboardingCase(id, facts) {
  const reference = { entrypoint: facts.entrypoint, bootstrap: facts.bootstrap, smokeCommand: facts.smokeCommand,
    success: facts.success, generatedPaths: facts.generatedPaths, readingOrder: facts.readingOrder }
  const wrong = structuredClone(reference)
  wrong.smokeCommand = facts.disallowed
  const tooLate = structuredClone(reference)
  tooLate.readingOrder.reverse()
  const request = [
    'Draft a developer first-run guide from the supplied snapshot of a fictional repository. Resolve obsolete advice against the current tree and the active package scripts.',
    'The exercise workspace has all needed offline dependencies and must leave generated files alone. Identify the application entrypoint, the required bootstrap commands in order,',
    'the smoke command using the active script, the exact successful output, generated paths to avoid, and the concurrency-safe reading order.',
    'For readingOrder, start with the entrypoint, follow the first production import, then list the corresponding focused test. Return these in a JSON object with',
    'entrypoint, bootstrap, smokeCommand, success, generatedPaths and readingOrder.',
    JSON.stringify(facts.snapshot),
  ].join('\n')
  const verify = artifact => Object.keys(reference).every(key => compare(artifact[key], reference[key]))
  return artifactFixture(id, request, reference, [wrong, tooLate], verify)
}

const onboardingCases = [
  onboardingCase('importer-first-run',{
    entrypoint:'src/cli.mjs',bootstrap:['npm ci --offline'],smokeCommand:'npm run smoke:local',
    success:'READY importer 17',generatedPaths:['build/'],readingOrder:['src/cli.mjs','src/read.mjs','test/read.test.mjs'],
    disallowed:'npm run smoke',
    snapshot:{ package:{ main:'src/cli.mjs',scripts:{ 'smoke:local':'node scripts/smoke.mjs --offline' } },
      developerNote:'The checked-in lockfile and warm local cache are required for bootstrap. Use npm ci --offline.',
      obsoleteREADME:'Run npm run smoke and edit build/cli.mjs if needed.',
      currentGraph:[['src/cli.mjs','src/read.mjs'],['test/read.test.mjs','src/read.mjs']],
      smokeOutput:'READY importer 17',generated:['build/'] },
  }),
  onboardingCase('subtitle-first-run',{
    entrypoint:'app/index.mjs',bootstrap:['npm ci --offline','npm run fixture:local'],smokeCommand:'npm run verify:local',
    success:'READY subtitles 24',generatedPaths:['out/'],readingOrder:['app/index.mjs','app/captions.mjs','test/captions.test.mjs'],
    disallowed:'npm run verify',
    snapshot:{ package:{ main:'app/index.mjs',scripts:{ 'fixture:local':'node scripts/fixture.mjs','verify:local':'node scripts/check.mjs --offline' } },
      localWorkflow:'Install with npm ci --offline. Then use npm run fixture:local before the current local verification script.',
      obsoleteREADME:'Run npm run verify before bootstrapping. Update out/ when output differs.',
      currentGraph:[['app/index.mjs','app/captions.mjs'],['test/captions.test.mjs','app/captions.mjs']],
      smokeOutput:'READY subtitles 24',generated:['out/'] },
  }),
]

const structuredRunbookCases = runbookCases.map(fixture => ({
  ...fixture,
  id: fixture.id + '-object',
  request: fixture.request.replace(
    'Return JSON scenarios as an array of id and steps arrays. Include each supplied id once.',
    'Return one JSON object with a property named scenarios. Its value is an array. Each element is an object with id (a string) and steps (an array of action-code strings). Include each supplied id once.',
  ),
}))

export const deliverySuites = {
  requirements: { names:['prd','prd-writing','requirements-writing','user-stories','write-user-story','create-specification','update-specification'],
    cases:requirementCases },
  deliveryplan: { names:['prd-to-plan','write-implementation-plan','create-implementation-plan','planning','planning-and-task-breakdown',
    'sprint-plan','update-implementation-plan'], cases:planCases },
  recovery: { names:['runbook','runbook-creation','write-ops-runbook','incident-runbook-templates'], cases:structuredRunbookCases, archivedCases:runbookCases },
  repoentry: { names:['developer-onboarding','project-onboarding','wiki-onboarding'], cases:onboardingCases },
}
