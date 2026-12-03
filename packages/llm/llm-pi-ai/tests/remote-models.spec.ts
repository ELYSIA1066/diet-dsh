import { createServer } from 'node:http'
import { once } from 'node:events'
import { describe, expect, it } from 'vitest'
import { PiAiAdapter } from '../src/adapter.ts'
import { resolveProfiles } from '../src/config.ts'
import { asyncMockServer } from './mock-server.ts'
import { memoryAuth } from './auth-double.ts'

describe('PiAiAdapter live remote /models discovery', () => {
  it('fetches live /v1/models, filters non-chat entries, and resolves newly discovered IDs', async () => {
    let requests = 0
    const server = createServer((req, res) => {
      if (req.url === '/v1/models' && req.headers.authorization === 'Bearer live-key') {
        requests++
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          data: [
            { id: 'gpt-6.2-sol' },
            { id: 'gpt-6-astra' },
            { id: 'fixture-live-only' },
            { id: 'text-embedding-3-large' },
          ],
        }))
        return
      }
      res.writeHead(404).end()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address() as { port: number }
    const baseURL = `http://127.0.0.1:${addr.port}/v1`

    try {
      const adapter = new PiAiAdapter({
        profiles: () => resolveProfiles({ openai: { apiKeyEnv: 'OPENAI_API_KEY', baseURL } }),
        resolveApiKey: () => Promise.resolve('live-key'),
        auth: memoryAuth(),
      })

      const listed = await adapter.listModels('openai')
      expect(listed.map(m => m.id)).toEqual(['gpt-6.2-sol', 'gpt-6-astra', 'fixture-live-only'])
      await expect(adapter.resolveModel('openai', 'fixture-live-only')).resolves.toMatchObject({ id: 'fixture-live-only' })
      expect(await adapter.listModels('openai')).toEqual(listed)
      expect(requests).toBe(1)

      const info = await adapter.resolveModel('openai', 'gpt-6.2-sol')
      expect(info.reasoning?.efforts.length).toBeGreaterThan(0)
    } finally {
      server.close()
    }
  })

  it('keeps list, lookup and concurrent discovery on their captured endpoint across A→B→A', async () => {
    const hits: string[] = []
    const paused = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const server = asyncMockServer(async (req, res) => {
      const endpoint = req.url?.split('/')[1] ?? ''
      hits.push(endpoint)
      if (endpoint === 'A' && hits.length === 1) {
        paused.resolve(undefined)
        await release.promise
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'fixture-' + endpoint }] }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address() as { port: number }
    const endpoint = (name: string) => resolveProfiles({ openai: { baseURL: `http://127.0.0.1:${address.port}/${name}` } })
    const a = endpoint('A'), b = endpoint('B')
    let active = a
    const adapter = new PiAiAdapter({ profiles: () => active, resolveApiKey: async () => 'fixture', auth: memoryAuth() })
    const ids = async () => (await adapter.listModels('openai')).map(item => item.id)
    const lookup = (id: string) => adapter.resolveModel('openai', 'fixture-' + id)
    try {
      const oldList = ids()
      await paused.promise
      active = b
      await expect(lookup('A')).rejects.toMatchObject({ code: 'UNKNOWN_MODEL' })
      expect(await Promise.all([ids(), ids()])).toEqual([['fixture-B'], ['fixture-B']])
      release.resolve(undefined)
      expect(await oldList).toEqual(['fixture-A'])
      await expect(lookup('A')).rejects.toMatchObject({ code: 'UNKNOWN_MODEL' })
      const captured = lookup('B')
      active = a
      await expect(captured).resolves.toMatchObject({ id: 'fixture-B' })
      await expect(lookup('B')).rejects.toMatchObject({ code: 'UNKNOWN_MODEL' })
      expect(await ids()).toEqual(['fixture-A'])
      expect(await ids()).toEqual(['fixture-A'])
      await expect(lookup('A')).resolves.toMatchObject({ id: 'fixture-A' })
      expect(hits).toEqual(['A', 'B', 'A'])
    } finally {
      release.resolve(undefined)
      server.close()
    }
  })

  it('discards a late credential lookup and prevents generation with another credential’s discovered model', async () => {
    const paused = Promise.withResolvers<string>()
    let account = 'old'
    let delayed = false
    let generations = 0
    const server = createServer((req, res) => {
      if (req.method !== 'GET') generations++
      const key = req.headers.authorization?.slice('Bearer '.length) ?? 'anonymous'
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'private-' + key }] }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address() as { port: number }
    const profiles = resolveProfiles({ openai: { baseURL: `http://127.0.0.1:${address.port}` } })
    const adapter = new PiAiAdapter({ profiles: () => profiles, auth: memoryAuth(),
      resolveApiKey: () => delayed ? paused.promise : Promise.resolve(account) })
    try {
      await adapter.listModels('openai')
      const prepared = await adapter.prepareCall('openai', 'private-old')
      delayed = true
      const late = adapter.listModels('openai')
      delayed = false
      account = 'new'
      const attempt = prepared.stream({ provider: 'openai', model: 'private-old', messages: [] })[Symbol.asyncIterator]()
      await expect(attempt.next()).rejects.toMatchObject({ code: 'UNKNOWN_MODEL' })
      expect((await adapter.listModels('openai')).map(item => item.id)).toEqual(['private-new'])
      paused.resolve('old')
      expect((await late).map(item => item.id)).toEqual(['private-old'])
      await expect(adapter.resolveModel('openai', 'private-old')).rejects.toMatchObject({ code: 'UNKNOWN_MODEL' })
      await expect(adapter.resolveModel('openai', 'private-new')).resolves.toMatchObject({ id: 'private-new' })
      expect(generations).toBe(0)
    } finally {
      paused.resolve('old')
      server.close()
    }
  })
})
