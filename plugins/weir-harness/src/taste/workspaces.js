import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { TasteContractError, canonicalText, validateOwnerId } from './store/contracts.js'
import { createOwner, listOwners, putOwner } from './store/owners.js'
import { canonicalWorkspace, gitMatchHint } from './store/repo-key.js'
import { probeGit } from './store/git-probe.js'

const globalTarget = Object.freeze({ scope: 'global' })
const sessionIdOf = session => session?.id ?? session?.header?.id
const registeredTarget = item => ({ workspaceId: item.id, path: item.path, title: item.title })
const localTarget = path => path ? { workspaceId: null, path, title: basename(path) || 'Workspace' } : null
const missingWorkspace = () => new TasteContractError('WORKSPACE_NOT_FOUND', 'The registered workspace is unavailable.')
const sameTarget = (a, b) => a?.workspaceId === b?.workspaceId && a?.path === b?.path
const bindingColumns = 'owner_id AS ownerId, workspace_id AS workspaceId, path'

function readBindings(db) { return db.prepare(`SELECT ${bindingColumns}, source FROM workspace_bindings ORDER BY owner_id`).all() }
function bindingFor(db, target) {
  return target ? db.prepare(`SELECT ${bindingColumns} FROM workspace_bindings WHERE path=?
    AND (workspace_id IS ? OR (workspace_id IS NULL AND source <> 'git'))`)
    .get(target.path, target.workspaceId) : undefined
}
function ownerFor(db, target) { return bindingFor(db, target)?.ownerId ?? null }

function writeBinding(db, ownerId, target, source) {
  db.prepare('DELETE FROM workspace_bindings WHERE owner_id=? OR path=? OR workspace_id=?').run(ownerId, target.path, target.workspaceId)
  db.prepare('INSERT INTO workspace_bindings VALUES (?, ?, ?, ?)').run(ownerId, target.workspaceId, target.path, source)
}

