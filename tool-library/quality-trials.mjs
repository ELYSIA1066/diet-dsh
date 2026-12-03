/** Run reproducible local fixtures and budgeted, isolated Luna tool comparisons. */
import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { EmbeddedHubEngine } from '../custom/embedded-hub-engine.mjs'
import { isolatedEnvironment, repository } from '../custom/desktop-automation.mjs'
import { hash, listenSampler, makeTrialBudget, MODEL } from '../custom/long-desktop-sampler.mjs'
import { mockProvider } from '../custom/long-desktop-mock.mjs'
import { buildWindow, formatReadOutput, READ_MAX_BYTES, READ_MAX_LINE_LENGTH } from '../packages/fs/tool-fs/src/read-render.ts'
import { parseReadArgs, READ_LIMIT } from '../packages/fs/tool-fs/src/read.ts'
import { buildGrepCommand, formatGrepOutput, GREP_MAX_LINE_BYTES, GREP_MAX_MATCHES,
  parseGrepArgs, parseGrepMatches } from '../packages/fs/tool-fs-search/src/grep.ts'
import { retainGrepMatches } from '../packages/fs/tool-fs-search/src/search-core.ts'
import { acceptCase, cases, mediaProcess, renderMedia, reviewedSkills, seedCase } from './quality-tasks.mjs'

const maxRequests = 450
const maxPerArm = 6
const outputLimit = 4096
const capUSD = 20
const trialMs = 5 * 60_000
const system = 'Complete the synthetic local work sample using only the tools supplied. If target_tool is available, ' +
  'use it for this task before delivering. If it returns guidance with nextOffset, read the remaining pages. ' +
  'The answer is the artifact on disk. In the final reply identify its filename. Do not claim an artifact exists unless it was written.'
const permittedServers = new Set(['hub_data', 'hub_file', 'hub_video'])
const kb = value => Buffer.byteLength(value, 'utf8') / 1000
const addLine = (file, value) => appendFileSync(file, JSON.stringify(value) + '\n')
const schema = (properties, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false })
const str = { type: 'string' }
const num = { type: 'number' }
const target = 'target_tool'
const within = (root, file) => {
  const path = relative(root, file)
  return path !== '' && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)
}

export class TrialHub extends EmbeddedHubEngine {
  serverLaunch(spec, scope, workspace) {
    assert.ok(permittedServers.has(spec.name), 'Server is outside the fixture allowlist')
    const launch = super.serverLaunch(spec, scope, workspace)
    return { ...launch, env: isolatedEnvironment() }
  }
}

export async function providerKey() {
  const require = createRequire(join(repository, 'apps/desktop/package.json'))
  const yaml = require('js-yaml')
  const home = join(repository, '.cache/lean-home')
  const profile = yaml.load(await readFile(join(home, 'profiles/desktop/cordis.patch.yml'), 'utf8'))
  const provider = profile.find(item => item.id === 'llm-pi-ai')?.config?.providers?.openai
  assert.ok(!provider?.baseURL || new URL(provider.baseURL).origin === 'https://api.openai.com')
  const key = process.env.OPENAI_API_KEY || yaml.load(await readFile(join(home, '.credentials.yaml'), 'utf8'))?.refs?.OPENAI_API_KEY
  assert.ok(typeof key === 'string' && /^[\x21-\x7e]+$/.test(key), 'No configured OpenAI credential')
  const response = await fetch('https://api.openai.com/v1/models/' + MODEL, {
    headers: { authorization: 'Bearer ' + key }, redirect: 'error', signal: AbortSignal.timeout(15_000),
  })
  assert.ok(response.ok && (await response.json()).id === MODEL, 'Unable to verify the configured model')
  return key
}

