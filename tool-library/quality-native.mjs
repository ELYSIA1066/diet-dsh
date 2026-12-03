/** Replay native text rendering against synthetic tool quality cases. */
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { buildWindow, formatReadOutput, READ_MAX_BYTES, READ_MAX_LINE_LENGTH } from '../packages/fs/tool-fs/src/read-render.ts'
import { READ_LIMIT } from '../packages/fs/tool-fs/src/read.ts'
import { buildGrepCommand, formatGrepOutput, GREP_MAX_LINE_BYTES, GREP_MAX_MATCHES, parseGrepMatches } from '../packages/fs/tool-fs-search/src/grep.ts'
import { retainGrepMatches } from '../packages/fs/tool-fs-search/src/search-core.ts'

const run = promisify(execFile)
const root = resolve(process.argv[2])
const size = text => Buffer.byteLength(text, 'utf8') / 1000

function readWindow(text, name, offset, limit = READ_LIMIT) {
  return buildWindow([text], { offset, limit, maxLineLength: READ_MAX_LINE_LENGTH, maxBytes: READ_MAX_BYTES }, name)
}

async function replayCsv(name, caseId) {
  const started = performance.now()
  const source = await readFile(join(root, name), 'utf8')
  const lines = []
  let calls = 0
  let replyKB = 0
  for (let offset = 1; ;) {
    const window = await readWindow(source, name, offset)
    const next = (window.lines.at(-1)?.number ?? offset - 1) + 1
    if (next <= offset) throw new Error('CSV read continuation did not advance')
    lines.push(...window.lines.map(line => line.text))
    replyKB += size(formatReadOutput(name, { offset, ...window }))
    calls++
    if (next > window.totalLines) break
    offset = next
  }
  const recovered = lines.join('\n') + '\n'
  return {
    caseId, recovered, calls, replyKB, elapsedMs: performance.now() - started,
    complete: recovered === source.replaceAll('\r\n', '\n'),
  }
}

async function replayArchive() {
  const name = 'archive-evidence.jsonl'
  const needle = 'Case 10021/17'
  const expected = 'EV-A9128'
  const started = performance.now()
  const { stdout } = await run('rg', buildGrepCommand({ pattern: needle, path: name }),
    { cwd: root, windowsHide: true, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 })
  const matches = parseGrepMatches(stdout)
  const match = matches[0]
  if (matches.length !== 1 || !match.line.includes(expected)) throw new Error('Missing synthetic archive evidence')
  const grep = formatGrepOutput(retainGrepMatches(matches, GREP_MAX_MATCHES, GREP_MAX_LINE_BYTES))
  const grepElapsed = performance.now() - started
  const text = await readFile(join(root, name), 'utf8')
  const readStarted = performance.now()
  const window = await readWindow(text, name, match.lineNumber, 1)
  const read = formatReadOutput(name, { offset: match.lineNumber, ...window })
  const readElapsed = performance.now() - readStarted
  const event = JSON.parse(match.line)
  const content = event.data.content
  const snippet = content.split('\n').find(line => line.includes(needle))
  const reference = { seq: event.seq, line: match.lineNumber, fragment: snippet, complete: true }
  return {
    caseId: 'archive.line-middle', expected, matchLine: match.lineNumber,
    inputKB: size(match.line), evidenceOffsetKB: size(match.line.slice(0, match.line.indexOf(expected))),
    grep: { located: grep.includes('Line ' + match.lineNumber + ':'), evidence: grep.includes(expected),
      calls: 1, replyKB: size(grep), elapsedMs: grepElapsed },
    read: { evidence: read.includes(expected), truncated: read.includes('line truncated'),
      calls: 1, replyKB: size(read), elapsedMs: readElapsed },
    reference: { evidence: snippet.includes(expected), calls: 1,
      replyKB: size(JSON.stringify(reference)), result: reference },
  }
}

async function resumeSpill(path) {
  const target = await realpath(path)
  const workspaceRoot = await realpath(join(root, '..', 'workspaces'))
  const child = relative(workspaceRoot, target)
  if (!child || child === '..' || child.startsWith('..' + sep) || isAbsolute(child)) {
    throw new Error('Spilled result is outside the isolated workspaces')
  }
  const source = await readFile(target, 'utf8')
  const name = basename(target)
  const window = await readWindow(source, name, 1)
  const rendered = formatReadOutput(name, { offset: 1, ...window })
  return {
    complete: window.lines.map(line => line.text).join('\n') === source.replace(/\r?\n$/, ''),
    replyKB: size(rendered),
  }
}

const results = {
  csv: await Promise.all([replayCsv('tally-small.csv', 'csv.small-count'), replayCsv('tally-multiline.csv', 'csv.multiline-count')]),
  archive: await replayArchive(),
  spills: await Promise.all(JSON.parse(await readFile(join(root, 'spills.json'), 'utf8')).map(resumeSpill)),
}
await writeFile(join(root, 'native-cases.json'), JSON.stringify(results) + '\n', { flag: 'wx' })
