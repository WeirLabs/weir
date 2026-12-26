import { setTimeout as wait } from 'node:timers/promises'
import { readStatusProbe } from '../../../weir-harness/src/status/bridge.js'
import { userTextMessage } from '../../../weir-harness/src/shared/user-message.js'
import { textOf } from '../../src/message-text.js'
import { commitChild, observeApproval } from './delivery.mjs'
import { textChunks } from '../../src/mock-kit.js'
import { done, pull, tasks } from './script.mjs'

export function assignment(test, tree) {
  const timeline = { tree, tasks: ['a'] }
  if (test === 'land') return ['delegate', { timeline, category: 'quick', worktree: 'joint-001',
    prompt: 'JOINT_CHILD\nTASK: commit joint.txt\nDELIVERABLE: a commit\nSCOPE: joint.txt\nVERIFY: git\nSTOP WHEN: committed' }]
  if (test === 'partial') return ['delegate', { timeline, tasks: ['FIRST', 'SECOND'].map(id => ({ agent: 'finder',
    prompt: 'JOINT_CHILD_' + id + '\nTASK: verify\nDELIVERABLE: evidence\nSCOPE: no writes\nVERIFY: check\nSTOP WHEN: verified' })) }]
  const options = {
    background: { run_in_background: true }, continuable: { mode: 'continuable' },
    supervised: { group: 'joint' }, lane: { mode: 'continuable', worktree: 'joint-001' },
  }
  return ['delegate', {
    ...options[test], timeline,
    ...(test === 'lane' ? { category: 'quick' } : { agent: 'finder' }),
    prompt: 'JOINT_CHILD\nTASK: check marker\nDELIVERABLE: marker\nSCOPE: no writes\nVERIFY: read marker\nSTOP WHEN: verified',
  }]
}

export function observeJoint(ctx, test, current, cut, requests, inbox) {
  const startedAt = Date.now()
  const elapsed = () => Date.now() - startedAt
  const events = [], audit = [], children = [], activations = [], faults = [], stages = []
  const subject = () => current()?.id
  const status = key => readStatusProbe(key, { agent: current(), sessionId: subject(), session: current().session })
  const sample = stage => stages.push({ stage, at: elapsed(), session: subject(), tree: cut().values.timeline?.activeTreeId,
    inputs: inbox.length, requests: requests.length, task: status('todoDriver'), delegation: status('delegate') })
  const approvals = test === 'land' ? observeApproval(ctx, current, cut, sample) : undefined
  ctx.logger.exporter({ export({ args }) {
    for (const arg of args) if (typeof arg === 'string' && /listener (threw|rejected)/.test(arg)) faults.push(arg.slice(-180))
  } })
  for (const type of ['compaction', 'supervision/spawn', 'supervision/group-settled', 'supervision/retry', 'worktree/bind', 'worktree/check']) {
    ctx.on(`weir/${type}`, ({ session, data }) => {
      if (session === subject()) audit.push({ type, at: elapsed(), data })
    })
  }
  ctx.on('agent/created', ({ agent }) => {
    const { origin, parentSession, delegationDepth } = agent.session.header
    if (origin === 'subagent') activations.push({ id: agent.id, parentSession, delegationDepth, at: elapsed() })
  })
  ctx.on('session/event', (session, event) => {
    if (session !== current()?.session && !activations.some(c => c.id === session.id)) return
    const { seq, type, data } = event
    events.push({ session: session.id, seq, type, at: elapsed(), reason: data.reason?.kind,
      source: data.source?.kind, messageId: type === 'user/message' ? data.id : undefined,
      callId: data.callId ?? data.message?.toolCallId, name: data.name,
      ...(test === 'collect' && session !== current().session && type === 'turn/start'
        && { spawnFacts: status('delegate')?.spawns }),
      ...(type.startsWith('job/') && { job: data }),
      ...(type === 'tool/result' && { error: data.message.isError === true }),
      ...(type === 'turn/end' && { status: data.reason.error?.status }) })
  })
  let competed = false
  ctx.on('agent/turn-stopping', ({ agent }) => {
    if (test === 'race' && agent === current() && !competed && audit.some(e => e.data.kind === 'requested')) {
      competed = true
      agent.followup(userTextMessage('A new request.', 'user'))
    }
  })
  return {
    effects() {
      const { spawns, groups } = status('delegate') ?? { spawns: [], groups: [] }
      return { children: activations.map(a => a.id), spawns: spawns.map(s => s.childId), groups: groups.map(g => g.name),
        ...(test === 'collect' && { spawnFacts: spawns }),
        jobs: ctx.get('jobs').list(subject()).map(j => j.id), lanes: audit.filter(a => a.type === 'worktree/bind').length }
    },
    status: () => status('todoDriver'),
    async *child(options) {
      const text = options.messages.map(m => textOf(m)).join('\n')
      const tools = options.tools?.map(t => t.name) ?? []
      children.push({ session: options.sessionId, purpose: options.purpose ?? 'main', tools,
        text: text.split('\n').filter(line => /JOINT_CHILD|tree-[a-f0-9]{16}|[Tt]imeline|[Tt]asks?:|Continue the task now/.test(line) && !line.includes(process.cwd())), at: elapsed() })
      if (test === 'land') return yield* commitChild(children.length)
      if (test === 'partial' && text.includes('JOINT_CHILD_SECOND')) await wait(650)
      if ((test === 'partial' && text.includes('JOINT_CHILD_SECOND')) || (['supervised', 'lane'].includes(test) && children.length === 1)) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: 'Child rate limit' } } }
        return
      }
      if (test !== 'foreground') await wait(400)
      yield* textChunks('STATUS: completed\nREPORT: JOINT_EVIDENCE')
    },
    async settle() {
      sample('idle')
      if (['supervised', 'lane'].includes(test)) {
        await wait(250)
        sample('backoff')
        await ctx.get('timeline').edit({ sessionId: subject(), action: 'control', intent: 'pause',
          target: { kind: 'tree', tree: cut().values.timeline.activeTreeId }, text: 'Pause worker', id: 'note-0000000000000009' })
        sample('pause')
        await wait(1700)
      }
      if (['background', 'continuable', 'handoff', 'race', 'pauseCompact'].includes(test)) await wait(1250)
      await current().whenIdle()
      sample('settled')
    },
    async restore(enqueue, select) {
      const turn = async (stage, actions) => {
        enqueue(actions)
        current().followup(userTextMessage(stage, 'user'))
        await current().whenIdle()
        sample(stage)
      }
      sample('reopened')
      await turn('cold-read', [pull])
      const fork = await ctx.get('sessionController').fork({ sessionId: subject() })
      select(ctx.agents.get(fork.sessionId))
      sample('forked')
      await turn('fork-read', [pull])
      await turn('continue-a', [tasks({ id: 'a', status: 'active', note: 'New execution on fork' }), pull, null, done])
    },
    finish() {
      const agent = current()
      return { startedAt, closed: Date.now(), pid: process.pid, session: agent.id, seeded: agent.session.header.isSeeded,
        events, audit, approvals, children, activations, stages, faults, task: status('todoDriver'),
        queued: [...agent.inbox.nextStep, ...agent.inbox.nextTurn].map(m => m.id) }
    },
  }
}
