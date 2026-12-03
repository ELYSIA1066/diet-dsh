import { setTimeout as delay } from 'node:timers/promises'

const terminal = new Set(['response.completed', 'response.failed', 'response.incomplete'])

/** Relays complete events from one background generation, resuming its cursor after transport loss. */
export async function* resumeResponseEvents(first, { resume, signal, onResume }) {
  let response = first
  let id
  let cursor
  let lastError
  for (let attempt = 0; attempt <= 3; attempt++) {
    signal.throwIfAborted()
    if (attempt) {
      if (!id || !Number.isSafeInteger(cursor)) break
      onResume?.(attempt)
      await delay(attempt * 300, undefined, { signal })
      try {
        response = await resume(id, cursor)
        if (!response.ok) {
          await response.body?.cancel()
          lastError = new Error('Background resume HTTP ' + response.status)
          continue
        }
      } catch (error) {
        lastError = error
        continue
      }
    }
    const decoder = new TextDecoder()
    let buffer = ''
    let lines = []
    try {
      if (!response.body) throw new Error('Response stream has no body')
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true })
        if (buffer.length > 8_000_000) throw new Error('Response event exceeds the sampler frame limit')
        const parts = buffer.split('\n')
        buffer = parts.pop()
        for (const raw of parts) {
          const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
          if (line.startsWith('data:')) {
            lines.push(line.slice(5).trimStart())
            continue
          }
          if (line || !lines.length) continue
          const data = lines.join('\n')
          lines = []
          if (data === '[DONE]') continue
          const event = JSON.parse(data)
          if (event.type === 'keepalive') continue
          if (event.response?.id && /^resp_[A-Za-z0-9_-]+$/.test(event.response.id)) {
            if (id && event.response.id !== id) throw new Error('Background resume returned a different response')
            id = event.response.id
          }
          const seq = event.sequence_number
          if (Number.isSafeInteger(seq)) {
            if (cursor !== undefined && seq <= cursor) continue
            cursor = seq
          } else if (attempt) throw new Error('Resumed event lacks its sequence number')
          yield Buffer.from('data: ' + JSON.stringify(event) + '\n\n')
          if (terminal.has(event.type)) return
        }
      }
      lastError = new Error('Background response stream closed before its terminal event')
    } catch (error) {
      lastError = error
    }
  }
  throw lastError ?? new Error('Background response ended without a recoverable cursor')
}