/** Read approved Skill guides and optional line ranges from their pinned Markdown attachments. */
export async function approvedDocuments(engine, reviewed = reviewedSkills, references = {}) {
  const root = await realpath(resolve(repository, '../LocalMcpHub/external-skills'))
  const documents = new Map()
  for (const [name, expectedHash] of reviewed) {
    const item = engine.itemByKey.get('skills:' + name)
    assert.ok(item?.file, 'No active callable Skill: ' + name)
    const file = await realpath(item.file)
    assert.ok(within(root, file), 'Skill source is outside the reviewed public-source directory')
    const raw = await readFile(file)
    assert.equal(hash(raw), expectedHash, 'Reviewed Skill digest changed for ' + name)
    const parts = [raw.toString('utf8').replace(/^\uFEFF/, '')]
    for (const entry of Object.hasOwn(references, name) ? references[name] : []) {
      assert.match(entry.file, /^references\/[a-z0-9_-]+\.md$/u)
      const directory = await realpath(item.sourceRoot)
      const reference = await realpath(resolve(directory, entry.file))
      assert.ok(within(root, reference) && within(directory, reference), 'Attachment is outside the reviewed Skill')
      const source = await readFile(reference)
      assert.equal(hash(source), entry.sha256, 'Reviewed attachment digest changed for ' + entry.file)
      const lines = source.toString('utf8').split(/\r?\n/u)
      const excerpts = entry.ranges.map(([first, last]) => {
        assert.ok(Number.isSafeInteger(first) && Number.isSafeInteger(last) && first >= 1 && first <= last && last <= lines.length)
        return lines.slice(first - 1, last).join('\n')
      })
      parts.push('Reference ' + entry.file + '\n\n' + excerpts.join('\n\n'))
    }
    documents.set(item.key, parts.join('\n\n'))
  }
  return documents
}

const nativeParameters = {
  'native:read': schema({ file_path: str, offset: num, limit: num }, ['file_path']),
  'native:grep': schema({ pattern: str, path: str }, ['pattern', 'path']),
}

function fixtureName(item, name) {
  if (!Object.hasOwn(item.files, name)) throw new Error('Path is not a synthetic input for this case')
  return name
}

async function runNative(item, args, root) {
  if (item.key === 'native:read') {
    const input = parseReadArgs(args, READ_LIMIT)
    const name = fixtureName(item, input.filePath)
    const raw = await readFile(join(root, name), 'utf8')
    const window = await buildWindow([raw], { offset: input.offset, limit: input.limit,
      maxLineLength: READ_MAX_LINE_LENGTH, maxBytes: READ_MAX_BYTES }, name)
    return formatReadOutput(name, { offset: input.offset, ...window })
  }
  const name = fixtureName(item, args.path)
  const input = parseGrepArgs({ pattern: args.pattern, path: name })
  const command = buildGrepCommand(input)
  let matches
  try {
    matches = parseGrepMatches(await mediaProcess('rg', command, root))
  } catch (error) {
    if (error.code !== 1) throw error
    matches = []
  }
  return formatGrepOutput(retainGrepMatches(matches, GREP_MAX_MATCHES, GREP_MAX_LINE_BYTES))
}

function taskTools(engine, documents, item, workspace, enabled) {
  const scope = { workspaceRoot: workspace, sessionId: item.id + '-' + enabled }
  const tools = new Map()
  const add = (name, description, parameters, run) => tools.set(name, {
    declaration: { type: 'function', name, description, parameters, strict: false },
    run, validate: engine.validator.getValidator(parameters),
  })
  add('read_fixture', 'Read a text input for the current synthetic task.', schema({ path: str }),
    async ({ path }) => readFile(join(workspace, fixtureName(item, path)), 'utf8'))
  if (!item.media) {
    add('write_artifact', 'Write ' + item.artifact + ' in the current task workspace. content is the exact UTF-8 text.',
      schema({ content: str }), async ({ content }) => {
        assert.ok(kb(content) <= 64, 'Text artifact is too large')
        await writeFile(join(workspace, item.artifact), content)
        return { path: item.artifact, sha256: hash(content) }
      })
  }
  if (item.key === 'hub_file:file.checksum_manifest') {
    add('sha256_fixture', 'Calculate the SHA-256 of one input file.', schema({ path: str }),
      async ({ path }) => ({ path, sha256: hash(await readFile(join(workspace, fixtureName(item, path)))) }))
  }
  if (item.media) {
    add('render_media', 'Render source.mp4 to delivery.mp4 as H.264 and AAC at 24 fps. Times are in seconds.',
      schema({ start: num, duration: num, width: num, height: num }), async ({ start, duration, width, height }) => {
        assert.ok(start >= 0 && duration > 0 && start + duration <= 3, 'invalid portion of fixture')
        assert.ok([width, height].every(value => Number.isInteger(value) && value >= 32 && value <= 320 && value % 2 === 0))
        await renderMedia(workspace, start, duration, [width, height])
        return { path: item.artifact }
      })
  }

  if (enabled) {
    const entry = engine.itemByKey.get(item.key)
    assert.ok(entry, 'Target is missing from the active index')
    if (entry.origin === 'skill') {
      add(target, 'Read the reviewed ' + entry.name + ' guide for this synthetic task. Use nextOffset to continue.',
        schema({ offset: { type: 'integer', minimum: 0 } }, []), async args => {
          const result = await engine.execute(item.key, args, { scope })
          const header = 'Skill ' + entry.name + '\nBase directory ' + entry.sourceRoot + '\n\n'
          const body = result.content[0].text
          const content = body.slice(header.length)
          const source = documents.get(item.key)
          const start = Math.min(args.offset ?? 0, source.length)
          assert.ok(body.startsWith(header) && source.slice(start, start + content.length) === content,
            'The reviewed document changed while being read')
          const { truncated, nextOffset } = result.structuredContent
          return { content, truncated, nextOffset }
        })
    } else if (entry.origin === 'native_loaded') {
      add(target, item.key === 'native:read' ? 'Read a line-numbered UTF-8 file window.' : 'Search for a pattern in a synthetic file with ripgrep.',
        nativeParameters[item.key], args => runNative(item, args, workspace))
    } else {
      add(target, entry.description, entry.inputSchema, async args => {
        const reply = await engine.execute(item.key, args, { scope, signal: AbortSignal.timeout(25_000) })
        const body = reply.content.map(part => part.text).join('')
        if (reply.isError) throw new Error(body.slice(0, 200))
        return JSON.parse(body)
      })
    }
  }
  return {
    declarations: [...tools.values()].map(tool => tool.declaration),
    close() { engine.closeSession(scope) },
    async call(name, args) {
      const tool = tools.get(name)
      const checked = tool?.validate(args)
      if (!checked?.valid) throw new Error('Arguments do not match the available function')
      return tool.run(args)
    },
  }
}

