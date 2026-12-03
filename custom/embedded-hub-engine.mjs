/** Embedded DSH Hub Engine:
 *  - Zero-spawn static snapshot loading (<0.5s cold start)
 *  - 5-field BM25F over unified native + MCP + Skill catalog
 *  - Capability-level shadowed_by_native filtering
 *  - 3-condition AND native short-circuit
 *  - Unified ToolGraph (Skip-Native Window + Lift >= 2.5 + pre-mounting)
 *  - Lazy MCP process manager (lifecycle: stateless / session_stateful / persistent_stateful + degraded circuit breaker)
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { expandBusinessQuery } from './hub-search-lexicon.mjs'
import { readMcpSnapshot, resolveSkillPath } from '../tool-library/catalog-files.mjs'

const { AjvJsonSchemaValidator } = createRequire(new URL('../packages/mcp/mcp-client/package.json', import.meta.url))('@modelcontextprotocol/client/validators/ajv')
const SKILL_PAGE_CHARS = 12_000

function withoutOptions(args, options) {
  const kept = []
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (!options.includes(arg.split('=')[0])) kept.push(arg)
    else if (!arg.includes('=') && args[index + 1] && !args[index + 1].startsWith('-')) index++
  }
  return kept
}

function waitForServer(ready, signal) {
  if (!signal) return ready
  if (signal.aborted) {
    ready.catch(error => { if (!(error instanceof Error)) throw error })
    signal.throwIfAborted()
  }
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    ready.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

const DEFAULT_TOOL_LIBRARY_DIR = process.env.DSH_TOOL_LIBRARY_DIR || fileURLToPath(new URL('../tool-library', import.meta.url))

function readRetiredTools(path) {
  let raw
  try { raw = readFileSync(path, 'utf8') }
  catch (error) {
    if (error.code === 'ENOENT') return new Map()
    throw error
  }
  const manifest = JSON.parse(raw)
  if (manifest.version !== 1 || !Array.isArray(manifest.tools)) throw new Error('Invalid tool retirement manifest')
  const tools = new Map()
  for (const row of manifest.tools) {
    if (typeof row?.key !== 'string' || !/^[^:]+:.+$/u.test(row.key) || row.key.startsWith('native:') ||
        !/^[a-f0-9]{64}$/u.test(row.toolVersion ?? '') || tools.has(row.key)) {
      throw new Error('Invalid or duplicate retired tool identity')
    }
    const required = row.requiredReplacementFile
    if (required !== undefined && (row.searchAlias !== true || typeof row.replacement !== 'string' ||
        !required || typeof required.path !== 'string' || !required.path || /[:\\]/u.test(required.path) ||
        required.path.split('/').some(part => !part || part === '..' || part === '.') ||
        !/^[a-f0-9]{64}$/u.test(required.sha256 ?? ''))) {
      throw new Error('Invalid replacement Skill file in retirement manifest')
    }
    tools.set(row.key, row)
  }
  return tools
}

function hasRequiredReplacementFile(item, required) {
  if (item?.origin !== 'skill') return false
  try {
    const root = realpathSync(item.sourceRoot)
    const file = realpathSync(resolve(root, required.path))
    const child = relative(root, file)
    if (!child || child === '..' || child.startsWith('..' + sep) || isAbsolute(child)) return false
    return createHash('sha256').update(readFileSync(file)).digest('hex') === required.sha256
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EISDIR'].includes(error.code)) return false
    throw error
  }
}

const FIELD_CONFIG = {
  name: { weight: 4.5, b: 0.2, k1: 0.5 },
  mcp_tags: { weight: 3.2, b: 0.0, k1: 0.3 },
  specific_tags: { weight: 2.2, b: 0.1, k1: 0.4 },
  broad_tags: { weight: 0.5, b: 0.0, k1: 0.3 },
  description: { weight: 1.0, b: 0.65, k1: 1.2 },
}

const KNOWLEDGE_INTENT_RE = /\b(?:best\s+practices?|guide|pattern|patterns|tutorial|template|templates|cheat\s*sheet|docs?|documentation|reference)\b|最佳实践|规范|教程|技巧|文档(?!\s*(?:的\s*)?(?:行数|词数|字数|字符数))|指南|模板/i
const MCP_TAG_RE = /\bmcp:([a-z0-9._-]+)\b/gi
const MCP_SCOPE_RE = /^mcp:([a-z0-9._-]+)(?:\s+|$)/i
const CJK_RUN_RE = /[\u4e00-\u9fff]+/g

const NATIVE_DEFAULT_SPECS = [
  { name: 'read', description: 'Read a local file from the workspace filesystem.', specificTags: ['file', 'read', '文件读取'], broadTags: ['backend', 'frontend'] },
  { name: 'write', description: 'Write or create a local file in the workspace filesystem.', specificTags: ['file', 'write', '文件写入'], broadTags: ['backend', 'frontend'] },
  { name: 'edit', description: 'Edit and replace code or text in an existing local file.', specificTags: ['file', 'edit', 'refactor', '代码修改'], broadTags: ['backend', 'frontend'] },
  { name: 'glob', description: 'Find files by glob pattern in the local workspace.', specificTags: ['file', 'search', '文件查找'], broadTags: ['backend', 'frontend'] },
  { name: 'grep', description: 'Search text or regex patterns across local files.', specificTags: ['search', 'regex', '文本搜索'], broadTags: ['backend', 'frontend'] },
  { name: 'bash', description: 'Execute local shell commands, python scripts, unittest, pytest, git, or build tools.', specificTags: ['shell', 'python', 'unittest', 'git', '命令执行'], broadTags: ['backend', 'devops'] },
  { name: 'pwsh', description: 'Execute local PowerShell commands, python scripts, unittest, or build tools.', specificTags: ['powershell', 'shell', 'python', 'unittest', '命令执行'], broadTags: ['backend', 'devops'] },
]

const CORE_WORKFLOW_EDGES = [
  ['context7:resolve-library-id', 'context7:query-docs', 0.98],
  ['playwright:browser_navigate', 'playwright:browser_snapshot', 0.96],
  ['playwright:browser_snapshot', 'playwright:browser_click', 0.94],
  ['playwright:browser_snapshot', 'playwright:browser_type', 0.90],
  ['chrome-devtools:navigate_page', 'chrome-devtools:take_snapshot', 0.95],
  ['chrome-devtools:take_snapshot', 'chrome-devtools:click', 0.92],
  ['schemasketch:get_dbml_syntax_guide', 'schemasketch:validate_dbml', 0.96],
  ['schemasketch:validate_dbml', 'schemasketch:create_diagram', 0.95],
  ['shadcn-ui:list_components', 'shadcn-ui:get_component_demo', 0.94],
  ['shadcn:search_items_in_registries', 'shadcn:view_items_in_registries', 0.93],
  ['shadcn:view_items_in_registries', 'shadcn:get_add_command_for_items', 0.93],
  ['tailwind:search_tailwind_docs', 'tailwind:get_tailwind_utilities', 0.90],
  ['memory:create_entities', 'memory:create_relations', 0.90],
]

// Hard backward prerequisites: downstream tool -> ordered list of prerequisite tools
const REQUIRES_EDGES = {
  'playwright:browser_snapshot': ['playwright:browser_navigate'],
  'playwright:browser_click': ['playwright:browser_navigate', 'playwright:browser_snapshot'],
  'playwright:browser_type': ['playwright:browser_navigate', 'playwright:browser_snapshot'],
  'chrome-devtools:take_snapshot': ['chrome-devtools:navigate_page'],
  'chrome-devtools:click': ['chrome-devtools:navigate_page', 'chrome-devtools:take_snapshot'],
  'context7:query-docs': ['context7:resolve-library-id'],
  'schemasketch:create_diagram': ['schemasketch:validate_dbml'],
  'shadcn-ui:get_component_demo': ['shadcn-ui:list_components'],
  'shadcn:get_add_command_for_items': ['shadcn:search_items_in_registries'],
}

/** Current hard prerequisites shared by the catalogue and the retirement audit. */
export const hardToolPrerequisites = Object.freeze(Object.fromEntries(
  Object.entries(REQUIRES_EDGES).map(([key, required]) => [key, Object.freeze([...required])])))

