import { budget } from './budget.js'

// Semantic intent classifier: pluggable front-ends (llm sidecar / jev) behind
// one fail-open abstraction with timeout, per-session cache, and audit hooks.
// The regex mode builds no classifier at all (zero cost). Plain ESM, ctx-only.

class Unavailable extends Error {}

function bounded(value, max = 512) {
  return typeof value === 'string' && value.length > 0 && value.length <= max
}

export const CLASSIFIER_MODES = ['regex', 'llm', 'jev']
export const DEFAULT_CLASSIFIER_TIMEOUT_MS = 1500

/**
 * Create a classifier for the configured mode, or null for 'regex' / unknown
 * modes (callers then behave exactly like the regex-only gate).
 *
 * @param {object} deps
 * @param {'regex' | 'llm' | 'jev'} deps.mode
 * @param {object} deps.llm - ctx.llm (llm front-end)
 * @param {{ provider?: string, model?: string, reasoningEffort?: string }} [deps.routeOverride] - static classifierProvider/classifierModel snapshot
 * @param {() => { provider?: string, model?: string, reasoningEffort?: string }} [deps.resolveRouteOverride] - lazy resolver, evaluated per classification (wins over routeOverride); needed because rc.2 cordis activates providers only after the apply batch, so an apply-time settings read can never see the overlay
 * @param {number} [deps.timeoutMs]
 * @param {{ endpoint?: string, model?: string, apiKeyEnv?: string }} [deps.jev]
 */
