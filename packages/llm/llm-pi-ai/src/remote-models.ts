/**
 * Live remote `/models` discovery for `PiAiAdapter`.
 * Fetches serviceable chat models from the configured provider endpoint,
 * preserves installed catalog metadata for known IDs, and synthesizes
 * descriptors from the nearest family template for newly released IDs.
 *
 * @module dsh-llm-pi-ai/remote-models
 */

import type { Api, Model } from '@earendil-works/pi-ai'

const NON_CHAT_RE = new RegExp(
  '(?:^|/|-)(?:embedding|tts|whisper|dall-e|moderation|realtime|audio|transcribe|image|babbage|davinci|sora|omni-moderation|nano-banana|lyria|imagen|veo)',
  'i',
)

/**
 * Select IDs suitable for the chat model picker.
 * @param id - remote catalog entry.
 * @returns whether the entry can be offered as a chat model.
 */
export function isChatCandidate(id: string): boolean {
  return id.length > 0 && !NON_CHAT_RE.test(id)
}

function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname
    return host === '127.0.0.1' || host === 'localhost' || host === '::1'
  } catch {
    return false
  }
}

function pickTemplate(catalog: readonly Model<Api>[], id: string): Model<Api> | undefined {
  const familyPrefix = id.split('-').slice(0, 2).join('-')
  return catalog.find(m => m.id.startsWith(familyPrefix) && m.reasoning)
    ?? catalog.find(m => m.reasoning)
    ?? catalog[0]
}

/**
 * Fetch remote model IDs for one provider route.
 * Returns `undefined` when remote discovery is skipped, unsupported, or fails,
 * allowing callers to fall back cleanly to the static catalog.
 * @param provider - configured route name.
 * @param baseUrl - resolved API endpoint for this profile.
 * @param api - wire protocol used to select authentication and response fields.
 * @param apiKey - credential resolved for the same profile.
 * @param catalog - installed descriptors used for known IDs and family templates.
 * @returns descriptors from this response, or undefined when discovery is unavailable.
 */
export async function fetchRemoteModels(
  provider: string,
  baseUrl: string | undefined,
  api: Api | undefined,
  apiKey: string | undefined,
  catalog: readonly Model<Api>[],
): Promise<Model<Api>[] | undefined> {
  if (process.env.DSH_REMOTE_MODELS === '0' || !baseUrl || !apiKey) return undefined
  if (process.env.VITEST === 'true' && !isLoopbackUrl(baseUrl)) return undefined

  const cleanBase = baseUrl.replace(/\/+$/, '')
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, 5000)

  try {
    let url = `${cleanBase}/models`
    const headers: Record<string, string> = {}

    if (provider === 'google' || api === 'google-generative-ai') {
      url = `${cleanBase}/models?key=${encodeURIComponent(apiKey)}`
    } else if (provider === 'anthropic' || api === 'anthropic-messages') {
      headers['x-api-key'] = apiKey
      headers['anthropic-version'] = '2023-06-01'
    } else {
      headers['authorization'] = `Bearer ${apiKey}`
    }

    const res = await fetch(url, { method: 'GET', headers, signal: controller.signal })
    if (!res.ok) return undefined
    const body = await res.json() as {
      data?: Array<{ id?: string; display_name?: string } | null>
      models?: Array<{ name?: string; displayName?: string } | null>
    }

    const rawEntries: Array<{ id: string; name?: string | undefined }> = []
    if (Array.isArray(body.data)) {
      for (const item of body.data) {
        if (typeof item?.id === 'string') rawEntries.push({ id: item.id, name: item.display_name })
      }
    } else if (Array.isArray(body.models)) {
      for (const item of body.models) {
        if (typeof item?.name === 'string') {
          rawEntries.push({ id: item.name.replace(/^models\//, ''), name: item.displayName })
        }
      }
    }

    if (rawEntries.length === 0) return undefined

    const byId = new Map(catalog.map(m => [m.id, m]))
    const result: Model<Api>[] = []
    const seen = new Set<string>()
    for (const entry of rawEntries) {
      if (seen.has(entry.id) || !isChatCandidate(entry.id)) continue
      seen.add(entry.id)
      const known = byId.get(entry.id)
      if (known) {
        result.push(known)
        continue
      }
      const tpl = pickTemplate(catalog, entry.id)
      if (tpl) {
        result.push({
          ...tpl,
          id: entry.id,
          name: entry.name ?? entry.id,
        })
      }
    }
    return result.length > 0 ? result : undefined
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}
