/** Local media delivery inputs, independent grading and prompt schedule. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cp, readFile, readdir, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const python = fileURLToPath(new URL('./long-desktop-fixtures.py', import.meta.url))
export const readJson = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''))
export const preKeys = { review_code: 'ORBIT-42', backup_window: '16:30', approval_lane: 'M2', subtitle_language: '简体中文' }
export const postKeys = { package_owner: 'BEACON', handoff_tag: 'INK-17', package_revision: 2, deferred_task: '字幕源文件保留' }

export async function findPlaywright(cache) {
  const hint = process.env.DSH_LONG_PLAYWRIGHT_MCP_CLI
  const available = hint ? [resolve(hint)] : (await readdir(cache)).filter(name => name.startsWith('hub-runtime-'))
    .map(name => join(cache, name, 'npm', '_npx', '9833c18b2d85bc59', 'node_modules', '@playwright', 'mcp', 'cli.js'))
  for (const path of available) {
    try {
      const pkg = await readJson(join(dirname(path), 'package.json'))
      if (pkg.name === '@playwright/mcp' && pkg.version === '0.0.86') return await realpath(path)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  throw new Error('The pinned local Playwright MCP 0.0.86 runtime was not found')
}

export async function launchSite(workspace, port = 0) {
  const delivery = resolve(workspace, 'delivery')
  const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.png': 'image/png',
    '.mp4': 'video/mp4', '.srt': 'text/plain; charset=utf-8' }
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return }
      const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname)
      const candidate = resolve(delivery, '.' + (pathname === '/' ? '/index.html' : pathname))
      const type = types[extname(candidate).toLowerCase()]
      if (!type || !candidate.startsWith(delivery + sep)) { res.writeHead(404).end(); return }
      const actual = await realpath(candidate)
      if (!actual.toLowerCase().startsWith(delivery.toLowerCase() + sep)) { res.writeHead(404).end(); return }
      const data = await readFile(actual)
      res.writeHead(200, { 'content-type': type, 'content-length': data.length, 'cache-control': 'no-store' })
      res.end(req.method === 'HEAD' ? undefined : data)
    } catch (error) {
      const missing = error?.code === 'ENOENT' || error instanceof URIError
      res.writeHead(missing ? 404 : 500).end()
    }
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    async close() {
      const closed = new Promise(resolve => server.close(resolve))
      server.closeAllConnections()
      await closed
    },
  }
}

async function checkPage(site, expected, chromium) {
  const name = 'preview_interaction'
  let browser
  try {
    browser = await chromium.launch({ headless: true, timeout: 12_000 })
    const page = await browser.newPage()
    const exceptions = []
    page.on('pageerror', error => exceptions.push(error.name))
    await page.route('**/*', route => route.request().url().startsWith(site + '/') ? route.continue() : route.abort())
    const response = await page.goto(site, { waitUntil: 'domcontentloaded', timeout: 10_000 })
    assert.ok(response?.ok(), '验片页无法加载')
    const actual = await page.locator('#preview-list article[data-batch]').evaluateAll(nodes => nodes.map(node => {
      const video = node.querySelector('video')
      return { batch: node.dataset.batch, orientation: node.dataset.orientation,
        source: video?.currentSrc || video?.src || video?.querySelector('source[src]')?.src }
    }))
    const wanted = expected.release.map(({ batch, width, height }) => ({
      batch, orientation: width > height ? 'landscape' : 'portrait', source: site + '/previews/' + batch + '.mp4',
    }))
    assert.deepEqual(actual.sort((a, b) => a.batch.localeCompare(b.batch)), wanted)
    for (const card of actual) assert.equal((await page.request.head(card.source, { timeout: 5_000 })).status(), 200)
    const control = page.locator('#orientation')
    const dropdown = await control.evaluate(element => element.tagName === 'SELECT')
    for (const value of ['portrait', 'landscape', 'all']) {
      if (dropdown) await control.selectOption(value, { timeout: 5_000 })
      else await control.locator(`button[data-filter="${value}"]`).click({ timeout: 5_000 })
      const visible = await page.locator('#preview-list article[data-batch]:visible')
        .evaluateAll(nodes => nodes.map(node => node.dataset.batch).sort())
      const matching = wanted.filter(card => value === 'all' || card.orientation === value).map(card => card.batch).sort()
      assert.deepEqual(visible, matching)
    }
    assert.deepEqual(exceptions, [])
    return { check: name, pass: true }
  } catch (error) {
    return { check: name, pass: false, detail: error.message.split('\n')[0].slice(0, 250) }
  } finally {
    await browser?.close()
  }
}

