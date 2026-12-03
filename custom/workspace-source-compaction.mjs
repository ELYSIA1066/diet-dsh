import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import BasicCompactionEngine from '../packages/compaction/compaction-basic/lib/index.js'

const opening = '<workspace-sources>\nLocations from earlier file reads.\n'
const closing = '\n</workspace-sources>'
const maxEntries = 12
// A byte ceiling also bounds token count for the experiment's byte-level tokenizer.
const maxBytes = 250
const safeRelative = /^[\w.@+-]+(?:\/[\w.@+-]+)*$/u

function workspaceRelative(root, reported) {
  const candidate = resolve(root, reported)
  const parts = relative(root, candidate).split(sep)
  if (!parts.length || !parts.every(part => part !== '..' && part !== '.')) return undefined
  const name = parts.join('/')
  return !isAbsolute(name) && safeRelative.test(name) ? name : undefined
}

function readLocation(root, message) {
  const [block] = message.content
  if (message.isError || message.content.length !== 1 || block?.type !== 'text') return undefined
  const envelope = /^<path>([^\r\n]+)<\/path>\n<type>file<\/type>\n<content>\n([\s\S]+)\n<\/content>$/u.exec(block.text)
  if (!envelope) return undefined
  const path = workspaceRelative(root, envelope[1])
  if (!path) return undefined
  const lines = [...envelope[2].matchAll(/^(\d+): /gmu)]
  if (!lines.length) return undefined
  const start = Number(lines[0][1])
  const end = Number(lines.at(-1)[1])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end - start + 1 !== lines.length) return undefined
  return { path, start, end }
}

function reachable(root, path) {
  try {
    return workspaceRelative(root, realpathSync.native(resolve(root, path))) !== undefined
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)) return false
    throw error
  }
}

/** Render only source locations from successful native read results in the compacted span. */
export function workspaceSources(messages, cwd) {
  if (!cwd) return ''
  const pendingReads = new Set()
  const locations = new Map()
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'tool-call' && block.name === 'read') pendingReads.add(block.id)
      }
    }
    if (message.role !== 'tool' || !pendingReads.delete(message.toolCallId)) continue
    const location = readLocation(cwd, message)
    if (!location) continue
    const ranges = locations.get(location.path) ?? []
    ranges.push(location)
    locations.set(location.path, ranges)
  }
  const merged = []
  for (const spans of locations.values()) {
    let last
    for (const span of spans.sort((a, b) => a.start - b.start || a.end - b.end)) {
      if (last && span.start <= last.end + 1) last.end = Math.max(last.end, span.end)
      else {
        last = { ...span }
        merged.push(last)
      }
    }
  }
  const entries = []
  let size = Buffer.byteLength(opening + closing)
  for (const { path, start, end } of merged.sort((a, b) => (a.end - a.start) - (b.end - b.start))) {
    const entry = `${path}:${start}-${end}`
    const bytes = Buffer.byteLength(entry) + Number(entries.length > 0)
    if (size + bytes > maxBytes || !reachable(cwd, path)) continue
    entries.push(entry)
    size += bytes
    if (entries.length === maxEntries) break
  }
  return entries.length ? opening + entries.join('\n') + closing : ''
}

/** Keep the normal summarizer request and add the source appendix only to its persisted output. */
export default class WorkspaceSourceCompaction extends BasicCompactionEngine {
  async summarize(input, agent, signal) {
    const result = await super.summarize(input, agent, signal)
    const sources = workspaceSources(input.messages, agent.session.header.cwd)
    return sources ? { ...result, summary: [...result.summary, { type: 'text', text: sources }] } : result
  }
}
