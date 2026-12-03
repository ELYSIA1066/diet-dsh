import { isCompactCheckpointSource } from '../packages/compaction/compaction/lib/index.js'

export const name = 'session-memory-path'
export const inject = ['systemPrompt', 'sessionPersistence', 'tools']

export function apply(ctx) {
  const paths = new WeakMap()
  ctx.systemPrompt.context({
    name,
    order: ctx.systemPrompt.getContextOrder('WORKING_DIRECTORY') + 1,
    required: true,
    interpolate: false,
    text: ({ session, scope }) => {
      const path = session && paths.get(session)
      if (!path || !ctx.tools.get('read', scope)) return ''
      const lookup = ctx.tools.get('grep', scope) ? 'Find the relevant lines with grep, then use read with offset and limit.' :
        'Use read with offset and limit to inspect a small range.'
      return 'Your session history file is ' + JSON.stringify(path) + '. When a detail from earlier in this session is missing, ' +
        'look it up locally. ' + lookup + ' Use later user corrections when values conflict.'
    },
  })

  ctx.on('system-prompt/assemble', async (_assembly, { session, scope, signal }, next) => {
    if (session?.surface.replaceGeneration && !paths.has(session) && ctx.tools.get('read', scope)) {
      const compacted = session.surface.nodes.some(seq => {
        const event = session.eventAt(seq)
        return event?.type === 'user/message' && isCompactCheckpointSource(event.data.source)
      })
      if (compacted) {
        try {
          const location = (await ctx.sessionPersistence.stat(session.id, { signal }))?.location
          if (location?.kind === 'jsonl' && location.path.endsWith('.jsonl')) paths.set(session, location.path)
        } catch (error) {
          signal?.throwIfAborted()
          ctx.logger.warn('Session history location unavailable: ' + (error instanceof Error ? error.name : 'unknown error'))
        }
      }
    }
    return next()
  })
}
