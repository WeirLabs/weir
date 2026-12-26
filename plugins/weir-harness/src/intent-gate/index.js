// Weir intent gate: detects configured intent keywords in fresh user prompts
// and injects the matching context (skill pointer / message) through the
// agent/pre-step waterfall.
// Optional semantic classification (llm sidecar / experimental jev) kicks in
// only when regex misses. Plain ESM, ctx-only.
import { createBackground } from '../background/index.js'
import { budget } from './budget.js'
import { createClassifier } from './classifier.js'
import { AUDIT_TYPES, createAudit } from '../shared/audit.js'
import { userTextMessage } from '../shared/user-message.js'
import { isGenuineUserMessage, overlayConfig } from '../shared/runtime-messages.js'
import {
  compileIntentTable, prepareIntentTable,
  DEFAULT_INTENTS,
  matchIntents,
  intentSuppressed,
  renderReminder,
  renderSkillPointer,
  stripQuotedRegions,
} from './matcher.js'
import { createSkillConsumerView } from '../capabilities/consumer-view.js'
import { skillSelectionFor } from '../capabilities/skill-selection-plugin.js'

const name = 'weir-intent-gate'
const inject = ['llm']

/** Extract the text of the newest genuine user message in the proposed step batch. Runtime-injected messages (settlement notices, continuation nudges, this gate's own notices) share the user role but carry producer sources; only source.kind 'user' is a fresh user prompt. */
function latestUserText(messages) {
  if (!Array.isArray(messages) || messages.length > 1024) return
  let blocks = 1024, remaining = 131072
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!message || message.role !== 'user' || !Array.isArray(message.content)) continue
    if (!isGenuineUserMessage(message)) continue
    blocks -= message.content.length
    if (blocks < 0) return
    for (const block of message.content) {
      if (block?.type === 'text' && typeof block.text === 'string') remaining -= block.text.length
    }
    if (remaining < 0) return
    const text = message.content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
    if (text.length > 131072) return
    if (text.trim().length > 0) return text
  }
  return undefined
}

