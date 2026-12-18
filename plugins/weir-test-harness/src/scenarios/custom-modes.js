import { join } from 'node:path'
import { errorChunks, shellCall, textChunks, toolCallChunks } from '../mock-kit.js'

const id = 'custom-modes'
const prompt = 'modes-control'
const reviewText = 'Review the requested changes for correctness, regressions, security, and missing tests.'
const stickyText = 'Reproduce first.'
const todo = status => toolCallChunks('todo_write', { todos: [{ content: 'Modes continuation witness', status }] })

function decide(_options, obs) {
  const user = obs.messages.findLast(message => message.source?.kind === 'user')?.content[0]?.text
  const step = obs.transcript.split(`user:\n${user}`).at(-1)
  if (user === prompt) return step.includes('MODES_CONTROL_FINISHED') || step.includes('Error:') ? textChunks('modes control finished') : toolCallChunks('modes_control', {})
  if (user === 'modes-boundary' && !step.includes('MODES_PENDING')) return toolCallChunks('modes_queue_review', {})
  // RC1 clears the todo projection on turn/start. Exercise each boundary
  // with unfinished work written in that turn, not stale history.
  if (['modes-review', 'modes-review-error', 'modes-default-todo'].includes(user) && !step.includes('Updated todo list:')) return todo('pending')
  if (user === 'modes-review') {
    const calls = obs.messages.filter(message => message.role === 'assistant').flatMap(message => message.content).filter(block => block.type === 'tool-call')
    if (!calls.some(call => call.name === 'bash' || call.name === 'pwsh')) return shellCall('echo-only', { text: 'MODES_READ_OK' }, 'Run an allowed read-only shell command')
  }
  if (user === 'modes-review-error') return errorChunks('Modes scripted provider failure')
  if (user === 'modes-default-todo' && step.includes('<todo_continuation>') && !step.includes('Updated todo list: 0 pending')) return todo('completed')
  return textChunks(`completed ${user}`)
}

function observe(obs) {
  const subject = obs.messages.findLast(message => message.source?.kind === 'user')?.content[0]?.text
  // RC2 appends section deltas. Only a new mode section supersedes the previous body.
  let system = ''
  for (const message of obs.messages) {
    if (message.role !== 'system') continue
    for (const section of message.source?.sections ?? []) {
      if (section.name !== 'weir:custom-mode') continue
      system = section.state === 'removed' ? '' : message.content?.[section.contentIndex]?.text ?? ''
    }
  }
  return { subject, review: system.includes(reviewText), sticky: system.includes(stickyText),
    modeNotice: obs.transcript.includes('[mode changed: Review]'),
    continuation: obs.transcript.includes('<todo_continuation>'), model: obs.model }
}

async function run(driver) {
  const root = join(driver.IT_ROOT, 'ws', 'custom-modes')
  const env = { WEIR_IT_MODES_WORKSPACE: root, DSH_AGENTS_HOME: join(driver.IT_ROOT, 'modes-agents-home'), DSH_PERMISSION_MODE: 'workspace-write' }
  const probe = 'custom-modes-probe.js'
  const extra = [
    { id: 'weir-it-modes-workspace', name: '@deepseek-ai/dsh-workspace' },
    { id: 'weir-it-modes-file-uploads', name: join(import.meta.dirname, '../file-uploads-stub.js') },
    { id: 'weir-it-modes-session-controller', name: '@deepseek-ai/dsh-api-session-controller' },
    { id: 'weir-settings', name: 'weir-harness/settings', config: { todoErrorBackoffBaseMs: 25, todoErrorBackoffCapMs: 25 } },
  ]
  const first = await driver.runProductionPreset({ id, prompt, env: { ...env, WEIR_IT_MODES_PHASE: 'seed' } }, 'weir', probe, extra)
  const second = await driver.runProductionPreset({ id: `${id}-cold`, prompt, env: { ...env, WEIR_IT_SCENARIO: id, WEIR_IT_MODES_PHASE: 'cold' } }, 'weir', probe, extra)
  return { ...first, trace2: second.trace, code: first.code === 0 && second.code === 0 ? 0 : 1,
    stdout: first.stdout + '\n' + second.stdout, stderr: first.stderr + '\n' + second.stderr }
}