// Registered IDs are local identities, but a copied ID does not prove anything
// unless the registry still recognizes its exact path. Path-only rows are the
// explicitly supported handoff from old SQLite or registry-free headless.
function activeBinding(binding, targets, registryPresent) {
  if (registryPresent) return targets.find(target => target.path === binding.path && (binding.workspaceId === null || binding.workspaceId === target.workspaceId))
  return binding.workspaceId === null ? localTarget(canonicalWorkspace(binding.path)) : null
}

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
    const path = canonicalWorkspace(session.header?.cwd)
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
    if (!registry) return localTarget(canonicalWorkspace(cwd))
    if (typeof cwd !== 'string') return null
    try {
      const row = await registry.resolveByPath(cwd)
      const current = row && registry.get(row.id)
      return current?.path === row?.path && current ? registeredTarget(current) : null
    } catch { return null }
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

  #stillRegistered(target) {
    const registry = this.registry()
    if (target.workspaceId === null) return !registry && canonicalWorkspace(target.path) === target.path
    return registry?.get(target.workspaceId)?.path === target.path
  }

  effective(db, target) {
    if (!target || !this.#stillRegistered(target)) return null
    const { path, ...publicTarget } = target
    return { ...publicTarget, ownerId: ownerFor(db, target) }
  }

  saveTarget(db, target) {
    if (!target) return { scope: 'global', ownerId: null }
    if (!this.#stillRegistered(target)) throw missingWorkspace()
    let ownerId = ownerFor(db, target)
    if (!ownerId) {
      ownerId = createOwner(db, { name: target.title, gitHint: gitMatchHint(target.path) }).ownerId
      writeBinding(db, ownerId, target, 'session')
    } else if (target.workspaceId !== null && bindingFor(db, target).workspaceId === null) {
      writeBinding(db, ownerId, target, 'session')
    }
    return { scope: 'workspace', ownerId }
  }

  // Legacy Decision provenance is an import boundary, not a runtime scope.
  // Keep unavailable private namespaces unbound; never broaden them to global.
  importTarget(db, cwd, pending) {
    const path = canonicalWorkspace(cwd)
    const registry = this.registry()
    const target = path && (registry ? this.#registered(registry).find(item => item.path === path) : localTarget(path))
    if (target) return this.saveTarget(db, target)
    const key = path ?? cwd
    if (!pending.has(key)) pending.set(key, createOwner(db, { name: basename(key), gitHint: path ? gitMatchHint(path) : null }).ownerId)
    return { scope: 'workspace', ownerId: pending.get(key) }
  }

  inventory(db, target) {
    const registry = this.registry()
    const targets = this.#registered(registry)
    const workspaces = targets.map(item => ({ ...item, ownerId: ownerFor(db, item) }))
    const workspaceByOwner = new Map(workspaces.map(item => [item.ownerId, item.workspaceId]))
    const owners = listOwners(db).map(({ ownerId, name, entryCount }) => ({ ownerId, name, entryCount, workspaceId: workspaceByOwner.get(ownerId) ?? null }))
    const defaultTarget = targets.some(item => sameTarget(item, target)) ? { scope: 'workspace', workspaceId: target.workspaceId } : globalTarget
    return { workspaces, owners, defaultTarget }
  }

  preview(db, { ownerId, workspaceId }) {
    const requested = this.selection({ scope: 'workspace', workspaceId })
    const { owners, workspaces } = this.inventory(db, null)
    const owner = owners.find(item => item.ownerId === validateOwnerId(ownerId))
    if (!owner) throw new TasteContractError('OWNER_NOT_FOUND', 'The preference group does not exist.')
    const workspace = workspaces.find(item => sameTarget(item, requested))
    if (!workspace) throw missingWorkspace()
    const previousWorkspace = workspaces.find(item => item.ownerId === ownerId && item.workspaceId !== workspaceId) ?? null
    const displacedOwner = workspace.ownerId === null || workspace.ownerId === ownerId ? null : owners.find(item => item.ownerId === workspace.ownerId)
    const requiresConfirmation = Boolean(previousWorkspace || displacedOwner)
    const confirmation = createHash('sha256').update(JSON.stringify([owner, workspace, previousWorkspace, displacedOwner])).digest('hex')
    return { owner, workspace, previousWorkspace, displacedOwner, requiresConfirmation, confirmation }
  }

  bind(database, args) {
    return database.write(db => {
      const preview = this.preview(db, args)
      if ((preview.requiresConfirmation || args.confirmation !== undefined) && args.confirmation !== preview.confirmation) {
        throw new TasteContractError('BINDING_CONFIRMATION_REQUIRED', 'The workspace association changed or requires confirmation. Preview it again.')
      }
      writeBinding(db, preview.owner.ownerId, preview.workspace, 'manual')
      return this.preview(db, args)
    })
  }

  #targets(registry, bindings, session) {
    const paths = new Map()
    const targets = this.#registered(registry)
    if (!registry) {
      for (const item of [...(this.agents?.roots?.() ?? []).map(agent => agent.session), session]) {
        const target = this.targetForSession(item)
        if (target) paths.set(target.path, target)
      }
      for (const binding of bindings) {
        const target = activeBinding(binding, [], false)
        if (target) paths.set(target.path, target)
      }
      targets.push(...paths.values())
    }
    return targets
  }

  #snapshot(db, session) {
    const registry = this.registry()
    const bindings = readBindings(db)
    const targets = this.#targets(registry, bindings, session)
    const version = db.prepare("SELECT value FROM meta WHERE key='store_version'").get().value
    return { registered: Boolean(registry), targets, bindings, owners: listOwners(db), version }
  }

  #prepare(db, session) {
    // A Git match made without the registry is provisional. Once the registry
    // publishes, reconsider it using all registered targets, not just its cwd.
    if (this.registry()) db.exec("DELETE FROM workspace_bindings WHERE workspace_id IS NULL AND source='git'")
    const snapshot = this.#snapshot(db, session)
    if (snapshot.registered) {
      for (const binding of snapshot.bindings) {
        if (binding.workspaceId !== null) continue
        const target = activeBinding(binding, snapshot.targets, true)
        if (!target) continue
        writeBinding(db, binding.ownerId, target, 'session')
        binding.workspaceId = target.workspaceId
        binding.source = 'session'
      }
    }
    return snapshot
  }

  #discover({ targets, bindings, owners }) {
    const active = new Set(bindings.filter(row => targets.some(target => sameTarget(row, target))).map(row => row.ownerId))
    // v1/v3 had only an opaque digest. Only a digest independently derived
    // from an actual origin can qualify it as a Git candidate. A path hash
    // is never manufactured here or copied into the portable hint field.
    const hintedOwners = Map.groupBy(owners, owner => owner.gitHint ?? owner.ownerId)
    const candidates = [...hintedOwners].filter(([hint, group]) =>
      hint.startsWith('repo_') && group.length === 1 && !active.has(group[0].ownerId))
    if (!candidates.length) return []
    const matches = []
    const hintedTargets = new Map()
    for (const target of targets) {
      const result = probeGit(target.path)
      if (result.status === 'unknown') return []
      if (result.status !== 'match') continue
      if (!hintedTargets.has(result.hint)) hintedTargets.set(result.hint, [])
      hintedTargets.get(result.hint).push(target)
    }
    for (const [hint, owners] of candidates) {
      const matching = hintedTargets.get(hint)
      if (matching?.length !== 1) continue
      const [owner] = owners, [target] = matching
      // Include occupied workspaces/owners in the ambiguity counts. Also never
      // inherit an old registration merely because a replacement uses its path.
      if (bindings.some(row => row.path === target.path || (target.workspaceId !== null && row.workspaceId === target.workspaceId))) continue
      matches.push({ owner, target, hint })
    }
    return matches
  }

  async reconcile(database, { session } = {}) {
    const snapshot = await database.write(db => this.#prepare(db, session))
    // Discovery still uses the synchronous Git reader, but never under a write lock.
    const matches = this.#discover(snapshot)
    if (!matches.length) return
    return database.write(db => {
      if (JSON.stringify(snapshot) !== JSON.stringify(this.#snapshot(db, session))) return
      for (const { owner, target, hint } of matches) {
        if (owner.gitHint === null) putOwner(db, { ...owner, gitHint: hint })
        writeBinding(db, owner.ownerId, target, 'git')
      }
    })
  }
}
