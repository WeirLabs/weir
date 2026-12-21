import { setTimeout as wait } from 'node:timers/promises'
import { shellCommand, shellToolName } from '../../src/shell.js'
import { userTextMessage } from '../../../weir-harness/src/shared/user-message.js'
import { start, tasks, pull } from './script.mjs'

export const dispatchCases = ['follow', 'query', 'increment', 'command', 'unrelated', 'boundary', 'restart', 'baseline', 'receipt', 'collect']

const take = { id: 'a', status: 'active', note: 'Take A' }
const both = tasks(take, { id: 'b', status: 'pending', note: 'Next B' })
const extra = { id: 'c', title: 'Additional work', status: 'active' }
const finish = (...ids) => tasks(...ids.map(id => ({ id, status: 'done', note: 'Verified report' })))
const verified = { id: 'a', status: 'done', done: [1, 2], note: 'Verified report ' }
const command = [shellToolName(), { description: 'Check marker in the background', run_in_background: true,
  command: shellCommand('echo-and-wait', process.platform, { text: 'SHELL_MARKER', seconds: 1 }) }]

export async function dispatch(test, { ctx, agent, cut, requests, inbox, enqueue, results }) {
  const steps = []
  const checkpoint = stage => steps.push({ stage, requests: requests.length, inputs: inbox.length, results: results.length })
  const turn = async (stage, ...actions) => {
    enqueue(actions)
    agent.followup(userTextMessage(stage, 'user'))
    await agent.whenIdle()
    checkpoint(stage)
  }
  const settle = async (job, ...actions) => {
    if (!job) return // Preserve a refused dispatch in the trace.
    enqueue([['job_output', { job_id: job }], ...actions])
    // Wait only for a native idle wake. No synthetic followup or job.wait().
    const until = Date.now() + 5000
    while (inbox.length === steps.at(-1).inputs && Date.now() < until) await wait(20)
    await agent.whenIdle()
    checkpoint('settlement')
  }
  await turn('draft', start, tasks({ id: 'g', title: 'Existing group' }, { id: 'a', parent: 'g', title: 'Verify' }, { id: 'b', title: 'Other' }))
  const tree = cut().values.timeline.activeTreeId
  const ref = id => ({ tree, tasks: [id] })
  const batch = (first, ...rest) => ['delegate', { timeline: ref(first), tasks: [first, ...rest].map((id, i) => ({
    agent: 'finder', ...(i && { timeline: ref(id) }),
    prompt: `JOINT_CHILD_${id}\nTASK: check marker\nDELIVERABLE: marker\nSCOPE: no writes\nVERIFY: read marker\nSTOP WHEN: verified`,
  })) }]
  if (['follow', 'query', 'collect'].includes(test)) {
    await turn('take', both)
    if (test === 'collect') {
      const [name, args] = batch('a')
      await turn('delegate A', [name, { ...args, run_in_background: true }])
      await settle(results.at(-1).value?.jobs?.[0]?.job_id, pull, tasks(verified))
      return steps
    }
    if (test === 'follow') await turn('delegate both', batch('a', 'b'), pull, finish('a'))
    else await turn('progress only', ['timeline_read', { tree, task: 'a' }], ['timeline_read', { tree, status: 'unfinished' }], '503')
  } else if (test === 'baseline') {
    await turn('verify both', both, batch('a', 'b'), pull, finish('a', 'b'))
  } else if (test === 'receipt') {
    // An invalid update and then a replay of an earlier call ID both fail
    // to register B. A later genuine uptake must still succeed.
    await turn('receipts', tasks(take), tasks({ id: 'b', status: 'active' }),
      ['timeline_tasks', { tasks: [{ id: 'b', status: 'active', note: 'Replayed' }] }, 'fixture-3'],
      batch('a', 'b'), tasks({ id: 'b', status: 'active', note: 'Take B later' }), batch('a', 'b'), pull,
      tasks(verified, { id: ' c ', title: ' Additional work ', description: 'Follow-up ', details: 'Check marker ', status: 'active' }),
      batch('c'), pull, finish('b', 'c'))
  } else if (test === 'increment') {
    await turn('expand', tasks(take), tasks(extra), tasks({ ...extra, id: 'd', parent: 'g' }),
      tasks({ id: 'b', status: 'active', note: 'Take B later' }), batch('a', 'c', 'd', 'b'), pull, finish('a', 'b', 'c'))
  } else if (test === 'command' || test === 'unrelated') {
    await turn('run shell', ...(test === 'command' ? [tasks(take)] : []), command)
    const job = results.at(-1).value?.jobId
    await settle(job, ...(test === 'command'
      ? [tasks(extra), batch('a', 'c'), pull, finish('a')]
      : [batch('a'), '503']))
  } else if (test === 'restart') {
    await turn('stop', tasks(take), ['stop_continuation', { reason: 'Missing access' }])
    await turn('restart', batch('a'), tasks({ ...take, note: 'New request' }), batch('a', 'missing'), batch('a'), pull, finish('a'))
  } else {
    await turn('take', both)
    const edit = data => ctx.get('timeline').edit({ sessionId: agent.id, ...data })
    const target = { kind: 'task', tree, task: 'a' }
    await edit({ action: 'control', intent: 'pause', target, text: 'Pause A', id: 'note-0000000000000001' })
    await turn('pause', tasks({ id: 'b', status: 'active', note: 'Take B' }), batch('b', 'a'), batch('b'), pull,
      tasks({ id: 'a', status: 'paused', note: 'Paused' }, { id: 'b', status: 'done', note: 'Verified report' }))
    const id = 'note-0000000000000002'
    await edit({ action: 'control', intent: 'resume', target, text: 'Resume A only', id })
    await edit({ action: 'delivery', id, delivery: 'accepted' })
    await turn('resume', tasks({ ...take, note: 'Resume A' }), tasks(extra), batch('a', 'c'), batch('a'), pull, finish('a'))
  }
  return steps
}
