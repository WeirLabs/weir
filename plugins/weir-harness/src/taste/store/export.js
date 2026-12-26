import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { legacyOwnerFields } from './legacy-owner.js'
import { listOwners, portableOwner } from './owners.js'
import { LIVE_STATUSES, TasteContractError, redactLocalPaths } from './contracts.js'

export const TASTE_EXPORT_DIR = 'exports'
export const TASTE_EXPORT_MAX_BYTES = 32 * 1024 * 1024
export const TASTE_BACKUP_KIND = 'weir-taste-backup'
export const TASTE_BACKUP_FORMAT_VERSION = 2

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${Array.from(value, item => canonicalJson(item) ?? 'null').join(',')}]`
  if (value && typeof value === 'object') {
    const pairs = Object.keys(value).sort().flatMap(key => {
      const item = canonicalJson(value[key])
      return item === undefined ? [] : [`${JSON.stringify(key)}:${item}`]
    })
    return `{${pairs.join(',')}}`
  }
  return JSON.stringify(value)
}

// The store's prose redactor recognizes multi-component paths. Also reject
// rooted single components (and drive roots), but not slashes inside a URL.
const ROOTED_COMPONENT = /(?<![\p{L}\p{N}_:/])(?:[A-Za-z]:[\\/]|\/{1,2}[\p{L}\p{N}._~%-]+)/u
const BARE_ROOT = /^(?:[/\\]|file:[/\\]+[^\s]*)$/i
export function assertNoLocalPaths(value, field = 'Taste data') {
  // Iterative traversal also handles deeply nested, untrusted JSON values.
  const stack = [value]
  while (stack.length) {
    const item = stack.pop()
    if (typeof item === 'string') {
      if (redactLocalPaths(item) !== item || ROOTED_COMPONENT.test(item) || BARE_ROOT.test(item.trim())) {
        throw new TasteContractError('LOCAL_PATH_FORBIDDEN', `${field} must not contain local absolute paths.`)
      }
    } else if (Array.isArray(item)) {
      for (const child of item) stack.push(child)
    } else if (item && typeof item === 'object') {
      for (const [key, child] of Object.entries(item)) stack.push(key, child)
    }
  }
}

export const tasteSha256 = content => createHash('sha256').update(content).digest('hex')
export const suppressionColumns = `suppression_id AS suppressionId, entry_id AS entryId, fingerprint, summary_text AS summary,
  scope, owner_id AS ownerId, origin_device_id AS originDeviceId, revision, created_at AS createdAt,
  updated_at AS updatedAt, deleted_at AS deletedAt`

const markdownStatuses = ['active', 'trial', 'candidate', 'disabled']
// Treat stored prose as text, not markup or link destinations in a rendered file.
const inline = text => text.replace(/\s+/g, ' ').replace(/[\\`*_~\[\]<>!&]/g, '\\$&')
const titleCase = text => text[0].toUpperCase() + text.slice(1)

export function exportMarkdown(entriesStore) {
  const entries = entriesStore.list().filter(entry => markdownStatuses.includes(entry.status))
  const suppressions = entriesStore.listSuppressions()
  const owners = listOwners(entriesStore.database.db)
  const labels = new Map(owners.map(({ ownerId, name }) => [ownerId, name]))
  const colliding = new Set([...Map.groupBy(owners, owner => owner.name)].filter(([, groups]) => groups.length > 1).map(([name]) => name))
  const labelOf = ownerId => {
    if (ownerId === null) return 'Global'
    const name = labels.get(ownerId) ?? ownerId
    return `Workspace: ${name}${colliding.has(name) ? ` (${ownerId})` : ''}`
  }
  const groups = new Map([[null, []]])
  const lines = ['# Preferences & Taste', '']
  for (const { ownerId, when, prefer, over, because, exceptions, categories, tier, status } of entries) {
    const group = labelOf(ownerId)
    const fields = { When: when, Prefer: prefer, Over: over, Because: because, Exceptions: exceptions.join('; ') || 'None',
      Categories: categories.join(', ') || 'None', Tier: tier, Status: status }
    assertNoLocalPaths({ group, fields }, 'Markdown export')
    if (!groups.has(ownerId)) groups.set(ownerId, [])
    groups.get(ownerId).push({ status, fields })
  }
  for (const ownerId of [...groups.keys()].sort((a, b) => labelOf(a).localeCompare(labelOf(b)))) {
    lines.push(`## ${inline(labelOf(ownerId))}`, '')
    const items = groups.get(ownerId)
    if (!items.length) lines.push('No preferences.', '')
    for (const status of markdownStatuses) {
      const matching = items.filter(item => item.status === status)
      if (!matching.length) continue
      lines.push(`### ${titleCase(status)}`, '')
      for (const { fields } of matching) {
        lines.push(...Object.entries(fields).map(([key, value]) => `- **${key}:** ${inline(value)}`), '')
      }
    }
  }
  lines.push(`## Suppressions (${suppressions.length})`, '')
  if (!suppressions.length) lines.push('No active suppressions.', '')
  for (const { ownerId, summary } of suppressions) {
    const group = labelOf(ownerId)
    assertNoLocalPaths({ group, summary }, 'Markdown export')
    lines.push(`- **${inline(group)}:** ${inline(summary)}`)
  }
  return { markdown: `${lines.join('\n').trimEnd()}\n`, entryCount: entries.length }
}

