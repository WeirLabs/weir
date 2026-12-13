// Host-only recorder: no product policy, projection, or estimator stubs.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { userTextMessage } from '../../../weir-harness/src/shared/user-message.js'
import { textOf } from '../message-text.js'
import { apply as selectPreset, inject as presetInject } from '../preset-delegation-surface-probe.js'
import { CHANGED_SOURCE, COLD_PROMPT, READER, RECLAIM_FLOOR, SHELL, callId, digest, fixturePath, shellArgs } from './observation-masking.js'

export const name = 'weir-it-observation-masking-probe'
export const inject = [...presetInject, 'agents', 'sessionQuery', 'tokenMeter', 'configEditor', 'weirSettings']
const key = 'guardObservationMaskingEnabled'
const tap = (kind, session, fields = {}) => appendFileSync(process.env.WEIR_IT_TRACE,
  JSON.stringify({ kind: `masking-${kind}`, session, ...fields }) + '\n')
const resultHash = event => digest(event.data.message.content)
const surfaceEvents = session => session.surface.nodes.map(seq => session.eventAt(seq))
const stamp = (session, meter) => ({ eventCount: session.seq, eventHash: digest(session.snapshotEvents()),
  surfaceHash: digest(surfaceEvents(session)), tokens: meter.measure(session).totalTokens })