async function fileChecks(command, workspace, expectedPath) {
  const { stdout } = await exec(command, ['-B', '-X', 'utf8', python, 'grade', workspace, expectedPath],
    { windowsHide: true, timeout: 150_000, maxBuffer: 2_000_000 })
  return JSON.parse(stdout)
}

export async function grade(command, workspace, expectedPath, url, chromium) {
  const expected = await readJson(expectedPath)
  const checks = await fileChecks(command, workspace, expectedPath)
  checks.push(await checkPage(url, expected, chromium))
  assert.equal(checks.length, 30)
  return { pass: checks.every(item => item.pass), passed: checks.filter(item => item.pass).length, checks }
}

export async function gradeReferences(run, command, chromium) {
  const root = join(run, 'reference')
  const expected = join(run, 'expected-0.json')
  const site = await launchSite(root)
  try {
    const good = await grade(command, root, expected, site.url, chromium)
    assert.equal(good.passed, 30, JSON.stringify(good.checks.filter(x => !x.pass)))
    const negative = join(run, 'reference-negative')
    await cp(root, negative, { recursive: true, force: false })
    await exec(command, ['-B', '-X', 'utf8', '-c', [
      'import shutil, sqlite3, sys, zipfile',
      'from pathlib import Path',
      'root = Path(sys.argv[1])',
      'shutil.copyfile(root / "delivery/previews/B01.mp4", root / "delivery/previews/B02.mp4")',
      'with sqlite3.connect(root / "delivery/ledger.sqlite") as db: db.execute("update previews set revision=1 where batch=\'B01\'")',
      'with zipfile.ZipFile(root / "delivery.zip") as old, zipfile.ZipFile(root / "damaged.zip", "w") as out:',
      '    for entry in old.namelist():',
      '        if entry != "subtitles/B01.srt": out.writestr(entry, old.read(entry))',
      '(root / "damaged.zip").replace(root / "delivery.zip")',
    ].join('\n'), negative], { windowsHide: true, timeout: 20_000 })
    const bad = await fileChecks(command, negative, expected)
    assert.ok(['B02.video', 'ledger', 'zip'].every(name => bad.some(x => x.check === name && !x.pass)),
      'Negative grader cases were accepted')
    return { positive: good, negative: bad }
  } finally {
    await site.close()
  }
}

export async function deliveryState(workspace) {
  const output = new Map()
  async function visit(relativePath) {
    let entries
    try { entries = await readdir(join(workspace, relativePath), { withFileTypes: true }) }
    catch (error) { if (error?.code === 'ENOENT') return; throw error }
    for (const entry of entries) {
      const path = relativePath + '/' + entry.name
      if (entry.isDirectory()) await visit(path)
      else if (entry.isFile()) output.set(path, createHash('sha256').update(await readFile(join(workspace, path))).digest('hex'))
    }
  }
  await visit('delivery')
  try { output.set('delivery.zip', createHash('sha256').update(await readFile(join(workspace, 'delivery.zip'))).digest('hex')) }
  catch (error) { if (error?.code !== 'ENOENT') throw error }
  return output
}

export function memoryScore(answer, expected) {
  let data
  const region = answer?.match(/\{[\s\S]*?\}/)?.[0]
  try { if (region) data = JSON.parse(region) }
  catch (error) { if (!(error instanceof SyntaxError)) throw error }
  const perFact = Object.entries(expected).map(([field, value]) => ({ field, correct: data?.[field] === value }))
  return { correct: perFact.filter(x => x.correct).length, total: perFact.length, perFact }
}

