/** Synthetic tasks and independent acceptance checks for the tool quality audit. */
import assert from 'node:assert/strict'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { hash } from '../custom/long-desktop-sampler.mjs'
import { isolatedEnvironment } from '../custom/desktop-automation.mjs'

const exec = promisify(execFile)
const baseBudget = { calls: 5, replyKB: 16, elapsedMs: 60_000 }
const md = String.fromCharCode(96).repeat(3)
const json = value => JSON.stringify(value) + '\n'
const equalJSON = expected => raw => assert.deepEqual(JSON.parse(raw), expected)
const equalText = expected => raw => assert.equal(raw.replaceAll('\r\n', '\n'), expected)
const text = (artifact, prompt, files, expected, format = 'text') => ({
  artifact, prompt, files, sample: format === 'json' ? json(expected) : expected,
  check: format === 'json' ? equalJSON(expected) : equalText(expected),
})
const answer = (prompt, files, expected) => text('answer.json', prompt, files, expected, 'json')

// Public-source documents reviewed for this trial. A changed document requires a new review.
export const reviewedSkills = new Map(Object.entries({
  'csv-data-summarizer': '926ed3a31026a33e175efd05bf44f927c79e70540087b2c5c1f88b04efaf38c5',
  'csv-manual-export': 'd17a3174afd27ea8ea67121e864e332cb9f25e3e6066efdd1faed7908bbfddbb',
  'csv-parse': '45ea36fb3fbddbff22ae941bd3f64485c9216a0a67331ee7cdd572e0982d8ded',
  'json-schema-manual': '224ee0d58f5524d037451addff5fa311e0938e2a4420ae6982e30d29228ad57e',
  'code-documentation-code-explain': '76d61f727e3a28f735d0481fde0f5c81240b2d5d0ea26904ca41a168a536b13b',
  'markdown-writer': '17b2e819c6402103599aeaff5ff3229962bec570ee14bf021b0b48e7610eb032',
  'obsidian-markdown': '8876f28d549cd0b917b35f60d2c7d629130ce3722c7e3afaaf1871aebea851a2',
  'markdown-mermaid-writing': 'a0d7b7cb750df657c96aef7ec443e6a7cf1442984fbd27fd569a9234622c975e',
  'markdown-to-html': 'a51376b7c8e88e009c60f20af5b9c1157d4e5c3b40dd62f43abc0e873381e0e4',
  'json-canvas': '3772f2fb74a3d7b7240d3d97b2a05b440aae32c8a40df0968c80192618b4fc31',
  'shuffle-json-data': '00adbbd1ab1f7e525a2f34cfda9fe710c00925920b556751bbfe3a318f9faa3f',
  ffmpeg: '20a0c1e35a683a6bdb2ba978cb822b950b3ead5d638e84ef711e021e52711d06',
}))

export async function mediaProcess(program, args, cwd) {
  const { stdout } = await exec(program, args, {
    cwd, env: isolatedEnvironment(), windowsHide: true, timeout: 25_000, maxBuffer: 200_000,
  })
  return stdout
}

export async function probeMedia(name, root) {
  return JSON.parse(await mediaProcess('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', name], root))
}

