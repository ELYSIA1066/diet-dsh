import { asyncMockServer } from './mock-server.ts'
import { once } from 'node:events'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { PiAiAdapter } from '../src/adapter.ts'
import { resolveProfiles } from '../src/config.ts'
import { IncrementalResponseTracker } from '../src/incremental.ts'
import { memoryAuth } from './auth-double.ts'

describe('IncrementalResponseTracker (M2 compaction / prune)', () => {
  const meta = { modelId: 'gpt-6-luna', baseUrl: 'https://api.openai.com', reasoning: 'medium' }
  const tools = [{ type: 'function', name: 'glob', parameters: {} }]

  it('sends full store:true on turn 1, previous_response_id + delta on turn 2, and resets on compaction/prune', () => {
    const tracker = new IncrementalResponseTracker()

    const t1 = tracker.preparePayload('sess-1', {
      tools,
      instructions: 'sys',
      input: [{ role: 'user', content: 'hi' }],
    }, meta)
    expect(t1.payload.store).toBe(true)
    expect(t1.payload.previous_response_id).toBeUndefined()
    expect(t1.pending.usedPreviousResponseId).toBe(false)
    tracker.commitResponse(t1.pending, 'resp_1')

    const t2 = tracker.preparePayload('sess-1', {
      tools,
      instructions: 'sys',
      input: [
        { role: 'user', content: 'hi' },
        { type: 'function_call', call_id: 'c1', name: 'glob', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c1', output: 'a.py' },
      ],
    }, meta)
    expect(t2.payload.store).toBe(true)
    expect(t2.payload.previous_response_id).toBe('resp_1')
    expect(t2.pending.usedPreviousResponseId).toBe(true)
    expect(t2.payload.input).toEqual([{ type: 'function_call_output', call_id: 'c1', output: 'a.py' }])
    tracker.commitResponse(t2.pending, 'resp_2')

    // Compaction / prune replaces earlier history -> must drop previous_response_id
    const t3 = tracker.preparePayload('sess-1', {
      tools,
      instructions: 'sys',
      input: [
        { role: 'user', content: 'compacted summary' },
        { type: 'function_call_output', call_id: 'c2', output: 'b.py' },
      ],
    }, meta)
    expect(t3.payload.store).toBe(true)
    expect(t3.payload.previous_response_id).toBeUndefined()
    expect(t3.pending.usedPreviousResponseId).toBe(false)
    expect((t3.payload.input as unknown[]).length).toBe(2)
    tracker.commitResponse(t3.pending, 'resp_3')

    // Next turn after compaction resumes incremental with resp_3
    const t4 = tracker.preparePayload('sess-1', {
      tools,
      instructions: 'sys',
      input: [
        { role: 'user', content: 'compacted summary' },
        { type: 'function_call_output', call_id: 'c2', output: 'b.py' },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
        { role: 'user', content: 'next' },
      ],
    }, meta)
    expect(t4.payload.previous_response_id).toBe('resp_3')
    expect(t4.payload.input).toEqual([{ role: 'user', content: 'next' }])
  })
})

describe('PiAiAdapter M1: 404 transparent fallback over real OpenAI Responses SSE', () => {
  it('retries with full context on 404 previous_response_not_found and resumes incremental on turn 3', async () => {
    const received: Array<{ previous_response_id?: string | undefined; inputLen: number; authorization?: string | undefined }> = []
    let respSeq = 0
    let injected404 = false
    let credential = 'first-fixture-key'
    let rotateOnFallback = false

    const server = asyncMockServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        previous_response_id?: string
        input?: unknown[]
        store?: boolean
      }
      received.push({
        previous_response_id: body.previous_response_id,
        inputLen: Array.isArray(body.input) ? body.input.length : 0,
        authorization: req.headers.authorization,
      })

      if (JSON.stringify(body.input).includes('unrelated-invalid-argument')) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Invalid tool schema', code: 'invalid_request_error' } }))
        return
      }

      // Inject 404 once on the first incremental request
      if ((body.previous_response_id === 'resp_mock_1' && !injected404) || rotateOnFallback) {
        injected404 = true
        if (rotateOnFallback) {
          rotateOnFallback = false
          credential = 'second-fixture-key'
        }
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'previous_response_not_found', code: 'previous_response_not_found' } }))
        return
      }

      const id = `resp_mock_${++respSeq}`
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const events = [
        { type: 'response.created', response: { id, status: 'in_progress' } },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } },
        { type: 'response.content_part.added', item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: `reply_${respSeq}` },
        { type: 'response.content_part.done', item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: `reply_${respSeq}`, annotations: [] } },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: `reply_${respSeq}`, annotations: [] }] } },
        {
          type: 'response.completed',
          response: {
            id,
            status: 'completed',
            output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: `reply_${respSeq}`, annotations: [] }] }],
            usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
          },
        },
      ]
      for (const ev of events) {
        res.write(`data: ${JSON.stringify(ev)}\n\n`)
      }
      res.end()
    })

    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address() as { port: number }
    const baseURL = `http://127.0.0.1:${addr.port}/v1`

    const adapter = new PiAiAdapter({
      profiles: () => resolveProfiles({ openai: { apiKeyEnv: 'PI_TEST_KEY', baseURL } }),
      resolveApiKey: () => Promise.resolve(credential),
      auth: memoryAuth(),
    })
    const sessionId = brandString<SessionId>('m1-sess')

    async function collect(messages: GenerateOptions['messages']) {
      const out: string[] = []
      let finishReason: string | undefined
      for await (const chunk of adapter.stream({
        provider: 'openai',
        model: 'gpt-6-luna',
        sessionId,
        system: 'You are helpful.',
        messages,
      })) {
        if (chunk.type === 'text-delta') out.push(chunk.text)
        if (chunk.type === 'finish') finishReason = chunk.reason.kind
      }
      return { text: out.join(''), finishReason }
    }

    const msgUser = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    const msgAssistant = (text: string) => createAssistantMessage({ source: { provider: 'openai', model: 'gpt-6-luna' }, content: [{ type: 'text', text }] })

    try {
      // Turn 1: full context -> resp_mock_1
      const r1 = await collect([msgUser('hello')])
      expect(r1).toEqual({ text: 'reply_1', finishReason: 'stop' })

      // Turn 2: sends previous_response_id=resp_mock_1 -> gets 404 -> transparently retries full -> resp_mock_2
      const r2 = await collect([msgUser('hello'), msgAssistant('reply_1'), msgUser('turn2')])
      expect(r2).toEqual({ text: 'reply_2', finishReason: 'stop' })

      // Turn 3: resumes incremental with resp_mock_2!
      const r3 = await collect([msgUser('hello'), msgAssistant('reply_1'), msgUser('turn2'), msgAssistant('reply_2'), msgUser('turn3')])
      expect(r3).toEqual({ text: 'reply_3', finishReason: 'stop' })

      expect(received).toHaveLength(4)
      expect(received[0]?.previous_response_id).toBeUndefined()
      expect(received[1]?.previous_response_id).toBe('resp_mock_1') // failed 404
      expect(received[2]?.previous_response_id).toBeUndefined()   // transparent full retry
      expect(received[3]?.previous_response_id).toBe('resp_mock_2') // resumed incremental
      expect(received[3]?.inputLen).toBe(1)                         // only 'turn3' delta

      const bad = await collect([msgUser('hello'), msgAssistant('reply_1'), msgUser('turn2'),
        msgAssistant('reply_2'), msgUser('turn3'), msgAssistant('reply_3'), msgUser('unrelated-invalid-argument')])
      expect(bad.finishReason).toBe('error')
      expect(received).toHaveLength(5)
      expect(received[4]?.previous_response_id).toBe('resp_mock_3')

      const history = [msgUser('hello'), msgAssistant('reply_1'), msgUser('turn2'),
        msgAssistant('reply_2'), msgUser('turn3'), msgAssistant('reply_3'), msgUser('finish first call')]
      rotateOnFallback = true
      expect((await collect(history)).finishReason).toBe('stop')
      expect(received.slice(5)).toEqual([
        { authorization: 'Bearer first-fixture-key', previous_response_id: 'resp_mock_3', inputLen: 1 },
        { authorization: 'Bearer first-fixture-key', previous_response_id: undefined, inputLen: 8 },
      ])

      const afterChange = [...history, msgAssistant('reply_4'), msgUser('use the new credential')]
      expect((await collect(afterChange)).finishReason).toBe('stop')
      expect((await collect([...afterChange, msgAssistant('reply_5'), msgUser('continue')])).finishReason).toBe('stop')
      expect(received).toHaveLength(9)
      expect(received[7]).toMatchObject({ authorization: 'Bearer second-fixture-key', previous_response_id: undefined })
      expect(received[7]?.inputLen).toBeGreaterThan(1)
      expect(received[8]).toEqual({ authorization: 'Bearer second-fixture-key', previous_response_id: 'resp_mock_5', inputLen: 1 })
    } finally {
      server.close()
    }
  })
})