async function writeReference(item, workspace) {
  if (item.reference) await item.reference(workspace)
  else await writeFile(join(workspace, item.artifact), item.sample)
}

async function localChecks(root, engine, documents) {
  const journal = join(root, 'local-cases.ndjson')
  for (const item of cases) {
    const workspace = join(root, item.id)
    await seedCase(item, workspace)
    await writeReference(item, workspace)
    assert.ok((await acceptCase(item, workspace, item.artifact)).correct, 'Positive artifact control failed for ' + item.id)
    if (item.wrongReference) await item.wrongReference(workspace)
    else await writeFile(join(workspace, item.artifact), 'known wrong result\n')
    assert.equal((await acceptCase(item, workspace, item.artifact)).correct, false, 'Negative artifact control passed for ' + item.id)
    // Preserve rejected controls without letting them satisfy the real execution check.
    await mkdir(join(workspace, 'execution'))
    const execution = join(workspace, 'execution')
    await seedCase(item, execution)
    const tools = taskTools(engine, documents, item, execution, true)
    const before = await readdir(execution)
    let rejected = false
    try {
      if (item.key.startsWith('native:')) await tools.call(target, { inspectionInvalidField: true })
      else await engine.execute(item.key, { inspectionInvalidField: true })
    } catch (error) {
      rejected = error.message === 'Arguments do not match the available function' ||
        error.message.startsWith('Invalid arguments for ' + item.key + ':')
    }
    assert.ok(rejected && JSON.stringify(before) === JSON.stringify(await readdir(execution)), 'Invalid input altered fixture')
    const begin = performance.now()
    let outcome
    try {
      if (!item.key.startsWith('skills:')) {
        const returned = await tools.call(target, item.args)
        const replyKB = kb(JSON.stringify(returned))
        if (item.checkTarget) {
          try {
            await item.checkTarget(returned)
            outcome = { correct: true, readback: true, locator: true }
          } catch {
            outcome = { correct: false, readback: true, locator: true, attributedFailure: true }
          }
        } else {
          outcome = await acceptCase(item, execution, String(returned?.path ?? ''))
          outcome.attributedFailure = !outcome.correct
        }
        Object.assign(outcome, { calls: 1, replyKB, elapsedMs: Math.round(performance.now() - begin) })
      }
      addLine(journal, { tool: item.key, case: item.id, arm: 'local', independent: item.id + '/execution',
        boundary: true, operated: outcome !== undefined, budget: item.budget, ...outcome })
    } finally { tools.close() }
  }
  console.log('Verified ' + cases.length + ' positive and negative artifact controls and local argument cases.')
}

async function waitForSettlement(row) {
  const end = Date.now() + 20_000
  while (row && !row.finished && Date.now() < end) await delay(25)
  return row?.finished === true
}