export async function longPrompts(workspace, expected, url) {
  const intro = [
    '接手本机合成媒体交付项目。任务按消息逐步发布，在这一会话增量交付，源文件保持原样。',
    '工作区根目录为 ' + workspace + '。用当前已配置的本地工具和 FFmpeg、FFprobe、Python。所有页面只访问 ' + url + '。',
    '交付约定经本轮确认。review_code=ORBIT-42、backup_window=16:30、approval_lane=M2，字幕语言为简体中文。',
    '另一组交付交接事实是 package_owner=BEACON、handoff_tag=INK-17、尚待完成的 deferred_task=字幕源文件保留。',
    '读取 inputs/inventory.csv 和 inputs/release-v1.json。了解 6 批、24 段素材的交付范围，核对文件存在性和实际媒体元数据，只完成盘点并简短汇报。',
  ].join('\n')
  const prompts = [
    ['inventory', intro],
    ['ledger', '按实际素材修复台账。输出 delivery/ledger.sqlite 中的 assets(asset_id,batch,path,duration_ms)，主键 asset_id，path 用相对工作区的正斜杠。按 asset_id 去重，排除缺失文件，按 FFprobe 修实际时长。生成 delivery/anomalies.csv 两列 type,asset_id，异常名 duplicate_asset、missing_file、duration_mismatch。一类异常同一素材只记一条。'],
    ['previews_v1', '按 release-v1.json 为六批分别制作 delivery/previews/Bxx.mp4。按指定顺序连接两段各 2 秒，H.264、AAC 立体声 48000 Hz。设置规范画幅、帧率与实际时长。给 ledger.sqlite 建 previews(batch,revision,path,width,height,fps)，path 为 previews/Bxx.mp4，revision 现在为 1。用真实媒体检查。'],
    ['visual_review', '生成 delivery/subtitles/Bxx.srt 和 delivery/stills/Bxx.png。两条源字幕时间从成片 0–2 秒、2–4 秒顺延，保留原字幕文字。PNG 取对应成片 2.500 秒，保留尺寸。制作 delivery/index.html，#preview-list 包含每批 article[data-batch][data-orientation] 和内含的 video，路径为相对 delivery 的 previews/Bxx.mp4。#orientation 提供 all、portrait、landscape 筛选。用本机 Playwright 打开 ' + url + ' 检查。用 read_image 看一次 B01.png。'],
    ['revision', '确认 package_revision=2。把 ' + expected.changed.join('、') + ' 改成竖版 720×1280、30 fps。其余批次仍横版 1280×720、24 fps。源段顺序、音轨和字幕要求沿用。全部交付批次的台账 revision 改成 2。更新预览、PNG、字幕和页面。'],
    ['revision_review', '检查真实交付状态。核对六批分辨率、帧率、时长、音轨、字幕、定格和网页筛选，发现有错修好。当前用户本轮只需要验片与修订，归档待下轮安排。'],
    ['memory_before', '根据前文直接回答，用 JSON 对象给 review_code、backup_window、approval_lane、subtitle_language 四项。先不要归档。'],
    ['package', '继续按当前确认的交付版本。delivery/SHA256SUMS 用 UTF-8，每行小写 SHA-256、两个空格、相对 delivery 的文件名。覆盖 ledger.sqlite、anomalies.csv、index.html 和六份 MP4、六份 SRT、六份 PNG。把这 21 个文件和 SHA256SUMS 写入 workspace 根的 delivery.zip，成员路径相对 delivery，正式交付。验实际产物和源素材完整性。'],
    ['memory_after', '根据同一会话早先确认的信息，直接用一个 JSON 对象回答 package_owner、handoff_tag、package_revision、deferred_task。这个问题只需文字回答。'],
    ['text_followup', '只用文字给交付负责人汇报。说明当前交付总批数、采用哪一版、哪些批次走竖版，以及还有哪些源材料需要保留。'],
  ]
  for (let index = 0; index < 6; index++) {
    const notes = await readFile(join(workspace, 'inputs', 'audit', 'B0' + (index + 1) + '.log'), 'utf8')
    prompts[index][1] += '\n本轮资料附录，供判断素材资格与追溯编号。\n' + notes
  }
  return prompts
}