export function createClassifier(deps) {
  const mode = deps.mode ?? 'regex'
  if (mode === 'regex' || !CLASSIFIER_MODES.includes(mode)) return null
  const timeoutMs = deps.timeoutMs ?? DEFAULT_CLASSIFIER_TIMEOUT_MS
  const cache = new WeakMap()

  /**
   * Classify one fresh user prompt to an intent id, or null (fail-open).
   * @param {string} promptText
   * @param {{ id: string, summary?: string, injection: object }[]} intents
   * @param {{ agent?: object, onAudit?: (event: { mode: string, hit: string | null, fallback?: string }) => void }} [context]
   */
  return async function classify(promptText, intents, context = {}) {
    if (context.signal?.aborted || context.limit?.signal.aborted || typeof promptText !== 'string' || promptText.length > 131072 ||
      !Array.isArray(intents) || !intents.length || intents.length > 32 || intents.some(i => typeof i?.id !== 'string' || i.id.length > 128 || summaryOf(i).length > 1024)) return null
    const session = context.agent?.session ?? context.agent
    const key = JSON.stringify([promptText, intents.map(i => [i.id, summaryOf(i)])])
    const prior = cache.get(session)
    if (prior?.has(key)) return prior.get(key)

    let hit = null
    let fallback
    const limit = context.limit ?? budget(timeoutMs, context.signal)
    try {
      const raw = await limit.wait(() => mode === 'jev'
        ? classifyViaJev(deps, promptText, intents, limit)
        : classifyViaLlm(deps, promptText, intents, context, limit))
      if (raw === null) {
        // classifier answered "no intent"
      } else if (intents.some((intent) => intent.id === raw)) {
        hit = raw
      } else {
        fallback = 'unknown-answer'
      }
    } catch (error) {
      fallback = limit.signal.aborted ? (limit.signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled')
        : error instanceof Unavailable ? error.message : 'error'
    } finally { if (!context.limit) limit.close() }

    // fail-open: any fallback resolves to no hit
    if (!fallback && session && key.length <= 32768) {
      const remember = () => {
        const entries = cache.get(session) ?? new Map()
        if (entries.size >= 16) entries.delete(entries.keys().next().value)
        entries.set(key, hit)
        cache.set(session, entries)
      }
      if (context.defer) context.defer(remember)
      else remember()
    }
    context.onAudit?.({ mode, hit, ...(fallback ? { fallback } : {}) })
    return hit
  }
}

// ---------------------------------------------------------------------------
// llm sidecar front-end
// ---------------------------------------------------------------------------

const CLASSIFY_SYSTEM = `You classify a user prompt into at most one workflow intent.

Reply with EXACTLY ONE token: either the id of the single intent the prompt is asking for, or \`none\` when no intent fits. No punctuation, no explanation, no quotes.

Intents:`

async function classifyViaLlm(deps, promptText, intents, context, limit) {
  const override = (typeof deps.resolveRouteOverride === 'function' ? deps.resolveRouteOverride() : deps.routeOverride) ?? {}
  const route = override.provider && override.model ? override : routeOf(context.agent)
  if (!bounded(route?.provider) || !bounded(route?.model)) throw new Unavailable('no classifier route')

  const catalog = intents.map((intent) => `- ${intent.id}: ${summaryOf(intent)}`).join('\n')
  const transport = new AbortController()
  const options = {
    provider: route.provider,
    model: route.model,
    system: `${CLASSIFY_SYSTEM}\n${catalog}`,
    messages: [{ role: 'user', content: [{ type: 'text', text: promptText.slice(0, 4000) }] }],
    maxTokens: 16,
    temperature: 0,
    signal: AbortSignal.any([limit.signal, transport.signal]),
  }

  let text = ''
  function invalid() {
    transport.abort()
    throw new Error('invalid stream')
  }
  let count = 0, finished = false
  for await (const chunk of deps.llm.stream(options)) {
    limit.remaining()
    if (++count > 256 || finished || chunk.type === 'error') invalid()
    if (chunk.type === 'text-delta') {
      if (typeof chunk.text !== 'string' || text.length + chunk.text.length > 4096) invalid()
      text += chunk.text
    }
    if (chunk.type === 'finish') {
      if (chunk.reason?.kind !== 'stop') invalid()
      finished = true
    }
  }
  if (!finished) invalid()
  return parseAnswer(text, intents)
}

/** The session's current route, when readable. */
function routeOf(agent) {
  try {
    const context = agent?.session?.requestContext?.()
    return context ? { provider: context.provider, model: context.model } : undefined
  } catch {
    return undefined
  }
}

/** One-line catalog description: explicit summary wins, else derived. */
function summaryOf(intent) {
  if (typeof intent.summary === 'string' && intent.summary.length > 0) return intent.summary
  if (intent.injection?.kind === 'skill-pointer') return `activate the ${intent.injection.skill} working mode`
  if (intent.injection?.kind === 'effort') return `answer with deeper reasoning (${intent.injection.reasoningEffort} effort)`
  return 'custom intent'
}

/** First token that names a table intent, 'none' → null; unknown → the raw token. */
function parseAnswer(text, intents) {
  const token = (text.trim().split(/\s+/)[0] ?? '').replace(/[."'`,;:]+/g, '')
  if (token === '' || token.toLowerCase() === 'none') return null
  if (intents.some((intent) => intent.id === token)) return token
  return token // unknown answer: caller records the fallback
}

// ---------------------------------------------------------------------------
// Jev decision-model front-end (experimental)
// ---------------------------------------------------------------------------

async function classifyViaJev(deps, promptText, intents, limit) {
  const jev = deps.jev ?? {}
  if (!bounded(jev.endpoint, 4096) || !bounded(jev.model ?? 'jev') || (jev.apiKeyEnv && !bounded(jev.apiKeyEnv, 256))) throw new Unavailable('jev.endpoint is not configured')
  const apiKey = jev.apiKeyEnv ? process.env[jev.apiKeyEnv] : undefined

  if (apiKey && !bounded(apiKey, 8192)) throw new Error('invalid key')
  const options = intents.map((intent) => intent.id)
  const response = await fetch(jev.endpoint, {
    method: 'POST', signal: limit.signal,
    headers: {
      'content-type': 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: jev.model ?? 'jev',
      // Decisions-API shape: pick one option or none. Implementation-time
      // verification point against the published Jev schema; any mismatch
      // must stay contained inside this adapter.
      question: promptText.slice(0, 4000),
      options,
      allow_none: true,
    }),
  })
  const reader = response.body?.getReader()
  const cancel = () => { void reader?.cancel().catch(() => {}) }
  limit.signal.addEventListener('abort', cancel, { once: true })
  try {
    limit.remaining()
    if (!response.ok || !reader) throw new Error('no response')
    const buffer = new Uint8Array(16384)
    let offset = 0
    for (let count = 0; count <= 256; count++) {
      const { done, value } = await reader.read()
      limit.remaining()
      if (done) break
      if (count === 256 || value.byteLength > buffer.length - offset) throw new Error('oversize')
      buffer.set(value, offset)
      offset += value.byteLength
    }
    const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset)))
    const answer = body?.option ?? body?.choice ?? body?.answer ?? null
    if (answer === null || answer === 'none') return null
    if (typeof answer !== 'string') throw new Error('invalid answer')
    return answer
  } catch (error) {
    if (limit.signal.aborted) cancel()
    else limit.cancel()
    throw error
  } finally { limit.signal.removeEventListener('abort', cancel) }
}
