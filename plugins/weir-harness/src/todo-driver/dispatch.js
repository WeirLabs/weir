// Membership is local to a live goal, not a property of the selected tree.
// The path token survives a request change, the request token does not. A
// permit additionally expires on any observed interruption of a leaf's work.
export function createDispatch() {
  let goal, request, limit
  const members = new Map()
  const displaced = new Set()

  function reset() { request = Symbol('request') }
  function clear() {
    goal = limit = null
    members.clear()
    displaced.clear()
    reset()
  }
  function inside(path) {
    if (!limit) return true
    for (let node = path; node; node = node.parent) if (node === limit) return true
    return false
  }
  function add(tree, id) {
    const path = tree.paths.get(id)
    if (!path || !inside(path) || displaced.has(id)) return
    const member = members.get(id)
    if (member) member.declared = true
    else members.set(id, { path, permit: Symbol('leaf'), declared: true })
  }
  function take(tree, allowed, control) {
    if (control) limit = control.root === null ? null : tree.paths.get(control.root)
    goal = { id: tree.id, createdAt: tree.createdAt }
    // A narrower uptake limits future dispatch, not an assignment already
    // accepted in this request. A directed control is a hard limit on both.
    for (const member of members.values()) member.declared = false
    for (const id of allowed) add(tree, id)
  }
  function extend(before, tree, changed, historical) {
    if (!goal || goal.closed) return
    for (const [id, patch] of changed) {
      const path = tree.paths.get(id)
      if (!path || tree.parents.has(id)) continue
      if (!before.tasks.has(id) || historical && before.paths.get(id) === path &&
          ['active', 'pending'].includes(patch.status) && patch.note?.trim()) add(tree, id)
    }
  }
  function observe(tree, restriction, writing) {
    if (!goal) return false
    let changed = false, open = false
    for (const [id, member] of members) {
      if (tree.paths.get(id) !== member.path) {
        members.delete(id)
        displaced.add(id)
        changed = true
        continue
      }
      if (!tree.parents.has(id) && tree.tasks.get(id).status !== 'done') open = true
      const reason = inside(member.path) ? restriction(tree, id) : 'OUT_OF_SCOPE'
      if (reason !== member.reason) {
        member.reason = reason
        member.permit = Symbol('leaf')
        changed = true
      }
    }
    if (!writing && !open && !goal.closed) {
      goal.closed = true
      changed = true
    }
    return changed
  }
  function snapshot(tree, reason, restriction) {
    if (!goal || reason || goal.id !== tree?.id || goal.createdAt !== tree.createdAt) {
      return Object.freeze({ reason: reason ?? 'NO_LIVE_GOAL' })
    }
    // No mutable projection or path escapes the driver, including via closures.
    const entries = new Map()
    for (const [id, task] of tree.tasks) {
      const member = members.get(id)
      const path = tree.paths.get(id)
      const moved = displaced.has(id) || member && member.path !== path
      const denial = moved ? 'IDENTITY_CHANGED' : restriction(tree, id) ?? (!member || !inside(path) ? 'OUT_OF_SCOPE' : null)
      entries.set(id, Object.freeze({ reason: denial, declared: !!member?.declared,
        identity: member && !moved && !tree.parents.has(id) ? path.identity : null,
        permit: denial ? null : member.permit }))
    }
    return Object.freeze({ epoch: request, tree: tree.id, closed: !!goal.closed, task: id => entries.get(id) })
  }
  return { take, extend, observe, snapshot, reset, clear, inside,
    get goal() { return goal }, get epoch() { return goal && !goal.closed ? request : null } }
}
