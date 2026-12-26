import { basename } from 'node:path'
import { TasteContractError, canonicalText } from './store/contracts.js'
const sessionIdOf = session => session?.id ?? session?.header?.id
const registeredTarget = item => ({ workspaceId: item.id, path: item.path, title: item.title })
const localTarget = path => path ? { workspaceId: null, path, title: basename(path) || 'Workspace' } : null
const missingWorkspace = () => new TasteContractError('WORKSPACE_NOT_FOUND', 'The registered workspace is unavailable.')
const sameTarget = (a, b) => a?.workspaceId === b?.workspaceId && a?.path === b?.path
export class TasteWorkspaces {
  constructor({ getRegistry, agents, sessionQuery }) {
    this.getRegistry = getRegistry
    this.agents = agents
    this.sessionQuery = sessionQuery
  }

  registry() { return this.getRegistry() }
  #registered(registry) { return registry?.list().map(registeredTarget) ?? [] }

  #member(registry, id) {
    if (id == null) return null
    const members = registry.list().filter(item => item.sessionIds.includes(id))
    return members.length === 1 ? registeredTarget(members[0]) : null
  }

  // Prompt variables are synchronous. Registry paths already use realpath;
  // an exact canonical match is the synchronous sibling of resolveByPath.
  targetForSession(session) {
    const registry = this.registry()
    if (!session || (session.header?.delegationDepth ?? 0) > 0 || session.header?.origin === 'subagent') return null
    const member = registry && this.#member(registry, sessionIdOf(session))
    if (member) return member
    const path = this.#paths.get(session.header?.cwd) ?? session.header?.cwd
    if (!path) return null
    if (!registry) return localTarget(path)
    return this.#registered(registry).find(target => target.path === path) ?? null
  }

  async #rootHeader(id) {
    const live = this.agents?.get?.(id)?.session?.header
    const header = live ?? (await this.sessionQuery?.readSession?.(id))?.session
    if (header && (header.delegationDepth ?? 0) < 1 && header.origin !== 'subagent') return { id, header }
    const lineage = await this.sessionQuery?.traceSession?.(id)
    return lineage?.complete && lineage.root?.header ? { id: lineage.root.header.id, header: lineage.root.header } : null
  }

  async targetForId(id, cwd) {
    const registry = this.registry()
    if (typeof id === 'string' && id) {
      try {
        const live = this.agents?.get?.(id)?.session?.header
        const member = registry && (live?.delegationDepth ?? 0) < 1 && live?.origin !== 'subagent' && this.#member(registry, id)
        if (member) return member
        const root = await this.#rootHeader(id)
        if (root) {
          const rootMember = registry && this.#member(registry, root.id)
          if (rootMember) return rootMember
          cwd = root.header.cwd
        } else if (cwd === undefined || this.agents?.get?.(id)?.session) return null
      } catch { return null }
    }
    return this.resolvePath(cwd)
  }

  selection(target) {
    if (target?.scope === 'global' && Object.keys(target).length === 1) return null
    if (!target || target.scope !== 'workspace' || Object.keys(target).length !== 2) {
      throw new TasteContractError('INVALID_INPUT', 'Select Global or a registered workspace.')
    }
    const id = canonicalText(target.workspaceId, 'workspaceId', 128)
    const item = this.registry()?.get(id)
    if (!item) throw missingWorkspace()
    return registeredTarget(item)
  }

  registered() { return this.registry() ? this.#registered(this.registry()) : null }

  current(target) {
    if (!target) return true
    const registry = this.registry()
    return target.workspaceId === null ? !registry : registry?.get(target.workspaceId)?.path === target.path
  }

  async resolve(session) {
    const member = this.registry() && this.#member(this.registry(), sessionIdOf(session))
    if (member) return member
    return this.resolvePath(session?.header?.cwd)
  }

  #paths = new Map()
  async resolvePath(cwd) {
    if (!cwd) return null
    const registry = this.registry()
    const known = registry && this.#registered(registry).find(target => target.path === cwd)
    if (known) return known
    const key = JSON.stringify(this.registered())
    const path = await this.realpath(cwd)
    if (!path || key !== JSON.stringify(this.registered())) return null
    if (this.#paths.size >= 128) this.#paths.delete(this.#paths.keys().next().value)
    this.#paths.set(cwd, path)
    return registry ? this.#registered(registry).find(target => target.path === path) ?? null : localTarget(path)
  }
}