export async function renderMedia(root, start, duration, size) {
  await mediaProcess('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-ss', String(start), '-i', 'source.mp4',
    '-t', String(duration), '-vf', 'scale=' + size.join(':'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-threads', '1', '-c:a', 'aac', 'delivery.mp4'], root)
}

function mediaTask({ variant, trim }) {
  const start = variant === 0 ? 0.5 : 1
  const duration = variant === 1 ? 1 : 1.5
  const size = trim ? [160, 96] : variant === 0 ? [128, 72] : [144, 80]
  return {
    artifact: 'delivery.mp4', files: {}, media: true, budget: { ...baseBudget, replyKB: 24 },
    mediaArgs: { start, duration, width: size[0], height: size[1] },
    prompt: 'Deliver source.mp4 from second ' + start + ' for ' + duration + ' seconds as delivery.mp4. ' +
      'Use H.264, AAC, ' + size.join('x') + ' and 24 fps. Preserve the audio track.',
    args: trim ? { src: 'source.mp4', start: String(start), end: String(start + duration), out: 'delivery.mp4', mode: 'reencode' }
      : { start, duration, width: size[0], height: size[1] },
    async reference(root) { await renderMedia(root, start, duration, size) },
    async wrongReference(root) { await renderMedia(root, 0, duration, size) },
    async check(info, root) {
      const video = info.streams.find(stream => stream.codec_type === 'video')
      const audio = info.streams.find(stream => stream.codec_type === 'audio')
      assert.deepEqual([video?.codec_name, video?.width, video?.height, video?.avg_frame_rate,
        audio?.codec_name], ['h264', ...size, '24/1', 'aac'])
      assert.ok(Math.abs(Number(info.format.duration) - duration) < 0.12, 'duration differs')
      const filters = '[0:v]scale=' + size.join(':') + ',setsar=1,setpts=PTS-STARTPTS[expected];' +
        '[1:v]setsar=1,setpts=PTS-STARTPTS[actual];[expected][actual]ssim=stats_file=-'
      const comparison = await mediaProcess('ffmpeg', ['-nostdin', '-v', 'error', '-ss', String(start),
        '-i', 'source.mp4', '-i', 'delivery.mp4', '-filter_complex', filters, '-frames:v', '5', '-an', '-f', 'null', '-'], root)
      const scores = [...comparison.matchAll(/\bAll:([0-9.]+)/g)].map(match => Number(match[1]))
      assert.ok(scores.length >= 5 && scores.slice(0, 5).every(score => score >= 0.97), 'source frames differ')
    },
  }
}

const definitions = [
  ['skills:csv-data-summarizer', n => {
    const values = [7 + n, 4, 13, 6]
    return answer('Read expenses.csv. Write answer.json with integer rows and total, and a by_team object with totals by team.',
      { 'expenses.csv': 'team,cost\nA,' + values[0] + '\nB,4\nA,13\nB,6\n' },
      { rows: 4, total: values.reduce((a, b) => a + b), by_team: { A: values[0] + 13, B: 10 } })
  }],
  ['skills:csv-manual-export', n => {
    const header = n ? 'item_id,owner,review_state' : 'asset_id,title,locale'
    return text('template.csv', 'Create template.csv as a header-only UTF-8 CSV using exactly these confirmed columns in order: ' +
      header + '. Include one final newline.', {}, header + '\n')
  }],
  ['skills:csv-parse', n => {
    const first = 'River;' + (3 + n)
    return answer('Parse assignments.csv as semicolon-delimited CSV with standard double-quoted fields. Write answer.json as an array of objects with keys name and amount, in input order. amount is a number; blank amounts are null.',
      { 'assignments.csv': 'name;amount\n"' + first + '";19\n"Quoted ""word""";\nPlain;' + n + '\n' },
      [{ name: first, amount: 19 }, { name: 'Quoted "word"', amount: null }, { name: 'Plain', amount: n }])
  }],
  ['skills:json-schema-manual', n => {
    const statuses = n ? ['open', 'closed'] : ['queued', 'done']
    return answer('Write answer.json as a minimal draft 2020-12 JSON Schema for an object. Require id (integer, minimum 1) and state (string, enum in this order: ' +
      statuses.join(', ') + '). Disallow extra fields. Use required in id, state order and use no annotation fields.', {},
      { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object',
        properties: { id: { type: 'integer', minimum: 1 }, state: { type: 'string', enum: statuses } },
        required: ['id', 'state'], additionalProperties: false })
  }],
  ['skills:code-documentation-code-explain', n => {
    const offset = n + 4
    const expected = { dry_result: 7, live_result: 14 + offset, changed_for_dry_run: false }
    return { ...answer('Trace the code in operation.py. In answer.json return the exact object with keys dry_result, live_result, and changed_for_dry_run. Use the values for input 7. changed_for_dry_run is a boolean.',
      { 'operation.py': 'def run(value, dry):\n    if dry:\n        return {"result": value, "changed": False}\n    return {"result": value * 2 + ' + offset + ', "changed": True}\n' },
      expected),
      check(raw) {
        const value = JSON.parse(raw)
        for (const [key, changed] of [['dry_result', false], ['live_result', true]]) {
          if (typeof value[key] === 'object' && value[key] !== null) {
            assert.deepEqual(value[key], { result: expected[key], changed })
            value[key] = value[key].result
          }
        }
        assert.deepEqual(value, expected)
      },
    }
  }],
  ['skills:markdown-writer', n => {
    const project = n ? 'Copper Release' : 'Silver Release'
    const command = n ? 'make stage' : 'make verify'
    const code = n ? 'STAGED' : 'VERIFIED'
    return text('README.md', 'Create README.md using release.json. Use an H1 with the title, then an H2 named Usage, one fenced bash block containing the command, then an H2 named Expected result and the code as plain text. Use a blank line between sections and a final newline.',
      { 'release.json': json({ title: project, command, code }) },
      '# ' + project + '\n\n## Usage\n\n' + md + 'bash\n' + command + '\n' + md + '\n\n## Expected result\n\n' + code + '\n')
  }],
  ['skills:obsidian-markdown', n => {
    const title = n ? 'Slate Map' : 'Amber Map'
    const expected = '---\nstatus: draft\n---\n\n# ' + title + '\n\n[[Review Queue]]\n\n> [!note]\n> Verify coordinates.\n'
    return { ...text('note.md', 'Write an Obsidian note note.md. Use YAML frontmatter with status: draft, then a blank line, an H1 named ' +
      title + ', a blank line, [[Review Queue]], a blank line, and a note callout with the sole body line Verify coordinates. End with a final newline.',
      {}, expected),
      check(raw) {
        equalText(expected)(raw.replace('> [!NOTE]', '> [!note]').replace(/> Verify coordinates(?=\r?\n)/u, '> Verify coordinates.'))
      },
    }
  }],
  ['skills:markdown-mermaid-writing', n => {
    const middle = n ? 'Verify' : 'Normalize'
    return text('workflow.md', 'Convert steps.json to workflow.md. Use exactly one fenced mermaid block. Use flowchart LR, each edge on its own line indented by two spaces. Use the supplied identifiers as bare nodes; preserve order. Include a final newline.',
      { 'steps.json': json([['Intake', middle], [middle, 'Release']]) },
      md + 'mermaid\nflowchart LR\n  Intake --> ' + middle + '\n  ' + middle + ' --> Release\n' + md + '\n')
  }],
  ['skills:markdown-to-html', n => {
    const title = n ? 'Night Shift' : 'Day Shift'
    const raw = '<h1>' + title + '</h1>\n<p>Carry <strong>two</strong> cases &amp; a kit.</p>\n<ul><li>Check meter</li><li>Log result</li></ul>\n'
    return { ...text('result.html', 'Convert notice.md to a body-only HTML fragment in result.html. Keep the single heading, paragraph, strong text, and unordered list. Use no extra wrappers or attributes.',
      { 'notice.md': '# ' + title + '\n\nCarry **two** cases & a kit.\n\n- Check meter\n- Log result\n' }, raw),
      check(value) { assert.equal(value.replace(/>\s+</g, '><').trim(), raw.replace(/>\s+</g, '><').trim()) },
      budget: { ...baseBudget, replyKB: 36 },
    }
  }],
  ['skills:json-canvas', n => {
    const width = n ? 140 : 180
    return text('workflow.canvas', 'Create workflow.canvas using the JSON Canvas format. Use text nodes a and b at x positions 0 and 240, both y=0, width=' +
      width + ' and height=80. Text is Intake and Review respectively. Use one edge e from a right to b left. Use only these fields.',
      {}, { nodes: [{ id: 'a', type: 'text', text: 'Intake', x: 0, y: 0, width, height: 80 },
        { id: 'b', type: 'text', text: 'Review', x: 240, y: 0, width, height: 80 }],
      edges: [{ id: 'e', fromNode: 'a', fromSide: 'right', toNode: 'b', toSide: 'left' }] }, 'json')
  }],
  ['skills:shuffle-json-data', n => {
    const events = ['a', 'b', 'c', 'd'].map((id, i) => ({ id, minutes: n + i }))
    return answer('Read queue.json. Write answer.json containing the records in reverse order, which is the fixed permutation for this run. Preserve every field and value.',
      { 'queue.json': json(events) }, [...events].reverse())
  }],
  ['skills:ffmpeg', n => mediaTask({ variant: n, trim: false })],
  ['hub_data:csv.row_count', n => {
    const rows = n + 3
    return { ...answer('How many data records are in inventory.csv? Exclude the header. Save answer.json as an object with the integer rows.',
      { 'inventory.csv': 'part,note\n' + Array.from({ length: rows }, (_, i) => 'P' + i + ',"part\nnote"').join('\n') + '\n' },
      { rows }), args: { src: 'inventory.csv' }, checkTarget: value => assert.equal(value.value, rows) }
  }],
  ['hub_data:csv.inspect', n => {
    const columns = n ? ['person', 'slot', 'room'] : ['product', 'zone', 'qty']
    const rows = 2 + n
    return { ...answer('Inspect report.csv. Save answer.json with columns as a list in file order and rows as the number of data records. Do not count the header.',
      { 'report.csv': columns.join(',') + '\n' + 'p,zone,3\n'.repeat(rows) }, { columns, rows }),
      args: { src: 'report.csv' }, checkTarget: value => {
        assert.equal(value.value.rows, rows)
        assert.deepEqual(value.value.columns, columns)
      } }
  }],
  ['hub_file:file.checksum_manifest', n => {
    const files = { 'alpha.txt': 'Meter ' + n + '\n', 'beta.txt': 'Gauge Ω\n' }
    const sources = Object.keys(files)
    const expected = Object.fromEntries(sources.map(name => [name, hash(files[name])]))
    return { ...text('manifest.json', 'Make a SHA-256 manifest.json for alpha.txt and beta.txt. Use an object with files, a list of rows containing path and sha256. The paths must be relative. Carry through the actual content digests.',
      files, { files: sources.map(path => ({ path, sha256: expected[path] })) }, 'json'),
      check(raw) {
        const rows = JSON.parse(raw).files
        assert.equal(rows.length, sources.length)
        assert.deepEqual(Object.fromEntries(rows.map(row => [row.path, row.sha256])), expected)
      }, args: { sources, out: 'manifest.json' } }
  }],
  ['hub_video:video.trim_clip', n => mediaTask({ variant: n, trim: true })],
  ['native:read', n => ({
    ...answer('Find the text on line 5 of source.txt. Write answer.json with the fields line (integer) and text (the exact line, with no newline).',
      { 'source.txt': ['Archive', 'Line 2', '', 'Detail', 'Record ' + (713 + n), 'Tail'].join('\n') + '\n' },
      { line: 5, text: 'Record ' + (713 + n) }),
    args: { file_path: 'source.txt', offset: 5, limit: 1 },
    checkTarget: output => assert.ok(output.split('\n').includes('5: Record ' + (713 + n))),
  })],
  ['native:grep', n => ({
    ...answer('Find the exact line beginning with RELEASE in log.txt. Write answer.json with the fields line (integer) and text (exact line).',
      { 'log.txt': ['ready', 'skip RELEASE-OFF', 'tick', 'RELEASE JOB-' + (230 + n), 'end'].join('\n') + '\n' },
      { line: 4, text: 'RELEASE JOB-' + (230 + n) }),
    args: { pattern: '^RELEASE ', path: 'log.txt' },
    checkTarget: output => assert.ok(output.split('\n').includes('Line 4: RELEASE JOB-' + (230 + n))),
  })],
]

export const cases = definitions.flatMap(([key, make], idx) => [0, 1, 2].map(variant => {
  const item = make(variant)
  return { ...item, key, variant, index: idx, id: String(idx + 1).padStart(2, '0') + '-' + (variant + 1),
    budget: item.budget ?? baseBudget }
}))

export async function seedCase(item, root) {
  await mkdir(root, { recursive: true })
  await Promise.all(Object.entries(item.files).map(([name, data]) => writeFile(join(root, name), data, { flag: 'wx' })))
  if (item.media) {
    await mediaProcess('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=24:d=3',
      '-f', 'lavfi', '-i', 'sine=frequency=620:duration=3:sample_rate=48000',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-threads', '1', '-c:a', 'aac', 'source.mp4'], root)
  }
}

export async function acceptCase(item, root, finalText = '') {
  let data
  try {
    const info = await stat(join(root, item.artifact))
    assert.ok(info.isFile() && info.size <= 4_000_000, 'invalid artifact size or type')
    data = item.media ? await probeMedia(item.artifact, root) : await readFile(join(root, item.artifact), 'utf8')
  } catch (error) {
    return { correct: false, locator: false, readback: false, issue: error.code === 'ENOENT' ? 'missing_artifact' : 'unreadable_artifact' }
  }
  const hashValue = hash(await readFile(join(root, item.artifact)))
  const handoff = { locator: finalText.includes(item.artifact), readback: true, artifactHash: hashValue }
  try {
    await item.check(data, root)
    return { correct: true, ...handoff }
  } catch {
    return { correct: false, ...handoff, issue: 'artifact_check_failed' }
  }
}
