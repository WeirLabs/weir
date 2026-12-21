// Execution is a live grant, not an attribute of a selected/persisted tree.
import { createDispatch } from './dispatch.js'
import { readCut } from './projections.js'

const writers = ['timeline_tree', 'timeline_tasks', 'todo_write']
const same = (a, b) => a.length === b.length && a.every((value, i) => value === b[i])
const covers = (control, path) => control.root === null || path.has(control.root)
const present = (tree, id) => tree.paths.has(id) && !tree.parents.has(id)
const runnable = status => status === 'active' || status === 'pending'
const approved = control => control.status === 'applied' && control.delivery === 'accepted'
const token = () => Symbol('task execution')
const controlsOf = tree => tree.controls.map(c => JSON.stringify([c.id, c.action, c.root]))

export function emptyScope(epoch = null, revoked = true) {
  return { epoch, tree: null, eligible: [], paused: [], active: [], blocked: [], done: [], revoked }
}

// The native progress card is truncated. Correlate the complete patch with
// both projection cuts and the committed result, not the displayed rows.
function committedChanges(before, tree, patches, receipt) {
  if (before?.id !== tree.id || before.createdAt !== tree.createdAt || receipt?.version !== 1 ||
      receipt.tree !== tree.id || !Number.isFinite(receipt.at) || receipt.at !== tree.at ||
      receipt.previousAt !== (before.at ?? null)) return
  const changed = new Map(), ids = new Set()
  for (const patch of patches) {
    const id = patch.id.trim()
    const task = tree.tasks.get(id), previous = before.tasks.get(id)
    if (!task || ids.has(id) || task.updatedAt !== receipt.at || task.createdAt !== (previous?.createdAt ?? receipt.at)) return
    ids.add(id)
    // RC4 trims identifiers and titles, not explanatory text. An explicit
    // done status fills every unit even when the submitted count was partial.
    for (const key of ['parent', 'title', 'note', 'description', 'details', 'mode']) {
      const value = patch[key]
      const expected = key === 'parent' || key === 'title' ? value?.trim() ?? value : value
      if (value !== undefined && task[key] !== expected) return
    }
    const done = patch.done ?? previous?.done ?? [0, 1]
    const status = patch.status ?? (patch.done === undefined ? previous?.status ?? 'pending' :
      done[0] === done[1] ? 'done' : done[0] > 0 ? 'active' : 'pending')
    if (task.status !== status || !same(status === 'done' ? [done[1], done[1]] : done, task.done) ||
        patch.weight !== undefined && patch.weight !== task.timeShare) return
    if (!previous || ['title', 'description', 'details', 'note', 'status', 'parent', 'timeShare', 'remaining', 'mode'].some(k => task[k] !== previous[k]) ||
        !same(task.done, previous.done)) changed.set(id, patch)
  }
  return changed
}

// The public control sequence is append ordered. Supersession on an overlap
// must not release the rest of a wider pause. Only a locally witnessed and
// applied uptake can lift a fence; an old applied resume never grants work.
function paused(tree, id, resumed) {
  if (tree.tasks.get(id).status === 'paused') return true
  const path = tree.paths.get(id)
  let held = false
  for (const control of tree.controls) {
    if (!covers(control, path)) continue
    if (control.action === 'pause') held = true
    else if (approved(control) && resumed.has(control.id)) held = false
  }
  return held
}

// Veto evidence only: a queued notice may arrive before its pause is visible.
// Keep the affected leaf identities, not their paths or an executable grant.
function runnableLeaves(target, tree) {
  const ids = []
  for (const [id, path] of target.paths) {
    if (path === tree.paths.get(id) && present(tree, id) && runnable(tree.tasks.get(id).status)) ids.push(id)
  }
  return ids
}

