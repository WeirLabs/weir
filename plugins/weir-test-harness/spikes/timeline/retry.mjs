import { setTimeout as wait } from 'node:timers/promises'
import { userTextMessage } from '../../../weir-harness/src/shared/user-message.js'
import { readStatusProbe } from '../../../weir-harness/src/status/bridge.js'
import { textOf } from '../../src/message-text.js'

export const delay = 450
export const message = m => ({ id: m.id, source: m.source.kind, text: textOf(m).slice(0, process.env.TIMELINE_JOINT ? 6100 : 500) })
const queues = agent => ({ nextStep: agent.inbox.nextStep.map(message), nextTurn: agent.inbox.nextTurn.map(message) })

export function retryProbe(ctx, agent, name, requests, cut, restore) {
  const start = Date.now()
  const snapshots = [], ends = [], events = [], faults = []
  let cancel, due = null, fired = null
  let timer
  if (name.startsWith('timer')) {
    ctx.inject(['std:timer'], scope => { timer = scope.get('std:timer') })
  }
  ctx.logger.exporter({ export({ args }) {
    for (const arg of args) {
      if (typeof arg === 'string' && arg.includes(agent.id) && arg.includes('session/event listener')) {
        faults.push(arg.slice(arg.indexOf('session/event listener')).slice(0, 180))
      }
    }
  } })
  const elapsed = () => Date.now() - start
  const insertions = []
  ctx.on('agent/inbox/inserted', payload => {
    if (payload.agent === agent) insertions.push({ at: elapsed(), source: payload.message.source.kind, ...queues(agent) })
  })
  function sample(stage, details) {
    const status = readStatusProbe('todoDriver', { agent, sessionId: agent.id, session: agent.session })
    snapshots.push({ stage, ...details, at: elapsed(), count: requests.length, ...queues(agent),
      pending: status?.retrying, due: status?.retryAt ? status.retryAt - start : null, budget: status?.consecutive })
  }
  ctx.on('session/event', (session, e) => {
    if (session !== agent.session) return
    events.push(e.type)
    if (e.type === 'turn/end') {
      ends.push({ at: elapsed(), reason: e.data.reason })
      sample('end')
      if (name === 'fault') throw Error('Timeline listener sentinel')
      if (name.startsWith('timer') && ends.length === 1) {
        due = elapsed() + delay
        cancel = timer.timeout(() => {
          fired = elapsed()
          agent.followup(userTextMessage('Timer control', 'fixture-timer'))
        }, delay)
      }
    }
  })
  return {
    fail() {
      if (name === 'queued') {
        agent.followup(userTextMessage('turn1', 'user'))
        agent.steer(userTextMessage('step1', 'user'))
        agent.followup(userTextMessage('turn2', 'user'))
        sample('queued')
      }
      return { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: 'Rate limit' } } }
    },
    async settle() {
      sample('idle')
      if (name === 'timer-cancel') cancel()
      if (name === 'cancel') {
        agent.followup(userTextMessage('replacement', 'user'))
        await agent.whenIdle()
        sample('cancel')
      }
      if (name === 'swap') {
        const old = agent
        agent = await restore()
        sample('swapped', { old: old.id, current: agent.id, replaced: old !== agent, tree: cut().values.timeline.activeTreeId })
      }
      if (name === 'pause429') {
        await wait(delay - 100)
        const target = { kind: 'tree', tree: cut().values.timeline.activeTreeId }
        const result = await ctx.get('timeline').edit({ sessionId: agent.id, action: 'control', intent: 'pause', target,
          text: 'Pause during backoff', id: 'note-0000000000000004' })
        sample('pause', { control: result.annotation.control })
      }
      await wait(delay + 260)
      await agent.whenIdle()
      sample('deadline')
      if (name === 'queued') {
        agent.followup(userTextMessage('release', 'user'))
        await agent.whenIdle()
        sample('released')
      }
      return { delay, snapshots, ends, insertions, events: events.filter(e => /^(turn\/|llm\/|assistant\/attempt|agent\/inbox)/.test(e)), faults, due, fired, cancellable: typeof cancel === 'function' }
    },
  }
}
