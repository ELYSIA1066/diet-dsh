/** Capture the desktop Host's own context estimate on the local sampler only. */
export const name = 'long-desktop-meter'

export function apply(ctx) {
  ctx.on('llm-pi-ai/request-headers', (request, _headers, next) => {
    const result = next()
    if (new URL(request.baseURL).origin !== process.env.DSH_LONG_SAMPLER_ORIGIN) return result
    const agents = ctx.get('agents')
    const meter = ctx.get('tokenMeter')
    const agent = (request.sessionId && agents?.get(request.sessionId)) || agents?.currentInitiator()
    if (agent && meter) {
      result.set('x-dsh-lab-estimated-tokens', String(meter.measure(agent.session).totalTokens))
      result.set('x-dsh-lab-session', String(agent.session.id))
    }
    if (typeof request.purpose === 'string') result.set('x-dsh-lab-purpose', request.purpose)
    return result
  })
}