export function apply(ctx) {
  const id = process.env.WEIR_IT_SCENARIO
  const coldId = process.env.WEIR_IT_MASKING_COLD
  const meter = ctx.tokenMeter
  const options = () => ctx.weirSettings.get('contextGuard')
  const reader = agent => Boolean(ctx.tools.get(READER, agent))
  if (!coldId) selectPreset(ctx)
  let subject = coldId
  let enabled = false
  let captured = false
  ctx.on('agent/created', async ({ agent, source }) => {
    if (coldId && agent.id !== coldId) {
      // Stock headless --session-id rejects preset sessions. Use the
      // same native service directly from this new CLI's driver agent.
      const wasLive = Boolean(ctx.agents.get(coldId))
      using lease = await ctx.sessionQuery.observeSession(coldId, { projectionMode: 'none' })
      const surface = await ctx.sessionQuery.readSurface(coldId)
      const preset = lease.events.findLast(e => e.type === 'agent-preset/selected')?.data.agentPreset ?? lease.header.agentPreset
      const handle = await ctx.agents.resume({ resumeSessionId: coldId, agentOptions: { provider: 'mock', model: 'mock-1' },
        setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, preset) } })
      try {
        // Measure the restored Session before admitting the next turn. Summing
        // message estimates omits the provider usage anchor and tool envelope.
        tap('cold', coldId, { pid: process.pid, source: lease.source, wasLive, enabled: options().observationMaskingEnabled,
          eventCount: lease.events.length, eventHash: digest(lease.events), surfaceHash: digest(surface.events),
          tokens: meter.measure(handle.agent.session).totalTokens, surface: surface.events.map(e => e.seq) })
        await ctx.agents.withInitiator(handle.agent, async () => {
          handle.agent.followup(userTextMessage(COLD_PROMPT, 'user'))
          await handle.agent.whenIdle()
        })
      } finally { await handle.dispose() }
      return
    }
    subject ??= agent.id
    if (agent.id !== subject) return
    if (coldId) {
      tap('resumed', subject, { source, preset: ctx.agentPresets.composedPreset(agent.ctx) })
      return
    }
    tap('setting', subject, { phase: 'initial', enabled: options().observationMaskingEnabled, pid: process.pid })
    for (const { type, seq } of agent.session.snapshotEvents()) tap('event', subject, { type, seq })
  })

  ctx.on('tools/post-execute', async (exec, outcome, next) => {
    if (exec.agent?.id !== subject) return next()
    const { session } = exec.agent
    const command = exec.arguments.command
    if (exec.name === SHELL && command === shellArgs(id, 'source').command) {
      // A repeat of the original command could no longer produce the same text.
      writeFileSync(join(session.header.cwd, fixturePath(id, 'source')), CHANGED_SOURCE)
      tap('source-execution', subject, { name: exec.name, command, failed: outcome.isError === true })
    }
    const phase = !coldId && !enabled && exec.name === SHELL && command === shellArgs(id, 'recent').command ? 'enable'
      : !coldId && exec.name === READER && exec.callId === callId('on') ? 'disable' : null
    if (phase) {
      const before = options().observationMaskingEnabled
      const entry = ctx.configEditor.entries().find(row => row.options.id === 'weir-settings')
      await ctx.configEditor.edit(entry, current => ({ ...current, [key]: phase === 'enable', guardMaskMinReclaimTokens: RECLAIM_FLOOR }))
      if (phase === 'enable') enabled = true
      tap('setting', subject, { phase, before, enabled: options().observationMaskingEnabled })
    }
    return next()
  })

  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    if (agent.id !== subject || coldId || captured) return next()
    const { session } = agent
    const measured = meter.measure(session)
    tap('pressure-sample', subject, { revision: measured.logRevision, tokens: measured.totalTokens })
    if (!enabled) return next()
    captured = true
    const config = options()
    using lease = await ctx.sessionQuery.observeSession(subject, { projectionMode: 'none', signal })
    // Independently quote the documented pointer format for the three fixture
    // candidates: the two eventual winners and the eligible rejected early cut.
    const steps = lease.events.filter(e => e.type === 'step/start')
    const quotes = lease.events.filter(e => e.type === 'tool/call' && ['early', 'superseded', 'source'].some(tag => callId(tag) === e.data.callId)).map(call => {
      const result = surfaceEvents(session).find(e => e?.type === 'tool/result' && e.data.message.toolCallId === call.data.callId)
      const age = steps.length - 1 - steps.findIndex(e => e.data.turn === call.data.turn && e.data.step === call.data.step)
      const message = session.deriveEventMessage(result)
      const chars = textOf(message).length
      const hint = call.data.name === 'read' ? ` at ${JSON.stringify(join(session.header.cwd, fixturePath(id, 'superseded')).slice(0, 120))}` : ''
      const pointer = `[Weir masked observation] ${call.data.name}${hint}: ${chars} characters, ${age} steps ago. Read the recorded output with reread_observation({"seq":${result.seq}}).`
      return { seq: result.seq, age, chars, tokens: meter.estimateMessage(message),
        pointerTokens: meter.estimateMessage({ ...message, content: [{ type: 'text', text: pointer }] }) }
    })
    tap('decision', subject, { ...measured, route: session.requestContext(), surface: session.surface.nodes, quotes,
      source: lease.source, cursor: lease.cursor, enabled: config.observationMaskingEnabled, guardEnabled: config.enabled,
      trigger: config.maskTriggerThreshold, floor: config.maskMinReclaimTokens, penalty: config.maskPenaltyRatio,
      keep: config.maskKeepRecentSteps, minChars: config.maskMinResultChars, soft: config.softThreshold,
      reader: reader(agent), aborted: signal.aborted, publishing: Boolean(session.currentBatchPublication) })
    const outcome = await next()
    tap('boundary', subject, { revision: session.seq, tokens: meter.measure(session).totalTokens })
    return outcome
  }, { prepend: true })

  // Observe frozen model input without extending the shared mock trace schema.
  ctx.on('llm/stream', (request, next) => {
    if (request.sessionId === subject && (request.purpose ?? 'main') === 'main') {
      tap('input', subject, { toolContent: request.messages.filter(m => m.role === 'tool')
        .map(m => [m.toolCallId, digest(m.content)]) })
    }
    return next()
  })
  ctx.on('session/event', (session, event) => {
    if (session.id !== subject) return
    const { type, seq, data, surfaceOp, sourceEventSeqs } = event
    let fields = {}
    if (['turn/end', 'step/start', 'step/end'].includes(type)) fields = { turn: data.turn, step: data.step, reason: data.reason?.kind }
    if (type === 'request/header') fields = { route: [data.header.config.provider, data.header.config.model], reason: data.reason, startsSeries: data.startsSeries }
    if (type === 'assistant/message') fields = { turn: data.turn, step: data.step, surfaceOp,
      route: [data.message.source.provider, data.message.source.model], usage: data.usage, interrupted: data.interrupted }
    if (type === 'tool/call') fields = { name: data.name, callId: data.callId, turn: data.turn, step: data.step, args: JSON.parse(data.arguments) }
    if (type === 'tool/result') {
      const { content, ...identity } = data.message
      const text = textOf(data.message)
      fields = { callId: data.message.toolCallId, turn: data.turn, step: data.step,
        isError: data.message.isError === true, contentHash: resultHash(event), text: text.slice(0, 300), chars: text.length,
        allText: content.length > 0 && content.every(block => block.type === 'text'),
        exitCode: Number(/\[exit code: (-?\d+)\]\s*$/.exec(text)?.[1] ?? 0),
        identity: digest({ ...data, message: identity }), surfaceOp, sourceEventSeqs }
    }
    if (type === 'compaction/prune' || surfaceOp?.op === 'replace') {
      Object.assign(fields, { tail: session.seq, publication: session.currentBatchPublication?.seq,
        surface: session.surface.nodes, tokens: meter.measure(session).totalTokens })
      if (type === 'compaction/prune') Object.assign(fields, data)
      else fields.pointerTokens = meter.estimateMessage(session.deriveEventMessage(event))
    }
    tap('event', subject, { type, seq, ...fields })
    if (type === 'turn/end' && !coldId) {
      const file = tag => readFileSync(join(session.header.cwd, fixturePath(id, tag)), 'utf8')
      tap('files', subject, { ...stamp(session, meter), activeFirstLine: file('active').split(/\r?\n/, 1)[0],
        supersededFirstLine: file('superseded').split(/\r?\n/, 1)[0], sourceNow: file('source') })
      if (id === 'observation-masking') {
        // Optional browser replay input; never copied into the git fixture.
        writeFileSync(join(process.env.WEIR_IT_ROOT, 'observation-masking-native.json'),
          JSON.stringify({ header: session.header, events: session.snapshotEvents() }))
      }
    }
  })
}
