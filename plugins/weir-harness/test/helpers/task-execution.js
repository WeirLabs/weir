import assert from 'node:assert/strict'
import { apply } from '../../src/todo-driver/index.js'
import { readStatusProbe } from '../../src/status/bridge.js'

export const rateLimit = { kind: 'error', error: { status: 429, code: 'RATE_LIMIT' } }
export const active = id => ({ id, title: 'Private work', status: 'active' })
export const todo = [{ content: 'pending task', status: 'pending' }]
export const evidence = () => ({ waiting: [], review: [], independent: [], unknown: false, evidence: [], recheck: [] })

// Host boundary: native tools return canonical values, projections advance BEFORE
// tools/result, and queue insertion is synchronous. Keep cancelled callbacks replayable.
export function harness(t, { config, timeline = true, list = false, header, settings } = {}) {
  const handlers = {}, tools = new Map(), agents = new Map(), timers = [], steers = [], followups = [], audit = [], warnings = []
  const session = { id: 's1', seq: 0, header: { agentPreset: 'weir', ...header }, snapshotEvents: () => assert.fail('historical read') }
  let turn = 0, serial = 0, changed, publishing = false, toolStep, jobListener
  const agent = { session, id: session.id, status: 'idle', inbox: { nextStep: [], nextTurn: [] },
    steer(message) { steers.push(message); insert(message, 'nextStep') },
    followup(message) { assert.equal(publishing, false); followups.push(message); insert(message) } }
  agents.set(agent.id, agent)
  agents.list = () => [...agents.values()]
  if (timeline) for (const name of ['timeline_tree', 'timeline_tasks', 'timeline_read', 'timeline_pull']) tools.set(name, { name })
  if (list) tools.set('todo_write', { name: 'todo_write' })
  const view = { activeTreeId: null, trees: [], annotations: [], reports: [], error: null }
  const values = { timeline: view, plan: { active: false, pending: false }, todos: null, userQuestions: { active: [] } }
  const versions = { timeline: 9, todos: 2, plan: 5, userQuestions: 2 }, overrides = {}, updates = []
  const projections = {
    onChanged(fn) { changed = fn; return () => { changed = undefined } },
    getProjections(subject, keys) {
      assert.equal(subject, session)
      const seq = session.seq - 1
      return structuredClone({ asOfSeq: seq, values: Object.fromEntries(keys.map(k => [k, values[k]])),
        meta: Object.fromEntries(keys.map(k => [k, { seq, registered: true, stateVersion: versions[k], error: false, ...overrides[k] }])) })
    },
  }
  const services = { agents, sessionProjections: projections, sessions: { get: () => session }, sessionPersistence: {},
    weirSettings: { get: () => settings }, jobs: { list: () => [], events: { subscribe(filter, listener) { jobListener = listener; return () => { jobListener = null } } } },
    weirSupervisionEvidence: { tasksFor: evidence, tasksUpdating: agent => (...args) => updates.push([agent, ...args]) },
    'std:timer': { timeout(fire, delay) { const item = { fire, delay }; timers.push(item); return () => { item.cancelled = true } } },
    agentPresets: { serviceFor: () => services.weirTaskExecution },
  }
  const ctx = { agents, get: key => services[key], sessionProjections: projections,
    tools: { register: tool => tools.set(tool.name, tool), get(name, owner) { assert.equal(owner, agent); return tools.get(name) } },
    on(event, handler) { handlers[event] = handler; return () => { delete handlers[event] } },
    emit(type, record) { audit.push({ type, data: record.data }) }, logger: { warn: message => warnings.push(message) },
    reflect: { provide(key, service) { services[key] = service } } }
  agent.ctx = { tools: { ...ctx.tools, guard: () => () => {} } }
  const dispose = apply(ctx, config)
  t.after(dispose)
  const api = services.weirTaskExecution
  handlers['agent/created']?.({ agent })
  function event(type, data) {
    if (type === 'step/start' && data.step) assemble()
    publishing = true
    try { handlers['session/event'](session, { type, data, seq: session.seq++ }) } finally { publishing = false }
  }
  function publish(key = 'timeline') { session.seq++; changed?.(session, key, values[key], session.seq - 1) }
  function insert(message, target = 'nextTurn') {
    agent.inbox[target].push(message)
    handlers['agent/inbox/inserted']?.({ agent, message })
  }
  function assemble() {
    const declarations = [...tools.values()]
    toolStep = { agent, declarations, declares: def => declarations.includes(def) }
    handlers['system-prompt/assemble']({}, { agent, toolStep }, () => {})
    return toolStep
  }
  function start(kind = 'user') {
    const message = agent.inbox.nextTurn.find(item => item.source.kind === kind)
    agent.status = 'running'; agent.inbox = { nextTurn: [], nextStep: [] }; values.todos = null
    event('turn/start', { turn: ++turn })
    if (kind) {
      const input = message ?? { source: { kind }, id: `msg-${turn}` }
      handlers['agent/inbox/claimed']?.({ agent, message: input, turn })
      assemble()
      event('step/start', { turn })
      event('user/message', input)
    }
  }
  function end(reason = rateLimit) { event('turn/end', { turn, reason }); agent.status = 'idle' }
  function boundary(signal = new AbortController().signal) { return handlers['agent/turn-stopping']({ agent, turn, signal }) }
  function begin(name, args) {
    const callId = `call-${++serial}`
    const exec = { agent, toolStep, name, arguments: args, token: {}, callId, rootCallId: callId, definition: tools.get(name), signal: new AbortController().signal }
    event('tool/call', { name, callId, arguments: JSON.stringify(args), turn })
    handlers['tools/pre-execute']?.(exec, () => Promise.resolve({ kind: 'allow' }))
    handlers['tools/execute']?.(exec, () => Promise.resolve())
    return (value, isError = false) => handlers['tools/result'](exec, { value, isError })
  }
  function write(todos = todo) {
    const finish = begin('todo_write', { todos })
    values.todos = todos; event('todo/write', { todos }); publish('todos'); finish({ todos })
  }
  function tree(id = 'A', failed = false) {
    const finish = begin('timeline_tree', { action: 'start', title: 'same' })
    view.trees.push({ id, title: 'same', createdAt: serial, tasks: [] }); view.activeTreeId = id
    publish(); finish({ content: JSON.stringify({ activeTree: id }) }, failed)
  }
  function patch(tasks, { tree = view.activeTreeId, failed, beforeResult, noReceipt } = {}) {
    const finish = begin('timeline_tasks', { tree, tasks })
    const target = view.trees.find(row => row.id === tree)
    const previousAt = target.lastTaskUpdate ?? null
    for (const task of tasks) {
      let previous = target.tasks.find(row => row.id === task.id)
      if (!previous) target.tasks.push(previous = { createdAt: serial, parent: null, note: '', status: 'pending', done: [0, 1] })
      Object.assign(previous, task, { updatedAt: serial })
      if (previous.status === 'done') previous.done = [previous.done[1], previous.done[1]]
    }
    view.activeTreeId = tree
    if (!noReceipt) target.lastTaskUpdate = serial
    beforeResult?.(); publish()
    finish({ receipt: noReceipt ? null : { version: 1, tree, previousAt, at: serial, tasks: tasks.slice(0, 6) }, content: JSON.stringify({ tree }) }, failed)
  }
  const status = () => readStatusProbe('todoDriver', { agent, sessionId: session.id, session })
  const stop = reason => tools.get('stop_continuation').execute({ reason }, { agent })
  start()
  return { api, agent, session, status, handlers, services, tools, values, view, versions, overrides, timers, steers, followups, warnings,
    audit, updates, insert, start, end, begin, tree, patch, publish, write, event, boundary, dispose, stop,
    assemble, stepForCall: () => toolStep, jobEvent: event => jobListener?.(event),
    scope: () => api.autoFor(agent), handoff: () => api.handoffFor(agent) }
}
