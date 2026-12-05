import { filterUnsupportedEffort, resolveTargetRoute, snapshotProviders } from '../delegate/resolver.js'

export async function resolveTasteModelRoute({ llm, chain = [], sessionRoute }) {
  if (llm?.stream) {
    if (!chain.length) {
      const { provider, model, reasoningEffort } = sessionRoute ?? {}
      if (provider && model) return { kind: 'inherited', provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
    } else {
      return filterUnsupportedEffort(llm, resolveTargetRoute({ chain }, await snapshotProviders(llm), true))
    }
  }
  return { kind: 'unavailable', reason: 'No taste sidecar route is available.' }
}

// Race the deadline, don't rely on adapters to observe cancellation or return
// promptly from iterator cleanup. The losing work must never apply results.
export async function withTasteDeadline(work, { timeoutMs = 30_000, signal } = {}) {
  if (signal?.aborted) return { kind: 'aborted' }
  const controller = new AbortController()
  let timer, onAbort
  const stopped = new Promise(resolve => {
    const stop = (kind, reason) => {
      resolve({ kind })
      controller.abort(reason)
    }
    onAbort = () => stop('aborted', signal.reason)
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => stop('timeout', new Error('Taste sidecar deadline.')), timeoutMs)
  })
  const run = Promise.resolve().then(() => work(controller.signal)).then(
    value => ({ kind: 'done', value }), error => ({ kind: 'model_error', failureCode: error?.code }),
  )
  try { return await Promise.race([stopped, run]) } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

const failure = (finishReason, failureCode) => ({ text: '', finishReason, failureCode, inputTokens: undefined, outputTokens: undefined })

export async function streamTasteSidecar({ llm, route, pack, maxOutputTokens, timeoutMs, signal }) {
  if (signal?.aborted) return failure('aborted')
  if (route?.kind === 'unavailable' || !route?.provider || !route?.model || !llm?.stream) return failure('route_unavailable')
  const result = await withTasteDeadline(async requestSignal => {
    const stream = llm.stream({
      provider: route.provider, model: route.model,
      ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
      system: pack.system, messages: pack.messages.map(({ role, content }) => ({
        role, content: typeof content === 'string' ? [{ type: 'text', text: content }] : content,
      })), maxTokens: maxOutputTokens, signal: requestSignal,
    })
    // Bound the raw text even if an adapter ignores maxTokens.
    const maxChars = Math.min(65_536, Math.max(1024, (maxOutputTokens ?? 1024) * 16))
    let text = '', inputTokens, outputTokens
    for await (const chunk of stream) {
      if (requestSignal.aborted) return failure('aborted')
      if (chunk.type === 'text-delta') {
        if (text.length + chunk.text.length > maxChars) return failure('max-tokens')
        text += chunk.text
      } else if (chunk.type === 'usage') {
        inputTokens = chunk.usage?.inputTokens ?? inputTokens
        outputTokens = chunk.usage?.outputTokens ?? outputTokens
      } else if (chunk.type === 'finish') {
        return { text, finishReason: chunk.reason?.kind ?? 'model_error', failureCode: chunk.reason?.failure?.code, inputTokens, outputTokens }
      }
    }
    return failure('model_error')
  }, { timeoutMs, signal })
  return result.kind === 'done' ? result.value : failure(result.kind, result.failureCode)
}
