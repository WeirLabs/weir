import { validRequest, validReply } from './skill-source-contract.js'
import { lstat, realpath, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { encode, frames } from '../background/frame.js'

// Only a genuinely missing suffix can establish absence. In particular, a
// dangling symlink exists but does not prove what directory it represents.
async function workspace(root) {
  let current = root
  for (let depth = 0; depth < 128; depth++) {
    try {
      await lstat(current)
    } catch (error) {
      if (error.code !== 'ENOENT' || dirname(current) === current) throw error
      current = dirname(current)
      continue
    }
    const canonical = await realpath(current)
    if (!(await stat(canonical)).isDirectory() || await realpath(current) !== canonical) throw new Error('unverified')
    return current === root ? canonical : root
  }
  throw new Error('depth')
}

function probe(input) {
  if (input.op === 'workspace') return workspace(input.root)
  throw new Error('invalid')
}

const stop = () => process.exit(1)
const lifetime = new Worker(new URL('../background/lifetime.js', import.meta.url))
lifetime.on('error', stop).on('exit', stop)
await once(lifetime, 'message')
process.stdin.on('end', stop).on('error', stop)
process.stdout.on('error', stop)
frames(process.stdin, async request => {
  const { id, ...input } = request
  if (!Number.isSafeInteger(id) || !validRequest(input)) return stop()
  try {
    const value = await probe(input)
    if (!validReply(input, value)) throw new Error('invalid')
    process.stdout.write(encode({ id, ok: true, value }))
  } catch { process.stdout.write(encode({ id, ok: false })) }
}, stop)
