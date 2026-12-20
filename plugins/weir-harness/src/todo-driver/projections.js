// RC2 wire views, not the private reducers or a historical fallback.
const versions = { plan: 5, todos: 2, timeline: 9, userQuestions: 2 }
export const timelineTools = ['timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read']
const statuses = new Set(['active', 'pending', 'blocked', 'paused', 'done', 'retired'])
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 80 && value.trim() === value

// Reuse a path only when the node and its entire ancestry still match.
class TaskPath {
  constructor(task, parent) {
    this.id = task.id
    this.createdAt = task.createdAt
    this.parent = parent
  }
  *[Symbol.iterator]() {
    for (let part = this; part; part = part.parent) yield part.id
  }
  has(id) {
    for (const current of this) if (current === id) return true
    return false
  }
}

function indexTree(tree, previous) {
  if (!id(tree?.id) || !Number.isFinite(tree.createdAt) || !Array.isArray(tree.tasks)) return null
  const tasks = new Map(), parents = new Set(), paths = new Map()
  for (const task of tree.tasks) {
    if (!id(task?.id) || tasks.has(task.id) || !statuses.has(task.status) ||
        !Number.isFinite(task.createdAt) || typeof task.note !== 'string' ||
        !Array.isArray(task.done) || task.done.length !== 2 || !task.done.every(Number.isFinite) ||
        task.done[0] < 0 || task.done[1] <= 0 || task.done[0] > task.done[1]) return null
    tasks.set(task.id, task)
    if (task.status !== 'retired') parents.add(task.parent)
  }
  // Validate each parent edge once. Paths share their suffixes; a deep
  // chain must not allocate a full ancestor set for every leaf on every read.
  for (const task of tasks.values()) {
    if (task.status === 'retired' || paths.has(task.id)) continue
    const chain = new Set()
    let next = task
    while (!paths.has(next.id)) {
      if (next.status === 'retired' || chain.has(next.id)) return null
      chain.add(next.id)
      if (next.parent === null) break
      next = tasks.get(next.parent)
      if (!next) return null
    }
    for (const key of [...chain].reverse()) {
      const node = tasks.get(key), parent = paths.get(node.parent), prior = previous?.paths?.get(key)
      paths.set(key, prior?.createdAt === node.createdAt && prior.parent === parent ? prior : new TaskPath(node, parent))
    }
  }
  return { id: tree.id, createdAt: tree.createdAt, at: tree.lastTaskUpdate, tasks, parents, paths, controls: [] }
}

function timelineOf(view, targetTree, previous) {
  if (!Array.isArray(view?.trees) || !Array.isArray(view.annotations) || view.annotations.length > 512) return null
  const trees = new Map(), notes = new Set()
  for (const tree of view.trees) {
    if (!id(tree?.id) || trees.has(tree.id)) return null
    // The active tree and an explicit cross-tree write target are the only
    // trees whose tasks matter. Retain control identities for all other trees
    // so selecting one later cannot make an old resume look new.
    const indexed = tree.id === view.activeTreeId || tree.id === targetTree
      ? indexTree(tree, previous?.trees.get(tree.id)) : { controls: [] }
    if (!indexed) return null
    trees.set(tree.id, indexed)
  }
  for (const note of view.annotations) {
    if (!id(note?.id) || notes.has(note.id)) return null
    notes.add(note.id)
    if (note.control === undefined) continue
    const { target, control } = note
    const tree = trees.get(target?.tree)
    if (!tree || !['task', 'tree'].includes(target.kind) || (target.kind === 'task' && (!id(target.task) || tree.tasks?.has(target.task) === false)) ||
        !['resume', 'pause'].includes(control?.action) || !['sending', 'accepted', 'unknown'].includes(control.delivery) ||
        !(control.outcome === null || ['applied', 'superseded', 'completed', 'answered', 'unavailable'].includes(control.outcome?.status))) return null
    tree.controls.push({ id: note.id, root: target.kind === 'tree' ? null : target.task, action: control.action,
      delivery: control.delivery, status: control.outcome?.status ?? null })
  }
  if (view.activeTreeId === null ? trees.size : !trees.has(view.activeTreeId)) return null
  return { trees, selected: trees.get(view.activeTreeId) }
}

function validTodos(value) {
  return value === null || Array.isArray(value) && value.every(item => typeof item?.content === 'string' && item.content.trim() &&
    ['pending', 'in_progress', 'completed'].includes(item.status))
}

export function readCut(ctx, agent, previous, targetTree = undefined) {
  const { session } = agent
  try {
    const modes = ctx.get('weirModes')
    const tool = name => modes?.toolAllowedFor?.(agent, name) === false ? undefined : ctx.tools.get(name, agent)
    const todo = tool('todo_write')
    const definitions = timelineTools.map(tool)
    const timeline = definitions.every(Boolean)
    const partial = !timeline && definitions.some(Boolean)
    const disabled = modes?.todoDriverEnabledFor(agent) === false
    const keys = ['plan', 'userQuestions']
    if (timeline) keys.push('timeline')
    if (todo) keys.push('todos')
    const projections = ctx.get('sessionProjections')
    const seq = session.seq - 1
    let snapshot
    try { snapshot = projections.getProjections(session, keys) } catch { /* isolate a failed view */ }
    const cell = key => {
      try {
        const cut = !snapshot || snapshot.error !== undefined ? projections.getProjections(session, [key]) : snapshot
        const meta = cut.meta[key]
        if (cut.error === undefined && meta?.registered === true && meta.error === false && meta.stateVersion === versions[key] &&
            meta.seq === seq && cut.asOfSeq === seq && Number.isSafeInteger(seq)) return cut.values[key]
      } catch { /* Unrelated stopped units cannot veto a healthy owner. */ }
    }
    const plan = cell('plan'), questions = cell('userQuestions')
    const planning = typeof plan?.active === 'boolean' && typeof plan.pending === 'boolean' ? plan.active || plan.pending : null
    const interaction = Array.isArray(questions?.active) ? questions.active.length > 0 : null
    const todos = todo && cell('todos')
    const durable = timeline && ctx.get('sessions')?.get(session.id) === session && !!ctx.get('sessionPersistence')
    const view = durable ? timelineOf(cell('timeline'), targetTree, previous) : null
    if (session.seq - 1 !== seq) throw Error('Projection cut moved')
    return { planning, disabled, interaction, todo, definitions, timeline, partial, view,
      todos: validTodos(todos) ? todos : undefined, stop: !!tool('stop_continuation') }
  } catch { return { planning: null, definitions: [] } }
}
