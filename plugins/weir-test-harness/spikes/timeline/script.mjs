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
export const allowsTodo = name => ['coexist', 'switch'].includes(name)
export const hasTimeline = name => !['mount', 'absent', 'retry', 'cancel', 'queued', 'native', 'timer', 'timer-cancel', 'fault'].includes(name)
export const isRetry = name => scripts[name].includes('429')