const apply = (ctx, config = {}, dependencies = {}) => {
  const audit = createAudit(ctx)
  const rowConfig = config
  const nestKeys = { jev: { endpoint: 'jevEndpoint', model: 'jevModel', apiKeyEnv: 'jevApiKeyEnv' } }
  // Settings overlay (absent service = no-op): intentGate section wins over row config.
  config = overlayConfig(ctx, 'intentGate', config, { nestKeys })
  const configured = config.intents !== undefined
  let table
  try { table = configured ? prepareIntentTable(config.intents) : compileIntentTable(DEFAULT_INTENTS) }
  catch { table = [] }
  const background = configured ? createBackground({ profileContext: ctx.get?.('profileContext') }) : null
  const disabled = Array.isArray(config.disabled) ? config.disabled : []
  if (disabled.length > 128 || disabled.some(id => typeof id !== 'string' || id.length > 128)) table = []
  const intents = table.filter((intent) => !disabled.includes(intent.id))
  const selectionFor = dependencies.selectionFor ?? skillSelectionFor

  // Semantic classifier: null in regex mode (regex-only behavior, zero cost).
  const classifier = createClassifier({
    mode: config.classifier ?? 'regex',
    llm: ctx.llm,
    // rc.2 cordis activates providers only after the apply batch, so an
    // apply-time ctx.get can never see the settings service (S-rc2 evidence in
    // openspec change fix-intent-classifier-route/design.md D1). Resolve the
    // route override per classification — a late-arriving overlay still works.
    resolveRouteOverride: () => {
      const live = overlayConfig(ctx, 'intentGate', rowConfig, { nestKeys })
      return {
        ...(live.classifierProvider ? { provider: live.classifierProvider } : {}),
        ...(live.classifierModel ? { model: live.classifierModel } : {}),
        ...(live.classifierReasoningEffort ? { reasoningEffort: live.classifierReasoningEffort } : {}),
      }
    },
    timeoutMs: config.classifierTimeoutMs,
    jev: config.jev,
  })

  // Per-session arming ledger: intent id set, so a full payload fires once.
  const armed = new WeakMap()
  const active = new Map()
  let closed = false

  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    if (!intents.length || closed || signal?.aborted || !agent?.session) return next()
    const { id, session } = agent
    active.get(id)?.cancel()
    if (active.size >= 32 && !active.has(id)) return next()
    const limit = budget(config.classifierTimeoutMs, signal)
    active.set(id, limit)
    const owns = () => !closed && active.get(id) === limit && agent.session === session && agent.id === id && !signal?.aborted
    const current = () => owns() && !limit.signal.aborted
    try {
      let plan
      try { plan = await prepare(agent, messages, limit, current, owns) }
      catch { limit.cancel() }
      const downstream = await next()
      if (!plan || downstream?.kind !== 'enter' || !current() || downstream.messages?.length > 1024) return downstream
      try {
        if (!plan.valid()) return downstream
        limit.remaining()
      } catch { return downstream }
      plan.remember?.()
      return plan.hits.length ? deliver(agent, plan.hits, downstream) : downstream
    } finally {
      limit.close()
      if (active.get(id) === limit) active.delete(id)
    }
  })

  async function prepare(agent, messages, limit, current, owns) {
    const text = latestUserText(messages)
    if (text === undefined) return
    const stripped = stripQuotedRegions(text)
    if (!stripped.trim()) return
    const hits = [], semanticIntents = []
    if (background) {
      for (const intent of intents) {
        if (!current()) return
        const { matchers, suppressedMatchers } = intent
        const result = await background.run('intentMatch', { text, matchers, suppressedMatchers }, {
          signal: limit.signal, isCurrent: current, timeoutMs: limit.remaining(),
        })
        if (!result.ok || !current()) return
        if (result.value.matched) hits.push(intent)
        if (!result.value.suppressed) semanticIntents.push(intent)
      }
    } else {
      hits.push(...matchIntents(stripped, intents))
      semanticIntents.push(...intents.filter(intent => !intentSuppressed(stripped, intent)))
    }
    if (!current()) return
    let remember
    if (hits.length === 0 && classifier && semanticIntents.length > 0) {
      const semanticHit = await classifier(stripped, semanticIntents, {
        agent, limit, defer: commit => { remember = commit },
        onAudit: (event) => {
          if (owns()) audit(agent.session, AUDIT_TYPES.intentClassify, event)
        },
      })
      if (semanticHit) {
        const intent = semanticIntents.find((entry) => entry.id === semanticHit)
        if (intent) hits.push(intent)
      }
    }
    if (!current()) return
    const skills = hits.filter(i => i.injection.kind === 'skill-pointer').map(i => i.injection.skill)
    let valid = () => true, verdicts
    if (skills.length) {
      const provider = selectionFor(ctx)?.provider
      if (provider) {
        const options = { cwd: agent.session.header?.cwd, scope: { session: { id: agent.id } }, signal: limit.signal }
        const revision = provider.acceptedSelection?.(options)
        valid = () => provider.acceptedSelection?.(options) === revision
        let snapshot
        try { snapshot = await limit.wait(() => provider.list(options)) }
        catch {
          if (current()) for (const intent of hits) {
            if (intent.injection.kind === 'skill-pointer') record(agent, intent, false, 'view-unavailable')
          }
          return
        }
        if (!current() || !valid() || snapshot?.complete === false || !Array.isArray(snapshot?.candidates) || snapshot.candidates.length > 4096) return
        // Evaluate exactly the bounded snapshot, not a second provider read.
        const view = createSkillConsumerView({ provider: { list: async () => snapshot } })
        verdicts = await view.conclusions(options, skills, 'model')
      }
    }
    if (!current()) return
    const eligible = []
    for (const intent of hits) {
      const { kind, skill } = intent.injection
      const verdict = verdicts?.get(skill)
      // DSH fixes effort before pre-step. Never rewrite a captured request.
      if (kind === 'effort') record(agent, intent, false, 'request-effort-unavailable')
      else if (kind === 'skill-pointer' && !verdict?.invocable) record(agent, intent, false, verdict?.reason ?? 'provider-unavailable')
      else eligible.push(intent)
    }
    if (eligible.length || remember) return { hits: eligible, valid, remember }
  }

  function deliver(agent, eligible, downstream) {
    const ledger = armed.get(agent.session) ?? new Set()
    armed.set(agent.session, ledger)
    const injections = []
    for (const intent of eligible) {
      const first = !ledger.has(intent.id)
      if (first && intent.oncePerSession) ledger.add(intent.id)
      const body = intent.injection.kind === 'skill-pointer'
        ? (first ? renderSkillPointer(intent) : renderReminder(intent))
        : (first || !intent.oncePerSession ? intent.injection.text : renderReminder(intent))
      injections.push(userTextMessage(body, 'weir-intent-gate'))
      record(agent, intent, first)
    }

    return { ...downstream, messages: [...(downstream.messages ?? []), ...injections] }
  }

  function record(agent, intent, first, suppressed) {
    audit(agent.session, AUDIT_TYPES.intentHit, { intent: intent.id, first, ...(suppressed ? { suppressed } : {}) })
  }

  return () => {
    closed = true
    for (const limit of active.values()) limit.cancel()
    active.clear()
    return background?.close()
  }
}

export { name, inject, apply }