export function tokenizeForBM25(text) {
  if (!text) return []
  const tokens = []
  const lower = String(text).toLowerCase()
  for (const m of lower.matchAll(/mcp:[a-z0-9._-]+/g)) tokens.push(m[0])
  const decamel = String(text).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
  for (const cjk of decamel.matchAll(CJK_RUN_RE)) {
    const run = cjk[0]
    tokens.push(run)
    if (run.length >= 2) {
      for (let i = 0; i < run.length - 1; i++) tokens.push(run.slice(i, i + 2))
    }
  }
  for (const part of decamel.replace(CJK_RUN_RE, ' ').split(/[^a-z0-9]+/)) {
    if (part.length > 0) tokens.push(part)
  }
  return tokens
}

export function flatToolName(server, toolName, usedNames = new Set()) {
  const clean = `ext__${server}__${toolName}`.replace(/[^a-zA-Z0-9_-]/g, '_')
  if (clean.length <= 64 && !usedNames.has(clean)) {
    usedNames.add(clean)
    return clean
  }
  const h = createHash('sha256').update(`${server}:${toolName}`).digest('hex').slice(0, 6)
  const candidate = `${clean.slice(0, 57)}_${h}`
  usedNames.add(candidate)
  return candidate
}

function uniqueTermFreqs(tokens) {
  const tf = new Map()
  for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1)
  return tf
}