function assert(run) {
  const { records, records2, requests, requests2 } = run
  const fact = (kind, rows = records) => rows.find(row => row.kind === `modes-${kind}`)
  const main = (subject, rows = requests) => rows.filter(row => row.purpose === 'main' && row.subject === `modes-${subject}`)
  const restricted = row => row?.tools.includes('read') && row.tools.includes('delegate') && ['write', 'hash_edit', 'worktree_open', 'resume_agent'].every(name => !row.tools.includes(name))
  const hasWrites = row => ['write', 'hash_edit', 'worktree_open'].every(name => row?.tools.includes(name))
  const diagnostics = run.stderr.slice(-1000) + JSON.stringify([...records, ...records2].filter(row => row.kind === 'modes-error'))
  run.check('both installed CLI boots exited and completed the probes', run.code === 0 && !!fact('complete') && !!fact('complete', records2), diagnostics)
  const boundary = main('boundary')
  run.check('review was pending in-flight, then promoted at step/end before the next capture', fact('pending')?.pending?.id === 'review' && fact('pending')?.active === null && fact('boundary')?.event === 'step/end' && boundary.length === 2 && hasWrites(boundary[0]) && !boundary[0].review && restricted(boundary[1]) && boundary[1].review && boundary[1].modeNotice, JSON.stringify({ pending: fact('pending'), boundary: fact('boundary'), requests: boundary }))
  const order = fact('order')
  run.check('mode section is strictly between order 639 and 641 after blackboard', order?.ordered === true, JSON.stringify(order))
  const review = main('review')
  run.check('review hides mutating tools while retaining read, delegate and shell', review.length >= 3 && review.every(row => row.review && restricted(row)) && review.some(row => row.lastTool.includes('MODES_READ_OK')))
  const guards = fact('guards')
  run.check('execution denies managed and agent-scoped writes, shell mutation, and writing delegate without an effect', guards?.managed && guards?.scoped && guards?.bash && guards?.delegate && guards?.untouched && guards?.noChild, JSON.stringify(guards))
  const failure = main('review-error')
  const resumed = main('default-todo')
  run.check('unfinished todo stays quiet on review completion and provider failure, then resumes in Default',
    fact('todo')?.remaining && fact('todo')?.error && review.every(row => !row.continuation) &&
    failure.length === 2 && failure[1].lastTool.includes('Updated todo list: 1 pending') && !failure[1].continuation &&
    resumed.some(row => row.continuation && row.emittedNames.includes('todo_write')) && resumed.at(-1).lastTool.includes('Updated todo list: 0 pending'))
  run.check('sticky Skill body reaches two turns and deselection fails closed with one warning', main('pin-one').some(row => row.sticky) && main('pin-two').some(row => row.sticky) && main('pin-drift').length === 1 && !main('pin-drift')[0].sticky && fact('drift')?.warnings?.length === 1 && /not enabled/.test(fact('drift').warnings[0]) && fact('drift')?.rejected === true, JSON.stringify(fact('drift')))
  const model = fact('models')
  run.check('model chain selects session-local B, restores A, and preserves manual C', model?.global === 'mock-1' && model?.fresh === 'mock-1' && model?.restored === 'mock-1' && model?.manual === 'mock-3' && main('model').some(row => row.model === 'mock-2') && model?.native?.join(',') === 'mock-2,mock-1,mock-2,mock-3', JSON.stringify(model))
  const permission = fact('permission')
  run.check('project mode cannot loosen the current preset but can tighten it', permission?.before === 'workspace-write' && permission?.after === 'workspace-write' && permission?.tightened === 'read-only' && permission?.warnings?.some(warning => /cannot escalate/.test(warning)), JSON.stringify(permission))
  const rpc = fact('rpc')
  run.check('real Typert gateway serves reads and Profile/Project CRUD with zero session-log writes', rpc?.ok && rpc?.before === rpc?.after && rpc?.before > 0, JSON.stringify(rpc))
  const replay = fact('replay', records2)
  run.check('fork and fresh-process cold resume replay review with no custom events and restrict their first requests', fact('fork')?.inherited && fact('fork')?.active === 'review' && replay?.active === 'review' && replay?.prepared && replay?.nativeOnly && main('fork')[0]?.review && restricted(main('fork')[0]) && main('cold', requests2)[0]?.review && restricted(main('cold', requests2)[0]), JSON.stringify({ fork: fact('fork'), replay }))
}

export default { id, prompt, decide, observe, run, assert }
