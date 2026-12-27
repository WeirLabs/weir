// Private helper. Never imported from the Host. Filesystem operations here
// are synchronous, bounded and interruptible by retiring this process.
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { encode, frames } from '../background/frame.js'
import { validRoot } from '../background/validation.js'
import { metadata } from './repo-io.js'
import { ledgerIO } from './ledger-io.js'

const stop = () => process.exit(1)
const lifetime = new Worker(new URL('../background/lifetime.js', import.meta.url))
lifetime.on('error', stop).on('exit', stop)
await once(lifetime, 'message')
process.stdin.on('end', stop).on('error', stop)
process.stdout.on('error', stop)
let pending
frames(process.stdin, request => {
  const { id, op, directory, input } = request
  if (!Number.isSafeInteger(id)) return stop()
  try {
    let value
    if (pending) {
      if (pending.id !== id || request.commit !== true) return stop()
      const { commit } = pending
      pending = undefined
      value = commit()
    } else {
      if (!validRoot(directory) || !input) return stop()
      value = ['acquire', 'release', 'read', 'publish'].includes(op) ? ledgerIO(op, directory, input) : metadata(op, directory, input)
      if (typeof value === 'function') {
        pending = { id, commit: value }
        process.stdout.write(encode({ id, ready: true }))
        return
      }
    }
    process.stdout.write(encode({ id, ok: true, value }))
  } catch (error) {
    const code = ['LOCK_FAILED', 'LOCK_TIMEOUT', 'LEDGER_CORRUPT', 'LEDGER_TOO_LARGE', 'CONFLICT', 'PUBLICATION_UNKNOWN'].includes(error.code) ? error.code : 'IO_FAILED'
    process.stdout.write(encode({ id, ok: false, code }))
  }
}, stop)