export function exportJsonBackup(entriesStore, { exportedAt = Date.now() } = {}) {
  const { db } = entriesStore.database
  const entries = entriesStore.list({ includeDeleted: true })
  const revisions = db.prepare(`SELECT revision_id AS revisionId, entry_id AS entryId, revision, actor, snapshot_json,
    summary, origin_device_id AS originDeviceId, created_at AS createdAt, updated_at AS updatedAt, deleted_at AS deletedAt
    FROM taste_revisions ORDER BY entry_id, revision`).all().map(({ snapshot_json, ...row }) => ({ ...row, snapshot: legacyOwnerFields(JSON.parse(snapshot_json)) }))
  const suppressions = db.prepare(`SELECT ${suppressionColumns} FROM taste_suppressions ORDER BY suppression_id`).all()
  const envelope = {
    kind: TASTE_BACKUP_KIND, formatVersion: TASTE_BACKUP_FORMAT_VERSION, exportedAt,
    originDeviceId: db.prepare("SELECT value FROM meta WHERE key='device_id'").get().value,
    owners: listOwners(db).map(portableOwner), entries, revisions, suppressions, counts: { entries: entries.length, revisions: revisions.length, suppressions: suppressions.length },
  }
  assertNoLocalPaths(envelope, 'Taste backup')
  return { ...envelope, integrity: { algorithm: 'sha256', value: tasteSha256(canonicalJson(envelope)) } }
}

export function tasteExportMetadata(content) {
  const bytes = Buffer.byteLength(content)
  if (bytes > TASTE_EXPORT_MAX_BYTES) throw new TasteContractError('EXPORT_TOO_LARGE', 'The taste export exceeds 32 MiB.')
  return { bytes, sha256: tasteSha256(content) }
}

/** @param {{fs?: Partial<{chmodSync: typeof chmodSync, lstatSync: typeof lstatSync, mkdirSync: typeof mkdirSync, renameSync: typeof renameSync, unlinkSync: typeof unlinkSync, writeFileSync: typeof writeFileSync}>}} [options] */
export function writeTasteExportFile(exportsDir, { prefix, extension, content, stamp = Date.now(), nonce = randomUUID().slice(0, 8) }, options = {}) {
  const metadata = tasteExportMetadata(content)
  const fs = { chmodSync, lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync, ...options.fs }
  if (!Number.isSafeInteger(stamp) || !/^[a-f0-9]{8}$/.test(nonce) || !/^[a-z0-9-]+$/.test(prefix) || !/^[a-z0-9]+$/.test(extension)) {
    throw new TasteContractError('EXPORT_WRITE_FAILED', 'Invalid taste export filename.')
  }
  const name = `${prefix}-${stamp}-${nonce}.${extension}`
  const file = join(exportsDir, name)
  const temporary = join(exportsDir, `.tmp-${randomUUID()}`)
  let attemptedWrite = false
  let wrote = false
  try {
    if (fs.mkdirSync(exportsDir, { recursive: true, mode: 0o700 }) !== undefined) fs.chmodSync(exportsDir, 0o700)
    // Do not follow symlinks or silently bypass a read-only directory (even as root).
    const directory = fs.lstatSync(exportsDir)
    if (!directory.isDirectory() || (directory.mode & 0o200) === 0) throw new Error('Export directory is not owner-writable')
    attemptedWrite = true
    fs.writeFileSync(temporary, content, { mode: 0o600, flag: 'wx' })
    wrote = true
    fs.chmodSync(temporary, 0o600)
    fs.renameSync(temporary, file)
  } catch (error) {
    if (wrote || (attemptedWrite && error?.code !== 'EEXIST')) {
      try { fs.unlinkSync(temporary) } catch { /* No temporary file remains, or cleanup is unavailable. */ }
    }
    throw new TasteContractError('EXPORT_WRITE_FAILED', 'The taste export could not be saved.')
  }
  return { file, name, ...metadata }
}

export function computeDecayHints(entries, { now = Date.now(), staleDays = 60, minOverridden = 2 } = {}) {
  const day = 86_400_000
  return entries.flatMap(entry => {
    if (entry.deletedAt != null || !LIVE_STATUSES.includes(entry.status)) return []
    const { entryId, prefer, overriddenCount, appliedCount, recallCount } = entry
    const age = now - entry.updatedAt
    const hint = { entryId, prefer, overriddenCount, appliedCount, recallCount, daysSinceUpdate: Math.max(0, Math.floor(age / day)) }
    const reasons = []
    if (overriddenCount >= minOverridden && (overriddenCount >= appliedCount || overriddenCount >= 3)) reasons.push('frequently_overridden')
    if (entry.tier !== 'hot' && appliedCount === 0 && recallCount === 0 && age >= staleDays * day) reasons.push('stale_unused')
    return reasons.map(reason => ({ ...hint, reason }))
  }).sort((a, b) => a.entryId.localeCompare(b.entryId) || a.reason.localeCompare(b.reason))
}
