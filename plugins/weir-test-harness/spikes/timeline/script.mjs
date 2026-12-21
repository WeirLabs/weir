export const todo = (status = 'pending') => ['todo_write', { todos: [{ content: 'Residual marker', status }] }]
export const start = ['timeline_tree', { action: 'start', title: 'Fixture goal' }]
export const tasks = (...tasks) => ['timeline_tasks', { tasks }]
export const active = tasks({ id: 'a', title: 'Verify', status: 'active' })
export const done = tasks({ id: 'a', status: 'done', note: 'Verified' })
export const pull = ['timeline_pull', {}]
export const scripts = {
  mount: [], controls: [],
  timer: ['429'], 'timer-cancel': ['429'], fault: ['429'],
  retry: [todo(), '429'], cancel: [todo(), '429'], queued: [todo(), '429'],
  pause429: [start, active, '429'], tree429: [start, active, '429'], native: [todo(), '429', '429'],
  report: [start, active, pull],
  absent: [todo()],
  replace: [todo(), start, active, pull],
  coexist: [todo(), start, active, done, todo(), pull],
  switch: [todo(), todo(), start, active, done, pull],
}
// Joint-only cases are deliberately outside the frozen baseline CLI's list.
const compact = ['compact_context', { goal: 'Verify checkpoint' }]
export const jointScripts = {
  selection: [start, active, done, ['timeline_read', {}], pull],
  plain: [start, active, pull], seed: [start, active, pull], restore: [],
  blocked: [start, active, tasks({ id: 'a', status: 'blocked', note: 'External input needed' }), pull],
  stop: [start, active, ['stop_continuation', { reason: 'Waiting for access' }]],
  exhaust: [start, active, '429', '503'], swap: [start, active, '429'],
  handoff: [todo(), start, active, pull, compact], race: [start, active, pull, compact],
  foreground: [start, active, 'delegate'], background: [start, active, 'delegate'],
  continuable: [start, active, 'delegate'], supervised: [start, active, 'delegate'],
  pauseCompact: [start, active, pull, compact],
  partial: [start, active, 'delegate', pull],
  land: [start, active, ['worktree_open', { title: 'Joint', scope: ['joint.txt'] }], 'delegate', pull, ['worktree_land', { lane: 'joint-001' }], pull, done],
  lane: [start, active, ['worktree_open', { title: 'Joint', scope: ['joint.txt'] }], 'delegate'],
}
export const notifyCase = name => ['plain', 'replace', 'stop', 'seed', 'exhaust', 'tree429', 'pause429', 'background', 'supervised'].includes(name)
export const allowsTodo = name => ['coexist', 'switch', 'handoff'].includes(name)
export const hasTimeline = name => !['mount', 'absent', 'retry', 'cancel', 'queued', 'native', 'timer', 'timer-cancel', 'fault'].includes(name)
export const isRetry = name => (scripts[name] ?? jointScripts[name] ?? []).includes('429')
