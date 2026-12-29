import { candidates } from '../matching.js'
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { TasteContractError, validateOwnerId } from './contracts.js'
import { getOwner, createOwner, listOwners, putOwner } from './owners.js'
const globalTarget = Object.freeze({ scope: 'global' })
const localTarget = path => path ? { workspaceId: null, path, title: basename(path) || 'Workspace' } : null
const missingWorkspace = () => new TasteContractError('WORKSPACE_NOT_FOUND', 'The registered workspace is unavailable.')
const sameTarget = (a, b) => a?.workspaceId === b?.workspaceId && a?.path === b?.path
const bindingColumns = 'owner_id AS ownerId, workspace_id AS workspaceId, path'

export function readBindings(db) { return db.prepare(`SELECT ${bindingColumns}, source FROM workspace_bindings ORDER BY owner_id`).all() }
// Path-only rows become registered bindings only in prepare(), where the
// complete directory inventory is available. Runtime reads require both keys.
export function ownerFor(db, target) {
  if (!target) return null
  return db.prepare('SELECT owner_id FROM workspace_bindings WHERE path=? AND workspace_id IS ?')
    .get(target.path, target.workspaceId)?.owner_id ?? null
}

function conflicts(db, target, ownerId) {
  return db.prepare('SELECT owner_id AS ownerId FROM workspace_bindings WHERE (path=? OR workspace_id=?) AND owner_id IS NOT ?')
    .all(target.path, target.workspaceId, ownerId)
}

function writeBinding(db, ownerId, target, source, displaced = null) {
  if (displaced) db.prepare('DELETE FROM workspace_bindings WHERE owner_id=?').run(displaced)
  if (conflicts(db, target, ownerId).length) throw missingWorkspace()
  db.prepare('DELETE FROM workspace_bindings WHERE owner_id=?').run(ownerId)
  db.prepare('INSERT INTO workspace_bindings VALUES (?, ?, ?, ?)').run(ownerId, target.workspaceId, target.path, source)
}

export class WorkspaceStore {
  constructor(targets) { this.targets = targets }

  selection({ workspaceId }) {
    const target = this.targets?.find(t => t.workspaceId === workspaceId)
    if (!target) throw missingWorkspace()
    return target
  }

  effective(db, target) {
    if (!target) return null
    const { path, ...publicTarget } = target
    return { ...publicTarget, ownerId: ownerFor(db, target) }
  }

  saveTarget(db, target) {
    if (!target) return { scope: 'global', ownerId: null }
    let ownerId = ownerFor(db, target)
    if (!ownerId) {
      ownerId = createOwner(db, { name: target.title, gitHint: null }).ownerId
      writeBinding(db, ownerId, target, 'session')
    }
    return { scope: 'workspace', ownerId }
  }

  importTarget(db, cwd, pending, path = cwd) {
    const matches = this.targets?.filter(t => t.path === path)
    const target = matches ? (matches.length === 1 ? matches[0] : null) : localTarget(path)
    if (target) return this.saveTarget(db, target)
    if (!pending.has(cwd)) pending.set(cwd, createOwner(db, { name: basename(cwd) }).ownerId)
    return { scope: 'workspace', ownerId: pending.get(cwd) }
  }

  inventory(db, target) {
    const targets = this.targets ?? []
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
    if (!workspace || workspaces.some(w => w !== workspace && w.path === workspace.path)) throw missingWorkspace()
    // An inactive binding can still occupy either unique key. The preview
    // can confirm displacement of one group, never two different groups.
    const [occupied, second] = conflicts(db, workspace, ownerId)
    if (second) throw missingWorkspace()
    const previousWorkspace = workspaces.find(item => item.ownerId === ownerId && item.workspaceId !== workspaceId) ?? null
    const displacedOwner = occupied ? owners.find(item => item.ownerId === occupied.ownerId) : null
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
      writeBinding(db, preview.owner.ownerId, preview.workspace, 'manual', preview.displacedOwner?.ownerId)
      return this.preview(db, args)
    })
  }

  snapshot(db) {
    const bindings = readBindings(db)
    const version = db.prepare("SELECT value FROM meta WHERE key='store_version'").get().value
    return { bindings, owners: listOwners(db), version }
  }

  prepare(db) {
    // A Git match made without the registry is provisional. Once the registry
    // publishes, reconsider it using all registered targets, not just its cwd.
    if (this.targets) db.exec("DELETE FROM workspace_bindings WHERE workspace_id IS NULL AND source='git'")
    const snapshot = this.snapshot(db)
    if (this.targets) {
      const byPath = Map.groupBy(this.targets, target => target.path)
      for (const binding of snapshot.bindings) {
        if (binding.workspaceId !== null) continue
        const matches = byPath.get(binding.path)
        if (matches?.length !== 1 || conflicts(db, matches[0], binding.ownerId).length) continue
        const [target] = matches
        writeBinding(db, binding.ownerId, target, 'session')
        binding.workspaceId = target.workspaceId
        binding.source = 'session'
      }
    }
    return snapshot
  }

  hint(db, target, ownerId, gitHint) {
    if (ownerFor(db, target) !== ownerId) return false
    const owner = getOwner(db, ownerId)
    if (!owner || owner.gitHint) return false
    putOwner(db, { ...owner, gitHint })
    return true
  }

  commit(db, snapshot, results) {
    const current = this.snapshot(db)
    if (JSON.stringify(snapshot) !== JSON.stringify(current)) throw new TasteContractError('STALE', 'Workspace associations changed.')
    const targets = this.targets ?? results.map(item => localTarget(item.target.path))
    if (results.length !== targets.length || results.some(({ target, status }, i) =>
      !sameTarget(target, targets[i]) || !['match', 'none'].includes(status))) throw new TasteContractError('STALE')
    let count = 0
    for (const owner of candidates(current, this.targets)) {
      const hint = owner.gitHint ?? owner.ownerId
      const hits = results.filter(row => row.status === 'match' && row.hint === hint)
      if (hits.length !== 1 || conflicts(db, hits[0].target, owner.ownerId).length) continue
      if (targets.some(t => t.path === hits[0].target.path && t.workspaceId !== hits[0].target.workspaceId)) continue
      if (owner.gitHint === null) putOwner(db, { ...owner, gitHint: hint })
      writeBinding(db, owner.ownerId, hits[0].target, 'git')
      count++
    }
    return count
  }
}
