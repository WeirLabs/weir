// Disposable headless answerer and scripted human. No production timers or
// writes are replaced: the Stock question tool and Taste Broker own settlement.
import { appendFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { correction, exception, hostAskTool, phases } from './scenarios/taste-auto-answer.js'

export const name = 'weir-it-taste-auto-answer-probe'
export const inject = ['tools', 'userQuestions', 'weirTasteBroker']

export function apply(ctx) {
  if (process.env.WEIR_IT_TASTE_AUTO_ANSWER !== '1') return
  const broker = ctx.weirTasteBroker
  const trace = (kind, fields = {}) => appendFileSync(process.env.WEIR_IT_TRACE, JSON.stringify({ type: `taste-probe/${kind}`, at: Date.now(), ...fields }) + '\n')
  const phaseById = new Map(Object.entries(phases).flatMap(([phase, questions]) => questions.map(({ id }) => [id, phase])))
  const expires = new Map()
  const heldSessions = new Set()
  const flushes = new WeakMap()

  // The installed model-facing ask_user_question adapter drops intent fields.
  // For the two privileged intent fixtures, enter the actual Host waterfall
  // via the public UserQuestionService, exactly as a native approval caller does.
  ctx.tools.register({
    name: hostAskTool, description: 'Exercise a native approval or plan-review request in the isolated test profile.',
    parameters: { type: 'object', properties: { questions: { type: 'array', items: { type: 'object', properties: {
      id: { type: 'string' }, question: { type: 'string' }, options: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] } },
      intent: { type: 'object', properties: { kind: { type: 'string', enum: ['approval', 'plan-review'] }, approve: { type: 'string' }, reject: { type: 'string' } }, required: ['kind', 'approve'] },
    }, required: ['id', 'question', 'options', 'intent'] } } }, required: ['questions'] },
    output: { schema: { type: 'object' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
    execute({ questions }, { agent, signal }) {
      return ctx.userQuestions.ask({ questions: questions.map(item => ({ ...item, detail: 'Review the isolated local design fixture only.' })), agent, signal })
    },
  })

  ctx.on('user-questions/request', (request, next) => {
    const questionIds = request.questions.map(item => item.id)
    const phase = phaseById.get(questionIds[0])
    if (!phase || phase.startsWith('gui-')) return next()
    trace('fallback', { sessionId: request.agent?.id, questionIds, intents: request.questions.map(item => item.intent?.kind ?? null) })
    return { answers: request.questions.map(item => ({ id: item.id, selected: [item.options[1].label] })) }
  })
  ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== 'ask_user_question') return next()
    const phase = phaseById.get(exec.arguments?.questions?.[0]?.id)
    if (!phase || phase.startsWith('gui-')) return next()
    const sessionId = exec.agent.session.id
    if (phase === 'session-off') {
      const toggle = await broker.setSessionAutoAnswer({ sessionId, enabled: false })
      trace('toggle-off', toggle)
    }
    const call = { sessionId, callId: exec.callId }
    const applyNow = ['apply-short', 'apply-long', 'session-on'].includes(phase)
    let returned = false
    const controller = new AbortController()
    const driver = (async () => {
      if (!(applyNow || phase === 'hold-submit' || phase === 'auto-expire')) return
      const signal = AbortSignal.any([exec.signal, controller.signal, AbortSignal.timeout(6000)])
      const started = await broker.waitForCase(call, signal)
      if (started?.state !== 'grace_countdown') throw new Error(`Expected countdown for ${phase}, got ${started?.state}`)
      const { caseId, graceMs, graceDeadlineAt, createdAt } = started
      trace('countdown', { ...call, caseId, graceMs, graceDeadlineAt, createdAt, observedAt: Date.now() })
      if (applyNow) await broker.applyCaseNow({ caseId })
      else if (phase === 'hold-submit') {
        heldSessions.add(sessionId)
        const held = await broker.holdCase({ caseId })
        if (held.state !== 'held' || held.graceDeadlineAt !== null) throw new Error('Hold did not clear the deadline')
        await delay(graceMs + 300, undefined, { signal })
        const { state, graceDeadlineAt } = await broker.waitForCase(call, signal)
        trace('held-past-deadline', { state, graceDeadlineAt, returned })
        if (state !== 'held' || returned) throw new Error('Countdown settled a held question')
        await broker.submitHeldCase({ caseId, answers: started.questions.map(item => ({ id: item.id, selected: [item.options[1].label] })), updateTaste: true })
      } else {
        // Observe only: no action until the original turn's durability boundary.
        expires.set(sessionId, started)
      }
    })().catch(error => trace('error', { phase, error: String(error) }))
    try {
      const result = await next()
      returned = true
      trace('tool-return', { ...call, isError: result.isError })
      return result
    } finally {
      controller.abort()
      await driver
    }
  })

  // A correction can wake a new turn while the original flush is pending.
  // Share the original turn's durability wait, and do not keep a second
  // checkpoint running during process shutdown.
  ctx.on('session/flush', session => {
    const last = session.eventAt(session.seq - 1)
    if (last?.type !== 'turn/end' || last.data.reason.kind !== 'completed' || session.header.origin === 'subagent') return
    const prior = flushes.get(session)
    if (prior?.seq === last.seq) return prior.promise
    const countdown = expires.get(session.id)
    if (!countdown && !heldSessions.delete(session.id)) return
    expires.delete(session.id)
    const promise = flush(session, last.seq, countdown).catch(error => trace('error', { sessionId: session.id, error: String(error) }))
    flushes.set(session, { seq: last.seq, promise })
    return promise
  })

  async function flush(session, turnEndSeq, countdown) {
    const sessionId = session.id
    const deadline = Date.now() + 3000
    const wait = async predicate => {
      for (;;) {
        const value = await predicate()
        if (value) return value
        if (Date.now() >= deadline) throw new Error(`Taste capture did not durably reach completed turn ${turnEndSeq}`)
        await delay(20)
      }
    }
    const lastSeq = await wait(async () => {
      const cursor = await broker.entries.getCaptureCursor(sessionId)
      return cursor?.lastSeq >= turnEndSeq && cursor.lastSeq
    })
    if (countdown) {
      const result = await broker.correctCase({ caseId: countdown.caseId, note: correction })
      trace('corrected', { feedbackState: result.case.feedbackState, delivered: result.delivered, turnEndSeq })
      if (result.delivered) await wait(async () => {
        const last = session.eventAt(session.seq - 1)
        return last?.seq > turnEndSeq && last.type === 'turn/end' && last.data.reason.kind === 'completed' &&
          (await broker.entries.getCaptureCursor(sessionId))?.lastSeq >= last.seq
      })
      await wait(async () => JSON.stringify((await broker.getEntry({ entryId: countdown.citedEntryIds[0] })).pendingSuggestions).includes(exception))
    }
    trace('capture-durable', { lastSeq, turnEndSeq })
  }
}