export class EmbeddedHubEngine {
  constructor({
    snapshotPath = join(DEFAULT_TOOL_LIBRARY_DIR, 'mcp-snapshot.json'),
    skillsPath = join(DEFAULT_TOOL_LIBRARY_DIR, 'skills.json'),
    tagsPath = join(DEFAULT_TOOL_LIBRARY_DIR, 'tags.json'),
    retirementsPath = join(dirname(snapshotPath), 'quality-retired-tools.json'),
    nativeTools = NATIVE_DEFAULT_SPECS,
    stateDirectory = process.env.DSH_HOME ? join(process.env.DSH_HOME, 'embedded-hub') : join(tmpdir(), 'dsh-embedded-' + randomUUID()),
    toolTimeoutMs = 30_000,
  } = {}) {
    this.snapshotPath = snapshotPath
    this.skillsPath = skillsPath
    this.tagsPath = tagsPath
    this.items = []
    this.itemByKey = new Map()
    this.servers = new Map()
    this.processes = new Map() // keyed by server, workspace and session according to lifecycle
    this.prewarmInFlight = 0

    this.staticEdges = new Map()
    this.workflowStates = new WeakMap()
    this.validator = new AjvJsonSchemaValidator()
    this.validators = new WeakMap()
    this.stateDirectory = stateDirectory
    this.toolTimeoutMs = toolTimeoutMs
    this.processKey = randomUUID()

    this.loadCatalog(nativeTools)
    const retirements = readRetiredTools(retirementsPath)
    const retired = new Map([...retirements].filter(([, row]) => !row.requiredReplacementFile ||
      (!retirements.has(row.replacement) && hasRequiredReplacementFile(this.itemByKey.get(row.replacement), row.requiredReplacementFile))))
    this.retiredSearch = new Map()
    if (retired.size) {
      this.items = this.items.filter(item => !retired.has(item.key))
      for (const key of retired.keys()) this.itemByKey.delete(key)
      for (const [key, row] of retired) {
        const replacement = row.searchAlias === true && this.itemByKey.get(row.replacement)
        if (!replacement) continue
        this.retiredSearch.set(key.toLowerCase(), { item: replacement, arguments: row.replacementArguments })
        replacement.specificTags = [...new Set([...replacement.specificTags, key.slice(key.indexOf(':') + 1)])]
      }
    }
    this.buildBM25F()
    this.buildStaticGraph()
  }

