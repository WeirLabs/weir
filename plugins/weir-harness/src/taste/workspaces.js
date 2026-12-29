import { SessionQueries } from './session-query.js'
import { basename } from 'node:path'
import { TasteContractError, canonicalText } from './store/contracts.js'
const sessionIdOf = session => session?.id ?? session?.header?.id
const registeredTarget = (registry, item) => ({
  workspaceId: item.id, path: registry.environments.mainDirectory(item.defaultEnvironmentId), title: item.title,
})
const localTarget = path => path ? { workspaceId: null, path, title: basename(path) || 'Workspace' } : null
const missingWorkspace = () => new TasteContractError('WORKSPACE_NOT_FOUND', 'The registered workspace is unavailable.')
const sameTarget = (a, b) => a?.workspaceId === b?.workspaceId && a?.path === b?.path
export class TasteWorkspaces {
  constructor({ getRegistry, agents, sessionQuery }) {
    this.getRegistry = getRegistry
    this.agents = agents
    this.queries = new SessionQueries(sessionQuery)
  }

  registry() { return this.getRegistry() }
  #registered(registry) { return registry?.list().map(item => registeredTarget(registry, item)) ?? [] }

  #member(registry, id) {
    if (id == null) return null
    const members = registry.list().filter(item => item.sessionIds.includes(id))
    return members.length === 1 ? registeredTarget(registry, members[0]) : null
  }

  // Unlike resolveByPath, directory-only routing cannot pick the first owner.
  #unique(registry, path) {
    const hits = this.#registered(registry).filter(target => target.path === path)
    return hits.length === 1 ? hits[0] : null
  }

  targetForSession(session) {
    const registry = this.registry()
    if (!session || (session.header?.delegationDepth ?? 0) > 0 || session.header?.origin === 'subagent') return null
    const member = registry && this.#member(registry, sessionIdOf(session))
    if (member) return member
    const path = this.#paths.get(session.header?.cwd) ?? session.header?.cwd
    if (!path) return null
    if (!registry) return localTarget(path)
    return this.#unique(registry, path)
  }

  request(deadline = performance.now() + 5000) {
    const registry = JSON.stringify(this.registered())
    const checks = [() => this.open() && registry === JSON.stringify(this.registered())]
    const isCurrent = () => checks.every(check => check())
    const check = () => {
      if (performance.now() >= deadline) throw new TasteContractError('TIMEOUT')
      if (!isCurrent()) throw new TasteContractError('STALE')
    }
    const pin = id => {
      const live = () => this.agents?.get?.(id)?.session
      const session = live()
      const version = s => JSON.stringify([s?.header?.id, s?.header?.cwd, s?.header?.delegationDepth,
        s?.header?.origin, s?.header?.createdAt, this.registry() && this.#member(this.registry(), id)])
      const before = version(session)
      checks.push(() => {
        const next = live()
        // Header-only projections have no Session identity. Actual Sessions
        // carry their own id; never adopt a replacement with the same id.
        return (next === session || (session && next && !session.id && !next.id)) && version(next) === before
      })
      return session?.header
    }
    return { deadline, isCurrent, check, pin }
  }

  async targetForId(id, cwd, request = this.request()) {
    const { check, deadline, isCurrent, pin } = request
    check()
    if (id != null && id !== '') {
      id = canonicalText(id, 'sessionId', 128)
      const live = pin(id)
      const member = this.registry() && (live?.delegationDepth ?? 0) < 1 && live?.origin !== 'subagent' && this.#member(this.registry(), id)
      if (member) return member
      let header = live ?? (await this.queries.run('readSession', id, deadline, isCurrent))?.session
      check()
      if (header?.id && header.id !== id) throw new TasteContractError('STALE')
      if (!header || (header.delegationDepth ?? 0) > 0 || header.origin === 'subagent') {
        const lineage = await this.queries.run('traceSession', id, deadline, isCurrent)
        check()
        const root = lineage?.complete === true && lineage.root?.header
        if (root?.id) {
          header = pin(root.id) ?? root
          if ((header.delegationDepth ?? 0) > 0 || header.origin === 'subagent') throw new TasteContractError('SESSION_UNAVAILABLE')
          const owner = this.registry() && this.#member(this.registry(), root.id)
          if (owner) return owner
        } else if (header) throw new TasteContractError('SESSION_UNAVAILABLE')
      }
      if (header) cwd = header.cwd
    }
    const target = await this.resolvePath(cwd, request)
    check()
    return target
  }

  selection(target) {
    if (target?.scope === 'global' && Object.keys(target).length === 1) return null
    if (!target || target.scope !== 'workspace' || Object.keys(target).length !== 2) {
      throw new TasteContractError('INVALID_INPUT', 'Select Global or a registered workspace.')
    }
    const id = canonicalText(target.workspaceId, 'workspaceId', 128)
    const registry = this.registry()
    const item = registry?.get(id)
    if (!item) throw missingWorkspace()
    return registeredTarget(registry, item)
  }

  registered() { return this.registry() ? this.#registered(this.registry()) : null }

  current(target) {
    if (!target) return true
    const registry = this.registry()
    if (target.workspaceId === null) return !registry
    const item = registry?.get(target.workspaceId)
    return Boolean(item && sameTarget(registeredTarget(registry, item), target))
  }

  async resolve(session) {
    const member = this.registry() && this.#member(this.registry(), sessionIdOf(session))
    if (member) return member
    return this.resolvePath(session?.header?.cwd)
  }

  #paths = new Map()
  async resolvePath(cwd, request) {
    if (!cwd) return null
    const registry = this.registry()
    const known = registry && this.#unique(registry, cwd)
    if (known) return known
    const key = JSON.stringify(this.registered())
    const path = await this.realpath(cwd, request)
    request?.check()
    if (!path || key !== JSON.stringify(this.registered())) return null
    if (this.#paths.size >= 128) this.#paths.delete(this.#paths.keys().next().value)
    this.#paths.set(cwd, path)
    return registry ? this.#unique(registry, path) : localTarget(path)
  }
}
