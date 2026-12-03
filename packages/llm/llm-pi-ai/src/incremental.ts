/**
 * Segmented `previous_response_id` incremental transport for OpenAI Responses API.
 *
 * Maintains a per-session segment pointer `(lastResponseId, sentInputCount, sentInputHash, baseHash)`.
 * Whenever the current request is a strict tail-append over the previous segment with an unchanged
 * frozen prefix (`tools[]`, `instructions`, model/route/credential/reasoning), only the new delta items are
 * uploaded alongside `previous_response_id` and `store: true`. Any compaction, history pruning,
 * edit/rollback, or prefix change resets the segment and sends a clean full context.
 *
 * @module dsh-llm-pi-ai/incremental
 */

import { createHash } from 'node:crypto'

/** Server response and input prefix accepted for one session. */
export interface IncrementalSegment {
  lastResponseId: string
  sentInputCount: number
  sentInputHash: string
  baseHash: string
}

/** Full input measurements held until the provider returns a response ID. */
export interface PendingIncrementalTurn {
  sessionId: string
  fullInputCount: number
  fullInputHash: string
  baseHash: string
  usedPreviousResponseId: boolean
}

function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function isServerProducedItem(item: unknown): boolean {
  if (!item || typeof item !== 'object') return false
  const rec = item as Record<string, unknown>
  if (rec.type === 'reasoning' || rec.type === 'function_call') return true
  if (rec.type === 'message' && rec.role === 'assistant') return true
  if (rec.role === 'assistant') return true
  return false
}

/** In-memory per-session segment store for `previous_response_id` delta transport. */
export class IncrementalResponseTracker {
  private segments = new Map<string, IncrementalSegment>()

  /**
   * Transform an `openai-responses` payload into an incremental delta when safe,
   * or a full `store: true` segment-start payload otherwise.
   * @param sessionId - owning session.
   * @param params - complete SDK request, including projected tools and history.
   * @param baseMeta - model, endpoint, request route fingerprint, and reasoning settings for this segment.
   * @returns the request to transmit and the input prefix to commit on completion.
   */
  preparePayload(
    sessionId: string,
    params: Record<string, unknown>,
    baseMeta: { modelId: string; baseUrl?: string | undefined; reasoning?: string | undefined; routeHash?: string | undefined },
  ): { payload: Record<string, unknown>; pending: PendingIncrementalTurn } {
    const input = Array.isArray(params.input) ? params.input : []
    const baseHash = sha256({
      tools: params.tools ?? [],
      instructions: params.instructions ?? '',
      ...baseMeta,
    })
    const fullInputCount = input.length
    const fullInputHash = sha256(input)

    const seg = this.segments.get(sessionId)
    if (
      seg
      && seg.baseHash === baseHash
      && input.length > seg.sentInputCount
      && sha256(input.slice(0, seg.sentInputCount)) === seg.sentInputHash
    ) {
      // Skip the assistant/reasoning/function_call items already persisted on the server under lastResponseId
      let deltaStart = seg.sentInputCount
      while (deltaStart < input.length && isServerProducedItem(input[deltaStart])) {
        deltaStart++
      }
      if (deltaStart < input.length) {
        return {
          payload: {
            ...params,
            store: true,
            previous_response_id: seg.lastResponseId,
            input: input.slice(deltaStart),
          },
          pending: {
            sessionId,
            fullInputCount,
            fullInputHash,
            baseHash,
            usedPreviousResponseId: true,
          },
        }
      }
    }

    // Start a fresh segment (full context upload with store: true)
    this.segments.delete(sessionId)
    return {
      payload: {
        ...params,
        store: true,
      },
      pending: {
        sessionId,
        fullInputCount,
        fullInputHash,
        baseHash,
        usedPreviousResponseId: false,
      },
    }
  }

  /**
   * Commit the server response for the next incremental request.
   * @param pending - preparation belonging to the completed request.
   * @param responseId - provider response ID, if supplied.
   */
  commitResponse(pending: PendingIncrementalTurn, responseId: string | undefined): void {
    if (!responseId) return
    this.segments.set(pending.sessionId, {
      lastResponseId: responseId,
      sentInputCount: pending.fullInputCount,
      sentInputHash: pending.fullInputHash,
      baseHash: pending.baseHash,
    })
  }

  /**
   * Clear a segment whose previous response ID the provider rejected.
   * @param sessionId - owning session.
   */
  invalidate(sessionId: string): void {
    this.segments.delete(sessionId)
  }
}