  loadCatalog(nativeTools) {
    const tagsJson = JSON.parse(readFileSync(this.tagsPath, 'utf8'))
    const serverTags = tagsJson.serverTags ?? {}
    const skillTags = tagsJson.skillTags ?? {}

    // 1. Native tools
    for (const nt of nativeTools) {
      const item = {
        key: `native:${nt.name}`,
        origin: 'native_loaded',
        server: 'native',
        name: nt.name,
        description: nt.description ?? '',
        inputSchema: nt.inputSchema ?? { type: 'object', properties: {} },
        schemaHash: 'native',
        shadowedByNative: false,
        mcpTags: [],
        specificTags: nt.specificTags ?? [],
        broadTags: nt.broadTags ?? [],
        aliases: [],
      }
      this.items.push(item)
      this.itemByKey.set(item.key, item)
    }

    // 2. Static MCP snapshot (0 spawned processes)
    const snap = readMcpSnapshot(this.snapshotPath)
    for (const [srvName, srvData] of Object.entries(snap.servers ?? {})) {
      const args = srvData.args ?? []
      let workspaceArg = args.indexOf('{workspaceRoot}')
      if (workspaceArg < 0 && srvName.startsWith('hub_') && args.includes('--workspace')) {
        workspaceArg = args.indexOf('--workspace') + 1
      }
      if (workspaceArg < 0 && srvName === 'filesystem') {
        workspaceArg = args.findIndex(arg => typeof arg === 'string' &&
          arg.replaceAll('\\', '/').endsWith('/.cache/lean-home/documents/deepseek-harness/default-workspace'))
      }
      this.servers.set(srvName, {
        name: srvName,
        command: srvData.command,
        args, workspaceArg,
        env: srvData.env ?? {},
        cwd: srvData.cwd ?? undefined,
        lifecycle: srvData.lifecycle ?? 'stateless',
        prewarm: Boolean(srvData.prewarm),
      })
      const st = serverTags[srvName] ?? {}
      for (const t of srvData.tools ?? []) {
        const item = {
          key: `${srvName}:${t.name}`,
          origin: 'mcp',
          server: srvName,
          name: t.name,
          description: t.description ?? '',
          inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
          schemaHash: t.schemaHash ?? '',
          shadowedByNative: Boolean(t.shadowedByNative),
          mcpTags: [...new Set([`mcp:${srvName}`, ...(st.mcp_tags ?? [])])],
          specificTags: st.specific_tags ?? [],
          broadTags: st.broad_tags ?? [],
          aliases: [],
        }
        this.items.push(item)
        this.itemByKey.set(item.key, item)
      }
    }

    // 3. Unified skill tools (lazy SKILL.md read at execute() time)
    const skills = JSON.parse(readFileSync(this.skillsPath, 'utf8'))
    const skillsDir = dirname(this.skillsPath)
    for (const sk of skills) {
      const skName = sk.aliases?.[0] ?? (sk.aliases ?? []).find(a => skillTags[a]) ?? 'skill'
      const st = skillTags[skName] ?? {}
      const item = {
        key: `skills:${skName}`,
        origin: 'skill',
        server: 'skills',
        name: skName,
        description: [...(st.specific_tags ?? []), ...(st.broad_tags ?? []), ...(st.aliases ?? [])].join(' '),
        file: resolveSkillPath(skillsDir, sk.file),
        sourceRoot: resolveSkillPath(skillsDir, sk.sourceRoot),
        routes: sk.routes ?? {},
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            file: { type: 'string', description: 'Optional relative attachment. Omit to read SKILL.md.' },
            offset: { type: 'integer', minimum: 0, description: 'Zero-based UTF-16 offset. Use the returned nextOffset for a truncated page.' },
          },
        },
        schemaHash: 'skill-v2',
        shadowedByNative: false,
        mcpTags: st.mcp_tags ?? [],
        specificTags: st.specific_tags ?? [],
        broadTags: st.broad_tags ?? [],
        aliases: st.aliases ?? [],
      }
      if (!this.itemByKey.has(item.key)) {
        this.items.push(item)
        this.itemByKey.set(item.key, item)
      }
    }
  }

  buildBM25F() {
    const N = this.items.length
    const fields = ['name', 'mcp_tags', 'specific_tags', 'broad_tags', 'description']
    this.avgdl = { name: 1, mcp_tags: 1, specific_tags: 1, broad_tags: 1, description: 1 }
    this.fieldLengths = {}
    this.postings = {}
    const postingLists = {}
    const totals = {}
    for (const f of fields) {
      this.fieldLengths[f] = new Uint16Array(N)
      postingLists[f] = new Map()
      totals[f] = 0
    }

    for (let docId = 0; docId < N; docId++) {
      const it = this.items[docId]
      const fieldTokens = {
        name: tokenizeForBM25([it.name, ...it.aliases].join(' ')),
        mcp_tags: it.mcpTags.flatMap(t => tokenizeForBM25(t)),
        specific_tags: it.specificTags.flatMap(t => tokenizeForBM25(t)),
        broad_tags: it.broadTags.flatMap(t => tokenizeForBM25(t)),
        description: tokenizeForBM25(it.description),
      }
      for (const f of fields) {
        const toks = fieldTokens[f]
        this.fieldLengths[f][docId] = Math.min(65535, toks.length)
        totals[f] += toks.length
        for (const [term, tf] of uniqueTermFreqs(toks)) {
          let list = postingLists[f].get(term)
          if (!list) {
            list = []
            postingLists[f].set(term, list)
          }
          list.push(docId, tf)
        }
      }
    }
    for (const f of fields) {
      this.avgdl[f] = Math.max(1, totals[f] / Math.max(1, N))
      const lists = postingLists[f]
      let length = 0
      for (const list of lists.values()) length += list.length
      // Each term's range contains consecutive document ID and term frequency pairs.
      const data = new Uint32Array(length)
      const ranges = new Map()
      let start = 0
      for (const [term, list] of lists) {
        data.set(list, start)
        const end = start + list.length
        ranges.set(term, { start, end })
        start = end
      }
      this.postings[f] = { data, ranges }
    }
  }

  buildStaticGraph() {
    for (const [src, dst, weight] of CORE_WORKFLOW_EDGES) {
      if (this.itemByKey.has(src) && this.itemByKey.has(dst)) {
        this.addStaticEdge(src, dst, 'explicit', weight)
      }
    }
    const mcpToolsByName = new Map()
    for (const it of this.items) {
      if (it.origin === 'mcp' && it.name.length >= 6 && (it.name.includes('_') || it.name.includes('-'))) {
        const nl = it.name.toLowerCase()
        const arr = mcpToolsByName.get(nl) ?? []
        arr.push(it.key)
        mcpToolsByName.set(nl, arr)
      }
    }
    const refRe = /\b[a-z][a-z0-9]*(?:[_-][a-z0-9]+)+\b/gi
    for (const it of this.items) {
      if (!it.description) continue
      for (const m of it.description.toLowerCase().matchAll(refRe)) {
        for (const dstKey of mcpToolsByName.get(m[0]) ?? []) {
          if (dstKey !== it.key && !dstKey.startsWith('native:')) {
            this.addStaticEdge(it.key, dstKey, 'explicit', 0.88)
          }
        }
      }
    }
    for (const [k, list] of this.staticEdges) {
      list.sort((a, b) => b.weight - a.weight)
      this.staticEdges.set(k, list.slice(0, 5))
    }
  }

  addStaticEdge(src, dst, type, weight) {
    if (dst.startsWith('native:')) return
    let list = this.staticEdges.get(src)
    if (!list) {
      list = []
      this.staticEdges.set(src, list)
    }
    const ex = list.find(e => e.dst === dst)
    if (ex) {
      if (weight > ex.weight) { ex.weight = weight; ex.type = type }
    } else {
      list.push({ dst, type, weight })
    }
  }

  workflowFor(scope) {
    let workflow = this.workflowStates.get(scope)
    if (!workflow) {
      workflow = { prevExtKey: null, extCounts: new Map(), totalExtCalls: 0, pairCounts: new Map(), executedKeys: new Set() }
      this.workflowStates.set(scope, workflow)
    }
    return workflow
  }

  recordExecution(key, succeeded = true, scope = this) {
    if (!succeeded || scope.closed) return
    const workflow = this.workflowFor(scope)
    workflow.executedKeys.add(key)
    const item = this.itemByKey.get(key)
    if (!item || item.origin === 'native_loaded') return // Skip-Native Window
    workflow.totalExtCalls++
    workflow.extCounts.set(key, (workflow.extCounts.get(key) ?? 0) + 1)
    if (workflow.prevExtKey && workflow.prevExtKey !== key) {
      const pk = `${workflow.prevExtKey}=>${key}`
      workflow.pairCounts.set(pk, (workflow.pairCounts.get(pk) ?? 0) + 1)
    }
    workflow.prevExtKey = key
  }

  getOutgoingEdges(srcKey, scope = this) {
    const workflow = this.workflowFor(scope)
    const merged = new Map()
    for (const e of this.staticEdges.get(srcKey) ?? []) merged.set(e.dst, { ...e })
    const srcCnt = workflow.extCounts.get(srcKey) ?? 0
    if (srcCnt >= 3 && workflow.totalExtCalls >= 6) {
      const prefix = `${srcKey}=>`
      for (const [pk, cnt] of workflow.pairCounts) {
        if (!pk.startsWith(prefix) || cnt < 3) continue
        const dst = pk.slice(prefix.length)
        const dstCnt = workflow.extCounts.get(dst) ?? 1
        const pBA = cnt / srcCnt
        const pB = dstCnt / workflow.totalExtCalls
        const lift = pBA / Math.max(1e-6, pB)
        if (lift >= 2.5) {
          const cur = merged.get(dst)
          if (!cur || pBA > cur.weight) merged.set(dst, { dst, type: 'cooccur', weight: pBA, lift })
        }
      }
    }
    return [...merged.values()].sort((a, b) => b.weight - a.weight).slice(0, 5)
  }

  search(query, { limit = 5, maxPreMount = 2, scope = this, improved = false, activeNative } = {}) {
    const workflow = this.workflowFor(scope)
    const N = this.items.length
    const trimmed = query.trim()
    const qualifier = improved ? MCP_SCOPE_RE.exec(trimmed) : null
    const server = qualifier?.[1].toLowerCase()
    const empty = { shortCircuited: false, nativeTools: [], results: [], nextMounts: [] }
    if (server && !this.servers.has(server)) return empty
    const keywords = qualifier ? trimmed.slice(qualifier[0].length) : trimmed
    const qualified = trimmed.replace('/', ':')
    const migrated = !server ? this.retiredSearch.get(qualified.toLowerCase()) : undefined
    const exact = migrated?.item ?? (improved && !server && trimmed.includes('/') ? this.itemByKey.get(qualified) : undefined)
    const hasKnowledge = KNOWLEDGE_INTENT_RE.test(query)
    const expansion = improved && !exact && !hasKnowledge ? expandBusinessQuery(keywords, server) : undefined
    const originalTerms = new Set(tokenizeForBM25(keywords || trimmed))
    const queryTermSet = new Set([...originalTerms, ...tokenizeForBM25(expansion?.name)])
    if (queryTermSet.size === 0 && !exact) return empty
    const qLower = (keywords || trimmed).toLowerCase()
    const explicitMcp = new Set([...trimmed.toLowerCase().matchAll(MCP_TAG_RE)].map(m => m[1]))

    const scores = new Float64Array(N)
    const fields = ['name', 'mcp_tags', 'specific_tags', 'broad_tags', 'description']
    for (const f of fields) {
      const { weight, b, k1 } = FIELD_CONFIG[f]
      const avgdl = this.avgdl[f]
      const lens = this.fieldLengths[f]
      const { data, ranges } = this.postings[f]
      for (const term of queryTermSet) {
        const expanded = expansion && !originalTerms.has(term)
        const range = ranges.get(term)
        if (!range) continue
        const { start, end } = range
        const df = (end - start) / 2
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5))
        for (let i = start; i < end; i += 2) {
          const docId = data[i]
          const tf = data[i + 1]
          if (expanded && !expansion.servers.includes(this.items[docId].server)) continue
          if (f === 'name') {
            const nl = this.items[docId].name.toLowerCase()
            if (nl.length <= 2 && !queryTermSet.has(nl)) continue
          }
          const dl = lens[docId] || 1
          const denom = tf + k1 * (1 - b + b * (dl / avgdl))
          scores[docId] += weight * idf * ((tf * (k1 + 1)) / denom)
        }
      }
    }

    const degradedServers = new Set()
    for (const state of this.processes.values()) {
      if (state.degraded && (!state.scope || state.scope === scope) && (!state.owners || state.owners.has(scope))) {
        degradedServers.add(state.server)
      }
    }
    const ranked = []
    let topNative = null
    let topExternal = null
    for (let docId = 0; docId < N; docId++) {
      let s = scores[docId]
      const it = this.items[docId]
      if (exact ? it !== exact : s <= 0) continue
      if (server && (it.origin !== 'mcp' || it.server.toLowerCase() !== server)) continue
      if (it.origin === 'native_loaded' && activeNative && !activeNative.has(it.name)) continue
      if (it !== exact && it.shadowedByNative && !explicitMcp.has(it.server.toLowerCase())) continue
      if (degradedServers.has(it.server)) s *= 0.1
      const nl = it.name.toLowerCase()
      if (it === exact || nl === qLower) s += 100
      else if ((nl.length >= 3 && queryTermSet.has(nl)) || (expansion?.name === nl && expansion.servers.includes(it.server))) s += 15

      if (it.origin === 'native_loaded') {
        if (!topNative || s > topNative.score) topNative = { item: it, score: s }
      } else {
        if (!topExternal || s > topExternal.score) topExternal = { item: it, score: s }
      }
      ranked.push({ item: it, score: s })
    }
    ranked.sort((a, b) => b.score - a.score)

    // 3-condition AND native short-circuit
    const hasKnowledgeIntent = hasKnowledge || explicitMcp.size > 0
    const extHitHighIdfTag = Boolean(topExternal && topExternal.item.specificTags.some(t => {
      const term = t.toLowerCase()
      const range = this.postings.specific_tags.ranges.get(term)
      return range && (range.end - range.start) / 2 < 500 && queryTermSet.has(term)
    }))
    if (
      topNative &&
      (!topExternal || topNative.score / Math.max(1e-6, topExternal.score) >= 1.3) &&
      !hasKnowledgeIntent &&
      !extHitHighIdfTag
    ) {
      const nativeTools = ranked.filter(r => r.item.origin === 'native_loaded').slice(0, 3).map(r => r.item.name)
      return { shortCircuited: true, nativeTools, results: [], nextMounts: [] }
    }

    const results = ranked.filter(r => r.item.origin !== 'native_loaded').slice(0, limit).map(r => r.item)
    const prereqMounts = []
    const orderHints = []
    const seen = new Set(results.map(r => r.key))

    // Backward hard-prerequisite resolution (depth <= 2)
    for (const item of results) {
      const reqs = REQUIRES_EDGES[item.key]
      if (!reqs) continue
      const missingChain = []
      for (const reqKey of reqs) {
        if (workflow.executedKeys.has(reqKey)) continue
        const reqItem = this.itemByKey.get(reqKey)
        if (!reqItem) continue
        if (!seen.has(reqKey) && prereqMounts.length < 2) {
          seen.add(reqKey)
          prereqMounts.push(reqItem)
        }
        missingChain.push(reqItem)
      }
      if (missingChain.length > 0) {
        orderHints.push([...missingChain, item])
      }
    }

    const nextMounts = []
    if (results.length > 0 && maxPreMount > 0) {
      for (const edge of this.getOutgoingEdges(results[0].key, scope)) {
        if (nextMounts.length >= maxPreMount) break
        if (edge.weight < 0.7 || seen.has(edge.dst)) continue
        const dstItem = this.itemByKey.get(edge.dst)
        if (dstItem && dstItem.origin !== 'native_loaded' && (!server || dstItem.server.toLowerCase() === server)) {
          seen.add(edge.dst)
          nextMounts.push(dstItem)
        }
      }
    }
    const found = { shortCircuited: false, nativeTools: [], results, prereqMounts, nextMounts, orderHints }
    if (migrated?.arguments) found.replacementArguments = migrated.arguments
    return found
  }

  workspaceFor(spec, scope) {
    if (spec.workspaceArg == null || spec.workspaceArg < 0) return undefined
    const root = scope.workspaceRoot
    if (!root || !isAbsolute(root)) throw new Error('An active local workspace is required for ' + spec.name)
    return realpathSync.native(root)
  }

  serverStateKey(serverName, scope, workspace) {
    const spec = this.servers.get(serverName)
    if (!spec) throw new Error('Unknown MCP server: ' + serverName)
    if (!spec.command) throw new Error('Configure MCP server ' + serverName + ' in local-mcps.local.json')
    const owner = spec.lifecycle === 'session_stateful' && scope !== this ? scope.processKey + ':' : ''
    if (spec.workspaceArg == null || spec.workspaceArg < 0) return owner + serverName
    const root = workspace ?? this.workspaceFor(spec, scope)
    return JSON.stringify([owner, serverName, process.platform === 'win32' ? root.toLowerCase() : root])
  }

  ensureServerProcess(serverName, scope = this) {
    if (this.closed || scope.closed) throw new Error('MCP session closed')
    const spec = this.servers.get(serverName)
    if (!spec) throw new Error('Unknown MCP server: ' + serverName)
    const workspace = this.workspaceFor(spec, scope)
    const key = this.serverStateKey(serverName, scope, workspace)
    const existing = this.processes.get(key)
    if (existing) {
      existing.owners?.add(scope)
      if (existing.degraded) throw new Error('Server ' + serverName + ' is degraded: ' + existing.error)
      return existing.ready
    }
    const state = { key, server: serverName, scope: spec.lifecycle === 'session_stateful' ? scope : undefined,
      owners: workspace ? new Set([scope]) : undefined,
      pending: new Map(), buffer: '', nextId: 1, degraded: false }
    const { args, cwd, env } = this.serverLaunch(spec, state.scope, workspace)
    const proc = spawn(spec.command, args, {
      cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32',
    })
    state.proc = proc
    this.processes.set(key, state)

    proc.stderr.resume()
    proc.stdin.on('error', error => this.closeProcess(state, error))
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', chunk => {
      state.buffer += chunk
      const lines = state.buffer.split('\n')
      state.buffer = lines.pop() ?? ''
      for (const line of lines) {
        let msg
        try { msg = JSON.parse(line) } catch (error) {
          if (error instanceof SyntaxError) continue
          throw error
        }
        const pending = state.pending.get(msg?.id)
        if (!pending) continue
        if (msg.error) pending.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)))
        else pending.resolve(msg.result)
      }
    })
    proc.on('error', error => {
      state.degraded = true
      state.error = error.message
      this.closeProcess(state, error)
    })
    proc.on('exit', code => this.closeProcess(state, new Error('Server ' + serverName + ' exited (' + code + ')')))
    state.ready = this.rpc(state, 'initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'dsh-embedded', version: '1.0' },
    }, { timeout: 20_000 }).then(() => {
      this.writeMessage(state, { method: 'notifications/initialized' })
      return state
    }).catch(error => {
      if (!state.closed) {
        state.degraded = true
        state.error = error.message
      }
      this.closeProcess(state, error)
      throw error
    })
    return state.ready
  }

  serverLaunch(spec, scope, workspace) {
    const libDir = dirname(this.snapshotPath)
    let args = spec.args.map(arg => typeof arg === 'string' && arg.startsWith('./') ? resolve(libDir, arg) : arg)
    const env = { ...process.env, ...spec.env }
    if (spec.workspaceArg >= 0) args[spec.workspaceArg] = workspace
    const cwd = workspace ?? spec.cwd
    if (scope === undefined) return { args, env, cwd }
    const session = createHash('sha256').update(scope.sessionId ?? scope.processKey).digest('hex')
    const directory = join(this.stateDirectory, session, createHash('sha256').update(spec.name).digest('hex'))
    mkdirSync(directory, { recursive: true })
    if (spec.name === 'memory') env.MEMORY_FILE_PATH = join(directory, 'memory.jsonl')
    if (spec.name === 'playwright') {
      args = withoutOptions(args, ['--user-data-dir', '--cdp-endpoint'])
      args = args.filter(arg => arg !== '--extension' && arg !== '--isolated')
      args.push('--user-data-dir', join(directory, 'profile'))
    }
    if (spec.name === 'chrome-devtools') {
      args = withoutOptions(args, ['--userDataDir', '--user-data-dir', '--browserUrl', '--browser-url', '-u', '--wsEndpoint', '--ws-endpoint', '-w'])
      args = args.filter(arg => !['--autoConnect', '--auto-connect', '--isolated'].includes(arg.split('=')[0]))
      args.push('--userDataDir', join(directory, 'profile'))
    }
    return { args, env, cwd: directory }
  }

  writeMessage(state, message, callback) {
    state.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n', callback)
  }

  rpc(state, method, params, { signal, timeout, toolKey } = {}) {
    signal?.throwIfAborted()
    return new Promise((resolveRpc, rejectRpc) => {
      if (state.closed) { rejectRpc(new Error('MCP connection closed')); return }
      const id = state.nextId++
      const finish = (settle, value) => {
        if (!state.pending.delete(id)) return
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        settle(value)
      }
      const cancel = cause => {
        if (!state.pending.has(id)) return
        if (toolKey && !state.closed) this.writeMessage(state, { method: 'notifications/cancelled', params: { requestId: id } })
        const error = toolKey ? new Error('Tool ' + toolKey + ' ' + cause + '; result unknown', { cause: signal?.reason }) : new Error('MCP initialization timed out')
        finish(rejectRpc, error)
        if (toolKey && state.scope !== undefined) this.closeProcess(state, error)
      }
      const abort = () => cancel('cancelled')
      const timer = setTimeout(() => cancel('timed out'), timeout)
      state.pending.set(id, {
        resolve: value => finish(resolveRpc, value),
        reject: error => finish(rejectRpc, error),
      })
      signal?.addEventListener('abort', abort, { once: true })
      this.writeMessage(state, { id, method, params }, error => {
        if (error) finish(rejectRpc, error)
      })
    })
  }

  prewarmServer(serverName, scope = this) {
    const spec = this.servers.get(serverName)
    if (!spec?.command || !spec.prewarm || this.prewarmInFlight >= 2) return
    this.prewarmInFlight++
    Promise.resolve().then(() => this.ensureServerProcess(serverName, scope))
      .catch(error => { if (!(error instanceof Error)) throw error })
      .finally(() => { this.prewarmInFlight-- })
  }

  async execute(key, args = {}, { scope = this, signal } = {}) {
    signal?.throwIfAborted()
    const item = this.itemByKey.get(key)
    if (!item || item.origin === 'native_loaded') throw new Error('Unknown external tool: ' + key)
    let validate = this.validators.get(item)
    if (validate === undefined) {
      validate = this.validator.getValidator(item.inputSchema)
      this.validators.set(item, validate)
    }
    const validation = validate(args)
    if (!validation.valid) throw new Error('Invalid arguments for ' + key + ': ' + validation.errorMessage)

    if (item.origin === 'skill') {
      if (args.file && isAbsolute(args.file)) throw new Error('Skill attachment must be relative to the skill directory')
      const root = await realpath(item.sourceRoot)
      const target = await realpath(args.file ? resolve(root, args.file) : item.file)
      const child = relative(root, target)
      if (!child || child === '..' || child.startsWith('..' + sep) || isAbsolute(child)) {
        throw new Error('Skill attachment is outside the skill directory')
      }
      const text = (await readFile(target, { encoding: 'utf8', signal })).replace(/^\uFEFF/, '')
      const offset = Math.min(args.offset ?? 0, text.length)
      let end = Math.min(offset + SKILL_PAGE_CHARS, text.length)
      // Keep a UTF-16 surrogate pair together across the page boundary.
      if (end < text.length && /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(text.slice(end - 1, end + 1))) end--
      const truncated = end < text.length
      const content = [{ type: 'text', text: 'Skill ' + item.name + '\nBase directory ' + item.sourceRoot + '\n\n' + text.slice(offset, end) }]
      const structuredContent = { truncated }
      if (truncated) {
        structuredContent.nextOffset = end
        content.push({ type: 'text', text: 'Skill page truncated. Continue with offset set to nextOffset (' + end +
          ') for the same Skill. Keep the file argument if one was supplied.' })
      }
      this.recordExecution(key, true, scope)
      return { content, structuredContent }
    }
    const state = await waitForServer(this.ensureServerProcess(item.server, scope), signal)
    const result = await this.rpc(state, 'tools/call', { name: item.name, arguments: args }, {
      signal, timeout: this.toolTimeoutMs, toolKey: key,
    })
    signal?.throwIfAborted()
    this.recordExecution(key, !result?.isError, scope)
    return result
  }

  closeProcess(state, error) {
    if (state.closed) return
    state.closed = true
    for (const pending of state.pending.values()) pending.reject(error)
    if (!state.degraded && this.processes.get(state.key) === state) this.processes.delete(state.key)
    const child = state.proc
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    if (process.platform === 'win32') {
      const stopped = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore', windowsHide: true, timeout: 2_000,
      })
      if (stopped.status === 0) return
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); return }
      catch (error) { if (error?.code !== 'ESRCH') throw error }
    }
    child.kill()
  }

  closeSession(scope) {
    scope.closed = true
    for (const state of this.processes.values()) {
      const lastOwner = state.owners?.delete(scope) && state.owners.size === 0
      if (state.scope !== scope && !lastOwner) continue
      this.closeProcess(state, new Error('MCP session closed'))
      this.processes.delete(state.key)
    }
    this.workflowStates.delete(scope)
  }

  closeAll() {
    this.closed = true
    for (const state of this.processes.values()) this.closeProcess(state, new Error('MCP engine closed'))
    this.processes.clear()
  }
}
