import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { WorktreeError } from './errors.js'
import { checkCurrent, current, io, operation } from './io.js'
import { LEDGER_FILE, compactLedger, validateLedger } from './ledger-schema.js'
export * from './ledger-schema.js'

// The Host owns the transaction (including Git awaits), never the helper
// process. A receipt is authoritative only after the locked readback.
export function createLedger(directory, options = {}) {
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const file = join(directory, LEDGER_FILE)
  const cache = options.cache ?? { revision: 0 }
  const release = lock => io('release', directory, { lock }, { cleanup: true })
  async function acquire() {
    const until = performance.now() + 10000
    for (let attempt = 0; attempt < 400 && performance.now() < until; attempt++) {
      checkCurrent()
      const lock = await io('acquire', directory, {
        pid: process.pid, token: randomUUID(), at: now(), budget: until - performance.now(),
      }, { until })
      if (lock) {
        if (performance.now() < until) return lock
        await release(lock)
        break
      }
      await sleep(Math.max(0, Math.min(25, until - performance.now())))
    }
    throw new WorktreeError('LOCK_TIMEOUT', 'ledger lock acquisition exceeded its budget')
  }
  const publish = value => {
    cache.revision++
    cache.value = value ? structuredClone(value) : null
  }
  async function read({ verify = false, status = false } = {}) {
    // Status has a smaller budget and must never publish or evict a board snapshot.
    if (status) return (await io('read', directory, { verify: true, status })).value
    const revision = cache.revision
    try {
      const { value } = await io('read', directory, { verify })
      checkCurrent()
      if (cache.revision === revision) publish(value)
      return value
    } catch (error) {
      if (current() && cache.revision === revision) publish(null)
      throw error
    }
  }
  async function transact(mutate, rebuild) {
    const lock = await acquire()
    let uncertain = false
    try {
      const { value, version } = await io('read', directory, { lock, rebuild })
      checkCurrent()
      const context = { ...operation.getStore(), fence: { directory, lock, version } }
      const outcome = await operation.run(context, () => mutate(value)) ?? {}
      uncertain = outcome.uncertain === true
      if (outcome.ledger) {
        if (validateLedger(outcome.ledger)) throw new Error('Invalid lane ledger')
        const next = structuredClone(outcome.ledger)
        compactLedger(next) // reject before framing even when the mutation exceeds MAX_FRAME
        // After a confirmed external effect only its bookkeeping survives
        // cancellation. The helper still verifies lock and ledger version.
        await io('publish', directory, { value: next, version, lock }, { authorize: outcome.authorize, cleanup: outcome.receipt === true })
        if (current()) publish(next)
        else publish(null)
      }
      return outcome.result
    } catch (error) {
      uncertain ||= error.code === 'PUBLICATION_UNKNOWN' || error.data?.unknown === true
      if (uncertain || ['LOCK_FAILED', 'LEDGER_CORRUPT', 'LEDGER_TOO_LARGE', 'CONFLICT'].includes(error.code)) publish(null)
      throw error
    } finally {
      // Never release into a potentially still-running publication. The
      // surviving lock fences all writers until the outcome is inspected.
      if (!uncertain) await release(lock)
    }
  }
  return {
    file, directory, read,
    snapshot: () => cache.value ?? null,
    update: mutate => transact(mutate, false),
    replace: produce => transact(async () => {
      const ledger = await produce()
      return { ledger, result: ledger }
    }, true),
  }
}