export function createScope(ctx, agent, invalidate) {
  const dispatch = createDispatch()
  let epoch = token(), version = token(), input = false, owner = null, draft = null, grant = null
  let revoked = false, fault = null, previous, todoValue, writeCount = 0
  const calls = new Map(), seen = new Set(), freshControls = new Set(), resumed = new Set()
  let knownControls = new Set(), resumeRequests = new Set(), staleStep = false
  let pauseResult = false, pendingResume = null, interruptedTree = null
  let freshPause = null, treePause = false
  // An unassigned deep worker can outlive the turn and its grant. Rotate only
  // on a veto, never on ordinary input or a task-level pause.
  let escalationEpoch = token(), queuedEscalation = null
  // Terminal attribution is for inspect() only. Never retain paths or Todo content.
  let terminal = null
  // A queued input retires execution immediately. Remember only which source
  // must remain valid until admission, never the grant or its prompt text.
  // undefined outside the queue, false awaiting late tools, a source once captured, null after veto.
  let queuedSource
  function sourceLost(source, cut) {
    if (source === 'timeline') return !cut.view || !same(previous.definitions, cut.definitions)
    return source === 'todo' && (cut.todos === undefined || previous.todo !== cut.todo || (!previous.timeline && cut.timeline))
  }
  function targetChanged(target, tree) {
    return target && (target.id !== tree?.id || target.createdAt !== tree.createdAt)
  }
  function terminalSource(cut) {
    if (!terminal || cut.planning !== false || sourceLost(terminal.source, cut)) return null
    return terminal.source === 'timeline' && targetChanged(terminal, cut.view.selected) ? null : terminal.source
  }

  function touch(replace = false) {
    if (replace) epoch = token()
    version = token()
    pendingResume = null
    invalidate()
  }
  function revoke(reason, transition = false) {
    revoked = !!owner || !!grant || revoked
    if (reason) {
      dispatch.clear()
      escalationEpoch = token()
    }
    owner = draft = grant = todoValue = null
    if (!transition) calls.clear()
    else for (const [key, call] of calls) {
      // A single observed transition may belong to the executing start or
      // explicit cross-tree write. A second change is ambiguous (including ABA).
      if (call.selected || call.conflict || call.name === 'todo_write') calls.delete(key)
      else call.selected = transition
    }
    fault = reason
    touch(true)
  }
  function reset() {
    dispatch.reset()
    queuedSource = undefined
    input = true
    queuedEscalation = null
    terminal = null
    treePause = freshPause === 'tree'
    pauseResult = freshPause !== null
    freshPause = null
    interruptedTree = null
    revoked = false
    owner = draft = grant = todoValue = fault = null
    resumeRequests = new Set(freshControls)
    freshControls.clear()
    calls.clear()
    touch(true)
  }
  function interrupt(kind = 'invalid') {
    const queued = kind === 'queued'
    // Queueing retires the main grant, not an already valid unbound dispatch.
    // Repeated inserts must never capture a replacement epoch after a veto.
    if (queued && input) queuedEscalation = describe(previous).scope.escalationEpoch
    // The first insertion can precede any committed input or tool registration.
    if (queued && queuedSource === undefined) {
      if (currentSource(previous) && previous.planning === false) queuedSource = preferred(previous)
      else queuedSource = input ? null : false
    }
    input = false
    terminal = (kind === 'terminal' || kind === 'freeze') && owner ? { source: owner, id: grant?.id, createdAt: grant?.createdAt } : null
    if (queued && grant) interruptedTree = { id: grant.id, createdAt: grant.createdAt, leaves: runnableLeaves(grant, previous.view.selected) }
    if (queued) dispatch.reset()
    else {
      if (kind === 'freeze') dispatch.reset()
      else dispatch.clear()
      queuedSource = undefined
      escalationEpoch = token()
      interruptedTree = null
      freshPause = null
      freshControls.clear()
    }
    resumeRequests.clear()
    revoke(null)
  }
  function newTurn() {
    calls.clear()
    pendingResume = null
    sample()
    staleStep = false
    if (owner === 'todo') { owner = todoValue = null; touch(true) }
  }

  function sample(targetTree = undefined) {
    const cut = readCut(ctx, agent, previous?.view, targetTree)
    if (terminal && !terminalSource(cut)) terminal = null
    const tree = cut.view?.selected
    if (cut.view) {
      const ids = new Set()
      const target = grant ?? interruptedTree
      if (target && !targetChanged(target, tree)) {
        const pauses = tree.controls.filter(c => c.action === 'pause' && !knownControls.has(c.id))
        if (pauses.some(c => c.root === null)) {
          freshPause = 'tree'
          escalationEpoch = token()
        } else if (pauses.length && !freshPause) {
          const leaves = target.leaves ?? runnableLeaves(target, tree)
          if (leaves.some(id => present(tree, id) && pauses.some(c => covers(c, tree.paths.get(id)))) &&
              leaves.every(id => present(tree, id) && paused(tree, id, resumed))) freshPause = 'branch'
        }
      }
      for (const candidate of cut.view.trees.values()) for (const control of candidate.controls) {
        ids.add(control.id)
        if (previous?.view && !knownControls.has(control.id) && control.action === 'resume' && control.status === null) freshControls.add(control.id)
      }
      knownControls = ids
    }
    // Compare a captured source before advancing previous, including same-name replacements.
    if (queuedSource === false) {
      if (cut.planning === false && currentSource(cut)) queuedSource = preferred(cut)
    } else if (queuedSource && (cut.planning !== false || sourceLost(queuedSource, cut) || targetChanged(interruptedTree, tree))) {
      queuedSource = null
    }
    const lost = sourceLost(owner, cut)
    const prior = previous
    previous = cut
    if (prior) {
      const changed = !same(prior.definitions, cut.definitions) || prior.todo !== cut.todo
      const policy = cut.planning !== prior.planning
      if (changed || policy) staleStep = true
      if (policy || changed || prior.view && !cut.view || targetChanged(interruptedTree, tree)) escalationEpoch = token()
      if (lost || cut.planning !== false && owner) revoke(cut.planning ? 'plan' : 'source')
      else if (policy || changed) {
        calls.clear()
        if (!cut.view || !same(prior.definitions, cut.definitions)) draft = null
        touch()
      }
    }
    if (dispatch.goal && (targetChanged(dispatch.goal, tree) || cut.planning !== false || !same(prior.definitions, cut.definitions) ||
        !same(controlsOf(prior.view.selected), controlsOf(tree).slice(0, prior.view.selected.controls.length)))) {
      dispatch.clear()
      invalidate()
    }
    if (draft && (draft.id !== tree?.id || draft.createdAt !== tree.createdAt)) draft = null
    if (targetChanged(grant, tree)) revoke('scope', tree?.id ?? false)
    if (grant) {
      const controls = controlsOf(tree)
      if (!same(grant.controls, controls.slice(0, grant.controls.length))) revoke('projection')
      else {
        let narrowed = false
        for (const [id, path] of grant.paths) {
          if (path !== tree.paths.get(id)) {
            grant.paths.delete(id)
            narrowed = true
          }
        }
        if (narrowed || controls.length !== grant.controls.length) {
          grant.controls = controls
          touch()
        }
      }
    }
    if (resumed.size) {
      for (const id of resumed) if (!tree?.controls.some(c => c.id === id && approved(c))) resumed.delete(id)
    }
    if (pendingResume) settleResume(tree)
    if (dispatch.observe(tree, restriction, calls.size)) invalidate()
    return cut
  }
  function take(tree, allowed, whole = false, control = undefined, explicitOnly = []) {
    dispatch.take(tree, [...allowed, ...explicitOnly], control)
    grant = { id: tree.id, createdAt: tree.createdAt, whole, controls: controlsOf(tree),
      paths: new Map([...allowed].map(id => [id, tree.paths.get(id)])) }
    freshPause = null
    treePause = pauseResult = false
    owner = 'timeline'; fault = draft = todoValue = null; revoked = false
    touch(true)
  }
  // On RC2 the official edit can be applied by the model before the client
  // commits delivery. Retain only that call's bounded candidate until ack.
  function settleResume(tree) {
    const candidate = pendingResume
    const control = tree?.controls.find(c => c.id === candidate.control)
    if (!control || control.status !== 'applied' || control.delivery === 'unknown' || tree.id !== candidate.tree ||
      tree.createdAt !== candidate.createdAt || tree.at !== candidate.at || !same(controlsOf(tree), candidate.controls)) {
      pendingResume = null
      return
    }
    if (!approved(control)) return
    pendingResume = null
    const allowed = new Set()
    for (const [id, path] of candidate.paths) {
      if (tree.paths.get(id) === path) allowed.add(id)
    }
    const released = new Set([...resumed, control.id])
    if (!candidate.started.some(id => allowed.has(id) && present(tree, id) &&
      tree.tasks.get(id).status === 'active' && !paused(tree, id, released))) return
    resumed.add(control.id)
    const roots = [...candidate.roots].filter(([id, path]) => tree.paths.get(id) === path && present(tree, id))
    take(tree, allowed, false, control, roots.map(([id]) => id))
  }
  // Reporting must never trigger cancellation, evidence collection effects or
  // delegation listeners. Revalidate the projection without committing a change.
  function inspect() {
    const cut = readCut(ctx, agent, previous?.view)
    const tree = cut.view?.selected
    if (sourceLost(owner, cut) || targetChanged(grant, tree)) {
      return { cut, scope: emptyScope(epoch), source: null, todos: null, problem: 'source' }
    }
    const read = describe(cut)
    return terminal ? { ...read, source: terminalSource(cut) } : read
  }
  function preferred(cut) {
    return cut.timeline ? (cut.view ? 'timeline' : null) : cut.todo && cut.todos !== undefined && !cut.partial ? 'todo' : null
  }
  function currentSource(cut, queued = false) {
    if (fault || cut.planning === null || revoked && !queued) return null
    return owner ?? preferred(cut)
  }
  function guidance(step) {
    const cut = readCut(ctx, agent, previous?.view)
    if (cut.planning !== false || cut.partial || queuedSource === null ||
        sourceLost(owner ?? queuedSource, cut) || targetChanged(grant ?? interruptedTree, cut.view?.selected)) return null
    const source = currentSource(cut, !!queuedSource)
    if (source === 'timeline') return cut.definitions.every(def => step.declares(def)) ? source : null
    return source === 'todo' && step.declares(cut.todo) ? source : null
  }
  function restriction(tree, id) {
    if (tree.parents.has(id)) return 'NOT_LEAF'
    if (!tree.paths.has(id)) return 'NOT_RUNNABLE'
    const control = tree.controls.findLast(c => covers(c, tree.paths.get(id)))
    if (control?.action === 'resume' && !resumed.has(control.id) && (control.status === null || control.status === 'applied')) return 'CONTROL_PENDING'
    if (paused(tree, id, resumed)) return 'PAUSED'
    if (!runnable(tree.tasks.get(id).status)) return 'NOT_RUNNABLE'
  }
  function describe(cut) {
    const source = currentSource(cut)
    const problem = cut.planning === null ? 'projection' : fault ?? (!source && (cut.partial || cut.timeline || cut.todo) ? 'source' : null)
    const scope = emptyScope(epoch, revoked || !!problem || !input || cut.planning !== false)
    const pending = []
    if (grant && !problem && input) {
      const tree = cut.view.selected
      scope.tree = tree.id
      for (const id of grant.paths.keys()) {
        if (!present(tree, id)) continue
        const { status } = tree.tasks.get(id)
        if (paused(tree, id, resumed)) scope.paused.push(id)
        else if (status === 'pending') pending.push(id)
        else scope[status].push(id)
      }
      scope.eligible = [...scope.active, ...pending]
      if (!grant.paths.size) scope.revoked = true
    }
    const todos = owner === 'todo' && JSON.stringify(cut.todos) === todoValue ? cut.todos : null
    // A fresh whole-tree veto applies even before the grant is reset. It
    // must not follow a new delegation made after an independent question.
    const queued = queuedEscalation === escalationEpoch && cut.planning === false
    scope.escalationEpoch = (scope.revoked && !queued) || treePause || freshPause === 'tree' ? null : escalationEpoch
    const reason = cut.planning ? 'PLAN_RESTRICTED' : !cut.view || cut.planning === null ? 'SOURCE_UNAVAILABLE' :
      !input || owner === 'todo' ? 'NO_LIVE_GOAL' : null
    const assignment = dispatch.snapshot(cut.view?.selected, reason, restriction)
    for (const value of Object.values(scope)) if (Array.isArray(value)) Object.freeze(value)
    Object.freeze(scope)
    return { source, scope, assignment, pending, todos, problem, version, cut, pauseResult: !owner && (freshPause !== null || pauseResult) }
  }
  function begin(exec, mode) {
    if (mode === 'delivery' && exec.name !== 'todo_write' && (exec.name !== 'timeline_tasks' || !dispatch.goal)) return
    if (!writers.includes(exec.name) || !input || !exec.callId || exec.parent || exec.rootCallId !== exec.callId) return
    const cut = sample(typeof exec.arguments?.tree === 'string' ? exec.arguments.tree.trim() : undefined)
    const def = exec.name === 'todo_write' ? cut.todo : cut.definitions[writers.indexOf(exec.name)]
    if (staleStep || cut.planning !== false || !def || def !== exec.definition || !exec.token || exec.name !== 'todo_write' && seen.has(exec.callId)) return
    if (exec.name !== 'todo_write') seen.add(exec.callId)
    if (calls.size) for (const other of calls.values()) other.conflict = true
    const accept = exec.name === 'timeline_tasks' && dispatch.goal
      ? ctx.get('weirSupervisionEvidence')?.tasksUpdating?.(agent, describe(cut).assignment) : undefined
    calls.set(exec.token, { name: exec.name, id: exec.callId, args: exec.arguments, cut, writeCount, mode, accept,
      step: exec.toolStep, definition: def, conflict: !!calls.size })
  }
  function finish(exec, result) {
    const call = calls.get(exec.token)
    if (!call) return
    const after = sample()
    if (!calls.delete(exec.token) || call.conflict || call.id !== exec.callId || exec.signal.aborted ||
        call.step !== exec.toolStep || call.definition !== exec.definition || exec.parent || exec.rootCallId !== call.id ||
        call.name !== exec.name || result?.isError !== false || !result.value || after.planning !== false || !input) return
    const { args, cut } = call
    if (call.name === 'todo_write') {
      if (owner === 'timeline' || after.partial || after.todos == null || writeCount !== call.writeCount + 1) return
      const expected = args.todos.map(item => ({ content: item.content.trim(), status: item.status }))
      if (JSON.stringify(expected) !== JSON.stringify(after.todos) || JSON.stringify(result.value.todos) !== JSON.stringify(expected)) return
      const replace = owner !== 'todo'
      dispatch.clear()
      owner = 'todo'; fault = null; revoked = false; todoValue = JSON.stringify(expected)
      touch(replace)
      return
    }
    const tree = after.view?.selected
    if (!tree || !cut.view || call.selected && call.selected !== tree.id) return
    const value = JSON.parse(result.value.content)
    if (call.name === 'timeline_tree') {
      if (args.action === 'start' && tree.id === value.activeTree && !cut.view.trees.has(tree.id) && !tree.tasks.size) {
        draft = { id: tree.id, createdAt: tree.createdAt, members: new Map() }
      }
      return
    }
    const before = cut.view.trees.get(args.tree?.trim() ?? cut.view.selected?.id)
    if (value.tree !== tree.id) return
    const changed = committedChanges(before, tree, args.tasks, result.value.receipt)
    if (!changed?.size) return
    if (call.mode !== 'automatic') {
      if (call.mode === 'shell') dispatch.extend(before, tree, changed, false)
      updated(after, call.accept, changed)
      return
    }
    // Control notifications have user provenance but no durable message-to-
    // annotation link. Record actual work stopped by this call separately
    // from authority; just reading a previously paused tree is not a pause.
    if (!owner && [...changed].some(([id, patch]) => patch.status === 'paused' &&
      before.tasks.get(id)?.status !== 'paused' && present(tree, id) &&
      tree.controls.some(c => c.action === 'pause' && c.status !== 'superseded' && covers(c, tree.paths.get(id))))) {
      pauseResult = true
      touch()
    }
    if (draft) {
      // A successful draft can contain earlier pending batches. Neither a
      // failed write left in storage nor an external insertion joins it.
      for (const id of changed.keys()) {
        if (!before.tasks.has(id) && tree.paths.has(id)) draft.members.set(id, tree.paths.get(id))
      }
    }
    const stable = [...changed].filter(([id]) => !before.tasks.has(id) || before.paths.get(id) === tree.paths.get(id))
    const started = stable.filter(([id, patch]) => present(tree, id) && tree.tasks.get(id).status === 'active' &&
      (patch.status === 'active' || patch.done) && (before.tasks.get(id)?.status !== 'active' ||
        patch.note?.trim() && before.tasks.get(id)?.note !== patch.note))
    const previousGrant = grant
    if (!grant && started.length) {
      const explicit = stable.filter(([id, patch]) => present(tree, id) && runnable(patch.status) && patch.note?.trim())
      const controls = tree.controls.filter(control => control.action === 'resume' && resumeRequests.has(control.id))
      const allowed = new Set()
      if (resumeRequests.size) {
        for (const control of controls) {
          const prior = before.controls.find(c => c.id === control.id)
          if (prior?.status !== null || prior.delivery === 'unknown' || prior.root !== control.root ||
            control.status !== 'applied' || control.delivery === 'unknown') continue
          const paths = new Map()
          for (const [id, path] of tree.paths) {
            if (covers(control, path) && before.paths.get(id) === path) paths.set(id, path)
          }
          const ids = started.map(([id]) => id).filter(id => paths.has(id))
          if (!ids.length) continue
          // Only an existing path can anchor a resume. Capture this receipt's
          // new descendants and dispatch-only roots until delivery is confirmed.
          const roots = new Map()
          for (const id of changed.keys()) {
            const path = tree.paths.get(id)
            if (!before.tasks.has(id) && path && covers(control, path)) {
              if (path.parent) paths.set(id, path)
              else roots.set(id, path)
            }
          }
          pauseResult = true
          touch()
          pendingResume = { control: control.id, tree: tree.id, createdAt: tree.createdAt, at: tree.at,
            controls: controlsOf(tree), started: ids, paths, roots }
          settleResume(tree)
          break
        }
      } else if (draft) {
        for (const [id, path] of draft.members) {
          if (tree.paths.get(id) === path) allowed.add(id)
        }
      } else if (started.some(([id, patch]) => patch.status === 'active' && patch.note?.trim())) {
        for (const [id] of explicit) if (dispatch.inside(tree.paths.get(id))) allowed.add(id)
      }
      if (started.some(([id]) => allowed.has(id) && !paused(tree, id, resumed))) {
        take(tree, allowed, !!draft)
      }
    }
    if (grant || !resumeRequests.size) dispatch.extend(before, tree, changed, !!previousGrant)
    if (!grant) { updated(after, call.accept, changed); return }
    // New decomposition may inherit membership, never a moved historical node.
    for (const id of changed.keys()) {
      if (before.tasks.has(id) || !tree.paths.has(id)) continue
      const path = tree.paths.get(id)
      let ancestor = path.parent
      while (ancestor && !before.tasks.has(ancestor.id) && changed.has(ancestor.id)) ancestor = ancestor.parent
      if (ancestor ? grant.paths.has(ancestor.id) : grant.whole) grant.paths.set(id, path)
    }
    updated(after, call.accept, changed)
    if ([...changed.keys()].some(id => grant.paths.has(id))) touch()
  }
  function updated(after, accept, changed) {
    if (!dispatch.goal) return
    const { assignment } = describe(after)
    const ids = [...changed.keys()].filter(id => assignment.task?.(id)?.identity)
    if (ids.length) accept?.(assignment, ids)
  }
  return { sample, inspect, guidance, step: () => { calls.clear(); sample(); staleStep = false }, begin, finish, reset, interrupt, newTurn, wrote: () => { writeCount++ },
    get goalEpoch() { return input ? dispatch.epoch : null },
    read: () => describe(sample()), get version() { return version } }
}
