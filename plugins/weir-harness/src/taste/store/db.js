import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { TasteContractError } from './contracts.js'
import { CURRENT_SCHEMA_VERSION, SCHEMA_V1, SCHEMA_V2_ADDITIONS, SCHEMA_V3_ADDITIONS } from './schema.js'
import { recoverInterruptedCases } from './auto-answer.js'
import { migrateOwners } from './migrate-v4.js'

export function supportedVersion(db) {
  const version = Number(db.prepare('PRAGMA user_version').get().user_version)
  if (version > CURRENT_SCHEMA_VERSION) throw new TasteContractError('SCHEMA_TOO_NEW', 'The taste store belongs to a newer version of Weir.')
  return version
}

export function initialize(db, evidence) {
  const version = supportedVersion(db)
  if (version === 0) db.exec(SCHEMA_V1)
  if (version < 2) {
    db.exec(SCHEMA_V2_ADDITIONS)
    db.exec('PRAGMA user_version=2')
  }
  if (version < 3) {
    db.exec(SCHEMA_V3_ADDITIONS)
    db.exec('PRAGMA user_version=3')
  }
  if (version < 4) migrateOwners(db, evidence)
  const recovered = recoverInterruptedCases(db)
  db.prepare("INSERT OR IGNORE INTO meta VALUES ('device_id', ?), ('store_version', '0')").run(randomUUID())
  return recovered
}

export class TasteDatabase {
  #tail = Promise.resolve()
  #inTransaction = false
  #closing

  constructor(path) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.path = path
    // An RW connection can checkpoint on close even when we never issue a write.
    if (path !== ':memory:' && existsSync(path)) {
      const probe = new DatabaseSync(path, { readOnly: true })
      try { supportedVersion(probe) } finally { probe.close() }
    }
    this.db = new DatabaseSync(path)
    try {
      supportedVersion(this.db)
      this.db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON')
      this.recoveredAutoAnswerCases = this.#transaction(db => initialize(db))
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  #transaction(mutate) {
    this.#inTransaction = true
    try {
      this.db.exec('BEGIN IMMEDIATE')
      const result = mutate(this.db)
      if (typeof result?.then === 'function') {
        void Promise.resolve(result).catch(() => {})
        throw new TasteContractError('ASYNC_TRANSACTION', 'Taste transaction callbacks must be synchronous.')
      }
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      if (error?.errcode === 5) throw new TasteContractError('STORE_BUSY', 'The taste store is locked by another writer.')
      throw error
    } finally {
      this.#inTransaction = false
    }
  }

  write(mutate) {
    if (this.#inTransaction) throw new TasteContractError('NESTED_TRANSACTION', 'Taste write transactions cannot be nested.')
    if (this.#closing) throw new TasteContractError('STORE_CLOSED', 'The taste store is closing.')
    // Reject async functions before invocation so their continuation cannot write after rollback.
    if (Object.prototype.toString.call(mutate) === '[object AsyncFunction]') {
      return Promise.reject(new TasteContractError('ASYNC_TRANSACTION', 'Taste transaction callbacks must be synchronous.'))
    }
    const run = this.#tail.then(() => this.#transaction(mutate))
    this.#tail = run.then(() => undefined, () => undefined)
    return run
  }

  close() {
    return this.#closing ??= this.#tail.then(() => this.db.close())
  }
}

export function openTasteDatabase(path) {
  return new TasteDatabase(path)
}
