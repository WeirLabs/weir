import { active, start, tasks, pull } from './script.mjs'
import { userTextMessage } from '../../../weir-harness/src/shared/user-message.js'

// Fixture only: call the installed handler behind /timeline edit. No synthetic
// plugin records, no private state writes. Delivery and user input are separate.
export async function exerciseControls({ ctx, agent, cut, requests, results, inbox, enqueue, restore }) {
  const steps = []
  const timeline = () => cut().values.timeline
  const edit = request => ctx.get('timeline').edit({ sessionId: agent.id, ...request })
  const checkpoint = (stage, details = {}) => {
    const { activeTreeId, trees, annotations } = timeline()
    steps.push({ stage, tree: activeTreeId, tasks: trees.find(t => t.id === activeTreeId)?.tasks.map(t => [t.id, t.status, t.note]),
      controls: annotations.map(({ control }) => [control.action, control.delivery, control.outcome?.status ?? null]),
      requests: requests.length, inputs: inbox.length, ...details })
  }
  const turn = async (stage, ...actions) => {
    const offset = results.length
    enqueue(actions)
    agent.followup(userTextMessage(stage, 'user'))
    await agent.whenIdle()
    checkpoint(stage, { calls: results.slice(offset).map(({ id, name, value, error, failure }) => ({ id, name, error,
      failure: failure?.info?.code, receipt: value?.receipt === null ? null : value?.receipt?.tasks.map(t => [t.id, t.status, t.note]),
      next: name === 'timeline_pull' && !error ? JSON.parse(value.content).next : undefined })) })
  }
  await turn('start', start)
  const tree = timeline().activeTreeId
  await turn('draft', tasks({ id: 'a', title: 'Verify' }, { id: 'b', title: 'Other' }))
  await turn('take', tasks({ id: 'a', status: 'active', note: 'Taking A' }, { id: 'b', status: 'pending', note: 'Next B' }))
  const takeId = steps.at(-1).calls[0].id
  await turn('read', ['timeline_read', {}], pull)
  await turn('invalid', tasks({ id: 'a', status: 'done' }))
  await turn('note', tasks({ id: 'a', note: 'Note only' }))
  await turn('unchanged', tasks({ id: 'a', status: 'active', note: 'Note only' }))
  await turn('replay', ['timeline_tasks', { tasks: [{ id: 'a', status: 'active', note: 'Replay' }] }, takeId])
  await turn('retake', tasks({ id: 'a', status: 'active', note: 'Taking A again' }))
  const pauseId = 'note-0000000000000001', resumeId = 'note-0000000000000002'
  const pause = { action: 'control', intent: 'pause', target: { kind: 'tree', tree }, text: 'Pause all', id: pauseId }
  const first = await edit(pause)
  const duplicate = await edit(pause)
  checkpoint('saved', { dispatch: [first.dispatch, duplicate.dispatch] })
  await edit({ action: 'delivery', id: pauseId, delivery: 'unknown' })
  await turn('unconfirmed', pull)
  await turn('answered', ['timeline_reply', { id: pauseId, text: 'Awaiting confirmation.' }])
  await edit({ ...pause, id: 'note-0000000000000003' })
  await turn('paused', tasks(...['a', 'b'].map(id => ({ id, status: 'paused', note: 'Paused' }))), pull)
  const resume = await edit({ action: 'control', intent: 'resume', target: { kind: 'task', tree, task: 'a' }, text: 'Resume A', id: resumeId })
  checkpoint('resume-saved', { dispatch: resume.dispatch })
  await edit({ action: 'delivery', id: resumeId, delivery: 'accepted' })
  checkpoint('accepted')
  await turn('resume', tasks({ id: 'a', status: 'active', note: 'Resume A' }), pull)
  await turn('old-applied', pull)
  await turn('other', start, active)
  const removal = await edit({ action: 'remove', tree: timeline().activeTreeId })
  await agent.whenIdle()
  checkpoint('removed', { removal, source: inbox.at(-1).source })
  const result = await edit({ action: 'import', id: 'fixture-import', copy: false, continue: false,
    content: JSON.stringify({ format: 'dsh-timeline-tree', version: 1, title: 'Fixture goal', tasks: active[1].tasks }) })
  checkpoint('imported', { result })
  const old = agent
  agent = await restore()
  checkpoint('restore', { restored: old !== agent && old.id === agent.id })
  await turn('restored-read', ['timeline_read', {}])
  return steps
}
