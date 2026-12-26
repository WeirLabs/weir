import { ENTRY_TYPES, PROMOTION_DESTINATIONS, validateKey, validateSummary } from './kernel.js'
import { join, basename } from 'node:path'
import { names, readTrusted } from './sidecar-files.js'

export const SIDE = /^session\.v[1-9][0-9]*\.jsonl(?:\.zstd)?_bb$/

const MAX_RECORD = 4 * 1024 * 1024
export const maxSize = path => SIDE.test(basename(path)) || basename(path).endsWith('.tmp') ? MAX_RECORD : 4096

export async function safeRead(path, remaining = maxSize(path)) {
  return readTrusted(path, async (fd, stat) => {
    if (stat.size > Math.min(remaining, maxSize(path))) throw new Error('blackboard: file size limit')
    const bytes = new Uint8Array(stat.size + 1)
    let offset = 0
    for (let i = 0; i < 256 && offset < bytes.length; i++) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, null)
      if (!bytesRead) break
      offset += bytesRead
    }
    const after = await fd.stat()
    if (offset !== stat.size || after.size !== stat.size || after.ctimeMs !== stat.ctimeMs) throw new Error('blackboard: incomplete or changed file')
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, offset))
  }, basename(path).startsWith('weir-blackboard.lock'))
}

export async function sidecars({ dir, id }) {
  const records = []
  let remaining = MAX_RECORD * 2
  for (const name of (await names(dir)).filter(name => SIDE.test(name))) {
    if (records.length >= 16) throw new Error('blackboard: sidecar count limit')
    const path = join(dir, name)
    const text = await safeRead(path, remaining)
    remaining -= Buffer.byteLength(text)
    const record = decodeRecord(text, id)
    if (records.length && JSON.stringify(record) !== JSON.stringify(records[0].record)) throw new Error('blackboard: conflicting sidecars; originals preserved')
    records.push({ path, record })
  }
  return records
}

export function decodeRecord(text, id) {
  let record
  try { record = JSON.parse(text) } catch { throw new Error('blackboard: corrupt sidecar') }
  if (!record || record.schemaVersion !== 1 || record.rootSessionId !== id || !Number.isSafeInteger(record.revision) || record.revision < 0 || !Array.isArray(record.entries)) throw new Error('blackboard: unsupported/corrupt sidecar identity or schema')
  const seen = new Set()
  for (const e of record.entries) {
    validateKey(e?.key)
    validateSummary(e.summary)
    if (seen.has(e.key) || !ENTRY_TYPES.includes(e.entryType) || typeof e.content !== 'string' || !e.content.trim() || !['readCount', 'subscribeCount', 'createdAt', 'updatedAt', 'revision'].every(k => Number.isSafeInteger(e[k]) && e[k] >= (k === 'revision' ? 1 : 0)) || e.promoted && (!PROMOTION_DESTINATIONS.includes(e.promoted.destination) || !Number.isSafeInteger(e.promoted.at) || e.promoted.at < 0)) throw new Error('blackboard: invalid durable entry')
    if (e.supersedes !== undefined) {
      if (!Array.isArray(e.supersedes)) throw new Error('blackboard: invalid durable supersedes')
      const targets = new Set(e.supersedes.map(validateKey))
      if (targets.size !== e.supersedes.length || targets.has(e.key)) throw new Error('blackboard: invalid durable supersedes')
      // A target may have been deleted; only the public views hide it.
    }
    seen.add(e.key)
  }
  // Explicit field projection: never revive authorization or derived fields.
  return {
    schemaVersion: 1, rootSessionId: id, revision: record.revision,
    entries: record.entries.map(e => ({
      key: e.key, entryType: e.entryType, summary: e.summary, content: e.content,
      readCount: e.readCount, subscribeCount: e.subscribeCount, revision: e.revision,
      createdAt: e.createdAt, updatedAt: e.updatedAt,
      ...(e.promoted ? { promoted: { destination: e.promoted.destination, at: e.promoted.at } } : {}),
      ...(e.supersedes?.length ? { supersedes: [...e.supersedes].sort() } : {}),
    })),
  }
}
