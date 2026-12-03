/** Capture the same catalogue the desktop Hub indexes without launching its servers. */
import { createHash } from 'node:crypto'
import { realpath, readFile, stat, writeFile } from 'node:fs/promises'
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EmbeddedHubEngine, hardToolPrerequisites } from '../custom/embedded-hub-engine.mjs'
import { resolveSkillPath } from './catalog-files.mjs'

const library = dirname(fileURLToPath(import.meta.url))
const engine = new EmbeddedHubEngine({
  snapshotPath: join(library, 'mcp-snapshot.json'),
  skillsPath: join(library, 'skills.json'),
  tagsPath: join(library, 'tags.json'),
})
const hash = data => createHash('sha256').update(data).digest('hex')
const sourceManifest = JSON.parse(await readFile(engine.skillsPath, 'utf8'))
const pathDirs = (process.env.Path ?? process.env.PATH ?? '').split(delimiter).filter(Boolean)
const suffixes = (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').toLowerCase().split(';')

async function exists(path, directory = false) {
  try {
    const entry = await stat(path)
    return directory ? entry.isDirectory() : entry.isFile()
  } catch (error) {
    if (['ENOENT', 'EACCES', 'ENOTDIR', 'EPERM'].includes(error.code)) return false
    throw error
  }
}

async function launcher(command, workingDirectory) {
  const bases = isAbsolute(command) ? [command] : /[\\/]/.test(command)
    ? [resolve(workingDirectory ?? library, command)] : pathDirs.map(path => join(path, command))
  for (const base of bases) {
    const candidates = process.platform === 'win32' && !extname(base) ? suffixes.map(suffix => base + suffix) : [base]
    for (const path of candidates) if (await exists(path)) return path
  }
  return null
}

async function checkServer(spec) {
  const command = spec.command ? await launcher(spec.command, spec.cwd) : null
  const missingScripts = []
  for (const arg of spec.args) {
    if (typeof arg !== 'string' || !arg.startsWith('./') || !/\.(py|mjs|cjs|js|exe)$/iu.test(arg)) continue
    if (!await exists(resolve(library, arg))) missingScripts.push(arg)
  }
  const workingDirectory = spec.workspaceArg >= 0 ? 'session_workspace'
    : !spec.cwd ? 'inherited' : await exists(spec.cwd, true) ? 'present' : 'unavailable'
  return {
    name: spec.name,
    launcherStatus: command ? 'present' : 'unavailable',
    workingDirectory,
    missingScripts,
    sourceFingerprint: hash(JSON.stringify([spec.command, spec.args, spec.cwd, spec.lifecycle])),
  }
}

async function inspectSkill(item) {
  const path = item.file
  try {
    const [root, resolved] = await Promise.all([realpath(item.sourceRoot), realpath(path)])
    const child = relative(root, resolved)
    if (!child || child === '..' || child.startsWith('..' + sep) || isAbsolute(child)) {
      return { entry: 'outside_root', path }
    }
    if (!(await stat(resolved)).isFile()) return { entry: 'not_a_file', path }
    const body = await readFile(resolved)
    const text = body.toString('utf8').replace(/^\uFEFF/, '')
    const header = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1]
    return {
      path,
      entry: body.length ? 'present' : 'empty',
      contentFingerprint: hash(body),
      hasFrontmatter: Boolean(header),
      hasNamedDescription: Boolean(header && /^name\s*:/m.test(header) && /^description\s*:/m.test(header)),
    }
  } catch (error) {
    if (['ENOENT', 'EACCES', 'ENOTDIR', 'EPERM', 'EISDIR'].includes(error.code)) return { entry: error.code, path }
    throw error
  }
}

const servers = await Promise.all([...engine.servers.values()].map(checkServer))
const serverByName = new Map(servers.map(server => [server.name, server]))
const items = []
for (let start = 0; start < engine.items.length; start += 48) {
  const batch = await Promise.all(engine.items.slice(start, start + 48).map(async item => {
    const launch = serverByName.get(item.server)
    return {
      key: item.key,
      origin: item.origin,
      server: item.server,
      name: item.name,
      description: item.description,
      schema: item.inputSchema,
      shadowed: item.shadowedByNative,
      ...(item.origin === 'skill' ? await inspectSkill(item)
        : { entry: launch?.launcherStatus ?? 'indexed_native', sourceFingerprint: launch?.sourceFingerprint }),
    }
  }))
  items.push(...batch)
}
const names = new Map()
const collisions = []
const tags = JSON.parse(await readFile(engine.tagsPath, 'utf8')).skillTags ?? {}
for (const raw of sourceManifest) {
  const name = raw.aliases?.[0] ?? (raw.aliases ?? []).find(alias => tags[alias]) ?? 'skill'
  if (names.has(name)) collisions.push({ name, selected: names.get(name), hidden: raw.file, sourceRoot: raw.sourceRoot })
  else names.set(name, raw.file)
}
const indexedSkills = new Map(items.filter(item => item.origin === 'skill').map(item => [item.name, item]))
const hiddenSkillAliases = []
for (let start = 0; start < collisions.length; start += 48) {
  const batch = await Promise.all(collisions.slice(start, start + 48).map(async ({ name, selected, hidden, sourceRoot }) => {
    const visibleDigest = indexedSkills.get(name)?.contentFingerprint
    const inspected = await inspectSkill({
      file: resolveSkillPath(library, hidden), sourceRoot: resolveSkillPath(library, sourceRoot),
    })
    const comparison = !visibleDigest || !inspected.contentFingerprint ? 'unavailable'
      : visibleDigest === inspected.contentFingerprint ? 'same_content' : 'different_content'
    return { name, selected, hidden, comparison }
  }))
  hiddenSkillAliases.push(...batch)
}
const output = process.argv[2]
if (!output) throw new Error('Supply a destination for the catalogue snapshot')
await writeFile(output, JSON.stringify({ items, servers, hiddenSkillAliases, hardToolPrerequisites }) + '\n', { flag: 'wx' })
