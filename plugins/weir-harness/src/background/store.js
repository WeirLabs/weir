import { DatabaseSync } from 'node:sqlite'
import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { CURRENT_SCHEMA_VERSION } from '../taste/store/schema.js'
import { TasteEntriesStore } from '../taste/store/entries.js'
import { tasteOperation } from './taste-contract.js'
import { validProfile } from './validation.js'

// Only an existing current-schema private store. No mkdir, migration,
// user-supplied filename or session recovery as a side effect of a probe.
function open({ home, name }, write) {
  if (!validProfile(home, name)) throw new Error('INVALID')
  const path = join(realpathSync.native(home), 'weir', 'profiles', name, 'taste', 'taste.db')
  if (realpathSync.native(path) !== path) throw new Error('INVALID')
  for (const suffix of ['', '-shm', '-wal', '-journal']) {
    const stat = lstatSync(path + suffix, { throwIfNoEntry: false })
    if (!stat && suffix) continue
    if (!stat?.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) throw new Error('INVALID')
  }
  return new DatabaseSync(path, { readOnly: !write, enableLoadExtension: false })
}

export async function store(message, authorize) {
  const { op, input, profile } = message
  const spec = tasteOperation(op, input)
  if (spec?.domain) return (await import('./taste-store.js')).domainStore(message, spec, authorize)
  if (op === 'sqliteReady') {
    const db = new DatabaseSync(':memory:')
    try {
      db.exec('CREATE VIRTUAL TABLE test USING fts5(content)')
      return true
    } finally { db.close() }
  }
  const write = op === 'tasteSetTier'
  const db = open(profile, write)
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=500')
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    if (db.prepare('PRAGMA user_version').get().user_version !== CURRENT_SCHEMA_VERSION) throw new Error('UNAVAILABLE')
    // Reuse the domain mutation, including revision history and FTS, inside
    // this already-exclusive transaction. Never re-open via TasteDatabase.
    const entries = new TasteEntriesStore({ db, write: mutate => mutate(db) })
    const { entryId, ownerId, expectedRevision, tier } = input
    let row = entries.get(entryId)
    if (!row || row.deletedAt !== null || row.ownerId !== ownerId || (write && row.revision !== expectedRevision)) {
      throw new Error('CONFLICT')
    }
    if (write) {
      await authorize()
      row = entries.update(entryId, { tier }, { expectedRevision })
    }
    db.exec('COMMIT')
    return { revision: row.revision, tier: row.tier }
  } finally { db.close() }
}
