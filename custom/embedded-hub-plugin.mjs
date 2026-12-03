/** Native DSH Cordis plugin for local search and on-demand MCP tools. */
import { randomUUID } from 'node:crypto'
import { createMcpToolDefinition } from '../packages/mcp/mcp-client/lib/index.js'
import { compactMountedParameters } from './compact-mounted-parameters.mjs'
import { EmbeddedHubEngine, flatToolName } from './embedded-hub-engine.mjs'

export const name = 'embedded-hub'
export const inject = ['tools']

const MAX_SESSION_TOOLS = 30
const EXPLICIT_RESERVE = 6

const textResult = text => ({ content: [{ type: 'text', text }] })
const outputSchema = {
  type: 'object',
  properties: { content: { type: 'array', items: {} } },
  required: ['content'],
  additionalProperties: false,
}

export async function apply(ctx) {
  if (process.env.DSH_EMBEDDED_HUB === '0') return

  const engine = new EmbeddedHubEngine()
  const stages = new Set(process.env.DSH_HUB_OPTIMIZATION?.split(','))
  const improved = stages.has('retrieval')
  const suggestOnly = stages.has('mount')
  const concise = stages.has('declarations')
  ctx.effect(() => () => engine.closeAll())

  const agentStates = new WeakMap()
  ctx.on?.('agent/disposed', ({ agent }) => {
    const state = agentStates.get(agent)
    if (state) engine.closeSession(state)
    agentStates.delete(agent)
  })

  function stateFor(agent) {
    if (!agent) return undefined
    let st = agentStates.get(agent)
    if (st) return st
    st = {
      agent,
      sessionId: agent.session?.id,
      get workspaceRoot() {
        if (!agent.session) return undefined
        return ctx.get?.('workingDirectory')?.get(agent.session) ?? agent.session.header?.cwd
      },
      processKey: randomUUID(),
      mounted: new Map(), // key -> { flatName, item, dispose, lastSeq }
      usedNames: new Set(),
      seq: 0,
    }
    agentStates.set(agent, st)
    return st
  }

  function mountItem(st, item, isPreMount = false) {
    if (!st || !item || item.origin === 'native_loaded') return st?.mounted.get(item?.key)?.flatName
    const existing = st.mounted.get(item.key)
    if (existing) {
      existing.lastSeq = ++st.seq
      return existing.flatName
    }
    const maxAllowed = isPreMount ? MAX_SESSION_TOOLS - EXPLICIT_RESERVE : MAX_SESSION_TOOLS
    if (st.mounted.size >= maxAllowed) return undefined

    const fName = flatToolName(item.server, item.name, st.usedNames)
    const info = { flatName: fName, item, lastSeq: ++st.seq, dispose: null }
    const params = compactMountedParameters(item.inputSchema)
    const def = createMcpToolDefinition(ctx, {
      name: fName,
      rawName: exactName(item),
      description: `[${item.server}] ${(item.description ?? '').slice(0, 220)}`,
      inputSchema: params,
      call: (args, exec) => executeItem(st, item, args, exec),
    })

    // Append-only within the current segment (never removes mid-turn to preserve Prefix Cache)
    const regCtx = st.agent?.ctx ?? ctx
    info.dispose = regCtx.tools.register(def, {
      when: ({ agent }) => agent === st.agent && st.mounted.has(item.key),
    })
    st.mounted.set(item.key, info)
    if (item.origin === 'mcp') engine.prewarmServer(item.server, st)
    return fName
  }

  const exactName = item => item.server + '/' + item.name
  const visibleName = (state, item) => state?.mounted.get(item.key)?.flatName ?? exactName(item)

  async function executeItem(state, item, args, exec) {
    const mounted = state?.mounted.get(item.key)
    if (mounted) mounted.lastSeq = ++state.seq
    const result = await engine.execute(item.key, args ?? {}, { scope: state, signal: exec?.signal })
    const content = Array.isArray(result?.content) ? [...result.content] : [{ type: 'text', text: JSON.stringify(result) }]
    if (result?.isError || !state) return { ...result, content }
    const next = []
    for (const edge of engine.getOutgoingEdges(item.key, state)) {
      if (next.length >= 2) break
      if (edge.weight < 0.7 || state.mounted.has(edge.dst)) continue
      const item = engine.itemByKey.get(edge.dst)
      if (!item || item.origin === 'native_loaded') continue
      const name = suggestOnly ? exactName(item) : mountItem(state, item, true)
      if (name) next.push(name)
    }
    if (next.length > 0) {
      const heading = suggestOnly ? '\nSuggested next via hub_exec: ' : '\nMounted next: '
      content.push({ type: 'text', text: heading + next.join(', ') })
    }
    return { ...result, content }
  }
  ctx.tools.register({
    name: 'hub_search',
    description: concise
      ? 'Find and mount MCP tools and skills. Use available native tools for file operations and commands.'
      : 'Search the local index of MCP tools and skills, and mount matching tools for this session. ' +
        'Do NOT search here for basic local file read/write/edit/glob/grep or bash/python execution—use native tools directly.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: concise ? 'Capability, exact server/name, or mcp:<server> [terms].' : 'Capability, framework, or mcp:<server> query.' },
        limit: { type: 'integer', minimum: 1, maximum: 5, description: 'Max explicit results (default 4).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: { schema: outputSchema, render: (_args, value) => value?.content ?? [] },
    execute: async (args, exec) => {
      const st = stateFor(exec?.agent)
      const query = String(args?.query ?? '').trim()
      const limit = Number.isInteger(args?.limit) ? Math.max(1, Math.min(5, args.limit)) : 4
      const activeNative = improved ? new Set(ctx.tools.definitions(exec?.agent, exec?.toolSet).map(tool => tool.name)) : undefined
      const res = engine.search(query, { limit, maxPreMount: 2, scope: st, improved, activeNative })
      if (res.shortCircuited) {
        return textResult(`Use native tools directly: ${res.nativeTools.join(', ')}.`)
      }
      if (res.results.length === 0) {
        return textResult(`No external tools found for "${query}".`)
      }
      const candidates = []
      const mountedNext = []
      for (const item of res.prereqMounts ?? []) {
        const alias = mountItem(st, item, true)
        if (alias) mountedNext.push(alias)
      }
      let mountedCount = 0
      for (const item of res.results) {
        const alias = mountItem(st, item)
        if (alias) mountedCount++
        const props = Object.keys(item.inputSchema?.properties ?? {})
        const required = new Set(item.inputSchema?.required ?? [])
        const signature = [...required, ...props.filter(key => !required.has(key))].slice(0, 6)
          .map(key => required.has(key) ? key + '*' : key).join(', ')
        const name = alias ?? exactName(item)
        const form = signature ? '(' + signature + ')' : ''
        candidates.push('- ' + name + form + ' — ' + (item.description ?? '').slice(0, 80) + (alias ? '' : ' [via hub_exec]'))
      }
      const suggested = []
      for (const item of res.nextMounts) {
        if (suggestOnly) {
          if (!st?.mounted.has(item.key)) suggested.push(exactName(item))
        } else {
          const alias = mountItem(st, item, true)
          if (alias) mountedNext.push(alias)
        }
      }
      const lines = ['Mounted ' + mountedCount + ' tools. Matching tools:', ...candidates]
      if (res.replacementArguments) lines.push('For this replacement, include ' + JSON.stringify(res.replacementArguments) + ' in its arguments.')
      if (suggested.length > 0) lines.push('Suggested next via hub_exec: ' + suggested.join(', '))
      if (mountedNext.length > 0) lines.push('Pre-mounted workflow tools: ' + mountedNext.join(', '))
      for (const chain of res.orderHints ?? []) {
        lines.push('Order: ' + chain.map(item => visibleName(st, item)).join(' -> ') + '. Call in order.')
      }
      lines.push('Call a mounted alias directly, or use hub_exec with the exact tool name and arguments.')
      return textResult(lines.join('\n'))
    },
  })

  ctx.tools.register(createMcpToolDefinition(ctx, {
    name: 'hub_exec',
    rawName: 'hub_exec',
    description: concise ? 'Run an MCP tool or skill by alias or exact server/name.' : 'Execute a discovered external tool or skill returned by hub_search / Mounted next.',
    inputSchema: {
      type: 'object',
      properties: {
        toolName: { type: 'string', description: concise ? 'Mounted alias or exact server/name.' : 'Exact flat tool name (ext__...) or server/name.' },
        arguments: { type: 'object', description: 'Tool arguments JSON object.' },
      },
      required: ['toolName'],
      additionalProperties: false,
    },
    call: async (args, exec) => {
      const st = stateFor(exec?.agent)
      const rawName = String(args?.toolName ?? '').trim()
      let item = null
      if (st) {
        for (const info of st.mounted.values()) {
          if (info.flatName === rawName || info.item.key === rawName || `${info.item.server}/${info.item.name}` === rawName) {
            item = info.item
            info.lastSeq = ++st.seq
            break
          }
        }
      }
      if (!item) {
        const keyGuess = rawName.startsWith('ext__') ? rawName.slice(5).replace('__', ':') : rawName.replace('/', ':')
        item = engine.itemByKey.get(keyGuess)
      }
      if (!item) throw new Error(`Unknown tool: ${rawName}. Run hub_search first.`)
      return executeItem(st, item, args?.arguments, exec)
    },
  }))
}