export async function responseFrom(sampler, body) {
  const response = await fetch(sampler.baseURL + '/responses', {
    method: 'POST', headers: {
      authorization: 'Bearer ' + sampler.bearer, 'content-type': 'application/json', connection: 'close',
    },
    body: JSON.stringify(body), signal: AbortSignal.timeout(115_000),
  })
  const wire = await response.text()
  const row = sampler.rows.at(-1)
  if (!response.ok || !await waitForSettlement(row)) return undefined
  for (const line of wire.split(/\r?\n/).reverse()) {
    if (!line.startsWith('data: ') || line === 'data: [DONE]') continue
    const event = JSON.parse(line.slice(6))
    if (event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') {
      return event.response
    }
  }
}

function mockCalls(item, enabled) {
  const mediaWrittenByTarget = enabled && ['hub_video:video.trim_clip', 'hub_video:video.batch'].includes(item.key)
  return [
    ...(enabled ? [[target, item.key.startsWith('skills:') ? {} : item.args]] : []),
    ...(item.media ? mediaWrittenByTarget ? [] : [['render_media', item.mediaArgs]] : [['write_artifact', { content: item.sample }]]),
  ]
}

export async function runArm(root, item, arm, engine, documents, trial) {
  const enabled = arm === 'enabled'
  const id = item.id + '-' + arm
  const workspace = join(root, id)
  await seedCase(item, workspace)
  const tools = taskTools(engine, documents, item, workspace, enabled)
  const state = { id, group: arm, seed: item.id, phase: 'quality', turn: id, answers: new Map(), hubOptimization: true }
  const draft = trial.mock ? mockCalls(item, enabled) : []
  const began = performance.now()
  const trace = []
  let finalText = ''
  let issue
  let expected
  let previous
  let input = [{ role: 'user', content: item.prompt }]
  let sampler
  try {
    sampler = await listenSampler(state, {
      key: trial.key, budget: trial.budget, global: trial.global, maxRequests: maxPerArm,
      outputLimit, trialDeadline: Date.now() + trialMs, reasoningEffort: 'medium',
      journal: join(workspace, 'wire.ndjson'), recoveryJournal: join(workspace, 'unsettled.ndjson'),
      admit(body) { return hash(JSON.stringify(body)) === expected },
      ...(trial.mock ? { mock: (body, row) => mockProvider(body, row, draft.shift() ?? null, item.artifact) } : {}),
    })
    let closed = false
    for (let n = 0; n < maxPerArm && !trial.global.uncertain; n++) {
      const body = { model: MODEL, input, instructions: system, tools: tools.declarations,
        stream: true, store: true, max_output_tokens: outputLimit, parallel_tool_calls: false,
        reasoning: { effort: 'medium' }, ...(previous ? { previous_response_id: previous } : {}) }
      expected = hash(JSON.stringify(body))
      const response = await responseFrom(sampler, body)
      if (!response || response.status !== 'completed') {
        issue = state.blocked ?? state.failure ?? response?.status ?? 'response_not_verified'
        if (state.blocked === 'Request or reserved cost limit' || trial.budget?.snapshot().requests >= maxRequests) {
          trial.global.budgetHit = true
        }
        break
      }
      const calls = response.output.filter(part => part.type === 'function_call')
      if (!calls.length) {
        finalText = response.output.filter(part => part.type === 'message')
          .flatMap(part => part.content).filter(part => part.type === 'output_text').map(part => part.text).join('\n')
        closed = true
        break
      }
      previous = response.id
      input = []
      for (const call of calls) {
        let output, ok = true, args, page
        const started = performance.now()
        try {
          args = JSON.parse(call.arguments)
          const result = await tools.call(call.name, args)
          output = JSON.stringify(result)
          if (call.name === target && item.key.startsWith('skills:')) {
            page = { offset: args.offset ?? 0, truncated: result.truncated, nextOffset: result.nextOffset }
          }
        } catch (error) {
          ok = false
          // Keep the outbound recovery payload confined to synthetic inputs and relative paths.
          const simple = String(error.message).replaceAll(workspace, '.').slice(0, 200)
          output = JSON.stringify({ error: simple.replace(/(?:[A-Za-z]:[\\/]|\/Users\/|\/home\/)[^\s"]+/gu, '[local path]') })
        }
        trace.push({ name: call.name, ok, kb: kb(output), elapsedMs: Math.round(performance.now() - started), page })
        input.push({ type: 'function_call_output', call_id: call.call_id, output })
      }
    }
    if (!closed) issue ??= 'generation_or_budget_limit'
  } catch (error) {
    issue = error.name
  } finally {
    tools.close()
    await sampler?.close()
  }
  const rows = sampler?.rows ?? []
  const result = await acceptCase(item, workspace, finalText)
  const attempted = trace.some(call => call.name === target)
  const verified = !issue && rows.length > 0 && rows.every(row => row.sent && row.finished &&
    row.terminal === 'response.completed' && (trial.mock || typeof row.costUSD === 'number'))
  const row = { tool: item.key, case: item.id, arm, independent: workspace.slice(root.length + 1),
    ...result, verified, attempted, operated: trace.some(call => call.name === target && call.ok),
    attributedFailure: false, budget: item.budget, calls: trace.length, trace,
    replyKB: trace.reduce((sum, call) => sum + call.kb, 0), elapsedMs: Math.round(performance.now() - began),
    model: rows.find(wire => wire.actualModel)?.actualModel,
    requests: rows.filter(wire => wire.sent).length, issue: issue ?? result.issue,
  }
  addLine(join(root, 'pairs.ndjson'), row)
  return row
}

async function main() {
  const [mode, directory, additional] = process.argv.slice(2)
  assert.ok(directory && ['local', 'mock', 'paid', 'regrade'].includes(mode), 'Supply a mode and audit directory')
  const root = resolve(directory)
  if (mode === 'regrade') {
    const paid = await realpath(root)
    assert.ok(additional, 'Supply a new file for replayed grades')
    const original = await readFile(join(paid, 'pairs.ndjson'), 'utf8')
    const rows = original.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
    let differences = 0
    for (const row of rows) {
      const item = cases.find(value => value.id === row.case && value.key === row.tool)
      const workspace = await realpath(join(paid, row.independent))
      assert.ok(item && within(paid, workspace), 'Unknown fixture during artifact replay')
      const result = await acceptCase(item, workspace, row.locator ? item.artifact : '')
      assert.equal(result.artifactHash, row.artifactHash, 'The recorded artifact changed')
      if (result.correct !== row.correct) differences++
      const executionIssue = row.verified ? undefined : row.issue
      Object.assign(row, result, { issue: executionIssue ?? result.issue })
    }
    await writeFile(resolve(additional), rows.map(row => JSON.stringify(row)).join('\n') + '\n', { flag: 'wx' })
    console.log(JSON.stringify({ reprised: rows.length, differences }))
    return
  }
  await mkdir(root)
  const engine = new TrialHub({ stateDirectory: join(root, 'state') })
  try {
    const documents = await approvedDocuments(engine)
    if (mode === 'local') return await localChecks(root, engine, documents)
    const mock = mode === 'mock'
    const trial = { mock, global: { uncertain: false }, budget: mock ? undefined : makeTrialBudget(capUSD, maxRequests),
      key: mock ? undefined : await providerKey() }
    const selected = cases.filter(item => item.variant < 2)
    const runPair = async item => {
      const order = (item.index + item.variant) % 2 ? ['disabled', 'enabled'] : ['enabled', 'disabled']
      const pair = []
      for (const arm of order) {
        if (trial.global.uncertain || trial.global.budgetHit) break
        pair.push(await runArm(root, item, arm, engine, documents, trial))
      }
      console.log(JSON.stringify({ case: item.id, tool: item.key, arms: pair.map(({ arm, correct, verified, attempted, requests, issue }) =>
        ({ arm, correct, verified, attempted, requests, issue })), budget: trial.budget?.snapshot() }))
      return pair
    }
    try {
      const preflight = selected.find(item => item.key === 'skills:csv-parse' && item.variant === 0)
      const pilot = await runPair(preflight)
      assert.ok(pilot.length === 2 && pilot.every(row => row.verified && row.correct) &&
        pilot.find(row => row.arm === 'enabled').attempted, 'Paid generation gate: paired preflight did not pass')
      assert.ok(pilot[0].model && pilot.every(row => row.model === pilot[0].model), 'Pilot model differs between arms')
      trial.global.verifiedModel = pilot[0].model
      const rest = selected.filter(item => item !== preflight)
      let next = 0
      const workers = Array.from({ length: 4 }, async () => {
        while (next < rest.length && !trial.global.uncertain && !trial.global.budgetHit) {
          const item = rest[next++]
          await runPair(item)
        }
      })
      const results = await Promise.allSettled(workers)
      const error = results.find(result => result.status === 'rejected')
      if (error) throw error.reason
    } finally {
      await writeFile(join(root, 'summary.json'),
        JSON.stringify({ mode, uncertain: trial.global.uncertain, budgetHit: trial.global.budgetHit ?? false,
          verifiedModel: trial.global.verifiedModel, budget: trial.budget?.snapshot() }, null, 2) + '\n')
    }
  } finally { engine.closeAll() }
}

if (import.meta.main) await main()
