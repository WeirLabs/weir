import { TasteContractError } from './store/contracts.js'

export function candidates({ owners, bindings }, targets) {
  const bound = new Set(bindings.filter(b => targets ? targets.some(t => t.path === b.path &&
    (t.workspaceId === b.workspaceId || (b.workspaceId === null && b.source !== 'git'))) : b.workspaceId === null).map(b => b.ownerId))
  return [...Map.groupBy(owners, o => o.gitHint ?? o.ownerId)].flatMap(([key, group]) =>
    key.startsWith('repo_') && group.length === 1 && !bound.has(group[0].ownerId) ? group : [])
}

export class Matching {
  #generation = 0
  #flight
  #hints = new Set()
  #disputed = new Set()
  #state = 'idle'
  constructor(storage, workspaces) {
    this.storage = storage
    this.workspaces = workspaces
  }
  get status() { return { state: this.#state, generation: this.#generation, retryable: ['idle', 'unavailable'].includes(this.#state) } }

  decorate(target, ownerId) {
    if (!target || !ownerId || this.#hints.size >= 16) return
    const job = this.storage.probe('workspaceGit', target.path, { preheat: true }).then(result => {
      if (result?.status === 'match') return this.storage.run('tasteHint', { target, ownerId, hint: result.hint },
        { isCurrent: () => this.workspaces.current(target) })
    }).catch(() => {}).finally(() => this.#hints.delete(job))
    this.#hints.add(job)
  }
  flushHints() { return Promise.all(this.#hints) }

  run(session, existingOnly = false) {
    const targets = this.workspaces.registered()
    const registryKey = JSON.stringify(targets)
    const key = JSON.stringify([registryKey, targets ? null : session?.header?.cwd, this.storage.snapshot?.version])
    if (this.#flight?.key === key) return this.#flight.promise
    const generation = ++this.#generation
    this.#state = 'loading'
    const deadline = performance.now() + 5000
    const isCurrent = () => generation === this.#generation && registryKey === JSON.stringify(this.workspaces.registered())
    const prior = this.#flight?.promise
    const promise = (async () => {
      if (prior) await prior.catch(() => {})
      if (!isCurrent()) return
      if (!await this.storage.ready(existingOnly, deadline)) return true
      const options = { isCurrent, deadline, refresh: true }
      const snapshot = await this.storage.run('tastePrepare', { targets }, options)
      const local = session && !targets ? await this.workspaces.resolve(session) : null
      const pending = candidates(snapshot, targets)
      if (!pending.length) { this.#disputed.clear(); return true }
      const roots = targets ?? (local ? [local] : [])
      if (!roots.length) return !session
      const results = []
      for (const target of roots) {
        const timeoutMs = Math.min(500, deadline - performance.now())
        if (timeoutMs <= 0 || !isCurrent()) return false
        const result = await this.storage.probe('workspaceGit', target.path, { timeoutMs, generation, isCurrent })
        if (!result || result.status === 'unknown') return false
        results.push({ target, ...result })
      }
      await this.storage.run('tasteMatch', { snapshot, targets, results }, options)
      if (!isCurrent()) return false
      const requested = new Set(pending.map(owner => owner.gitHint ?? owner.ownerId))
      this.#disputed = new Set(results.filter(row => requested.has(row.hint)).map(row => row.target.path))
      return true
    })().then(ok => {
      if (generation === this.#generation) this.#state = ok && isCurrent() ? 'ready' : 'unavailable'
    }, error => {
      if (generation === this.#generation) this.#state = 'unavailable'
      if (!['STALE', 'DENIED'].includes(error.code)) throw error
    }).finally(() => { if (generation === this.#generation) this.#flight = undefined })
    this.#flight = { key, promise }
    return promise
  }

  uncertain(target) {
    const snapshot = this.storage.snapshot
    return !snapshot || (!snapshot.bindings.some(b => b.path === target?.path && b.workspaceId === target?.workspaceId) &&
      candidates(snapshot, this.workspaces.registered()).length > 0 && (this.#state !== 'ready' || this.#disputed.has(target?.path)))
  }

  async confirm(target, session) {
    if (!target) return
    if (this.storage.snapshot?.bindings.some(b => b.path === target.path && b.workspaceId === target.workspaceId)) return
    await this.storage.ready()
    if (!candidates(this.storage.snapshot, this.workspaces.registered()).length) return
    await this.run(session)
    if (this.uncertain(target)) throw new TasteContractError('WORKSPACE_NOT_FOUND', 'Workspace association is not confirmed.')
  }
}
