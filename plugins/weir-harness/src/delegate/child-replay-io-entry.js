// Private helper only. No session, audit or capability-store access.
import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { encode, frames } from '../background/frame.js'
import { MAX_BYTES, validRecord, validRequest } from './child-replay-io-contract.js'

const inspect = path => lstatSync(path, { bigint: true, throwIfNoEntry: false })
const owned = (stat, forbidden) => process.platform === 'win32' ||
  (stat.uid === BigInt(process.geteuid()) && !(Number(stat.mode) & forbidden))

// A cold workspace may no longer exist. Resolve its existing prefix, never
// treat a dangling link or a permission error as a missing directory.
function workspace(cwd) {
  const suffix = []
  for (let path = cwd; suffix.length < 128; path = dirname(path)) {
    if (inspect(path)) return join(realpathSync.native(path), ...suffix.reverse())
    suffix.push(basename(path))
  }
  throw new Error()
}

function locate({ home, name, childId, cwd }) {
  const parts = ['weir', 'profiles', name, 'delegate-children']
  const dir = join(home, ...parts)
  const rel = relative(workspace(cwd), dir)
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)) throw new Error()
  let path = home
  const identity = []
  for (let i = 0; i <= parts.length; i++) {
    if (i) path = join(path, parts[i - 1])
    const stat = inspect(path)
    if (i && !stat) break
    if (!stat?.isDirectory() || !owned(stat, path === dir ? 0o077 : 0o022) ||
      relative(path, realpathSync.native(path)) !== '') throw new Error()
    identity.push(`${stat.dev}:${stat.ino}`)
  }
  return { file: join(dir, `${childId}.json`), identity: identity.join('/') }
}
function read(path, childId) {
  const stat = inspect(path)
  if (!stat) return null
  if (!stat.isFile() || stat.nlink !== 1n || !owned(stat, 0o7177) || stat.size > MAX_BYTES) throw new Error()
  const same = current => ['dev', 'ino', 'ctimeNs', 'mtimeNs', 'size'].every(k => current[k] === stat[k])
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const size = Number(stat.size)
    const bytes = Buffer.alloc(size + 1)
    if (!same(fstatSync(fd, { bigint: true })) || readSync(fd, bytes, 0, bytes.length, 0) !== size ||
      !same(fstatSync(fd, { bigint: true })) || !same(lstatSync(path, { bigint: true }))) throw new Error()
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size))
    const value = JSON.parse(text)
    // Both v1 writers use compact JSON. Reject duplicate fields, too.
    if (!validRecord(value, childId) || JSON.stringify(value) !== text) throw new Error()
    return value
  } finally { closeSync(fd) }
}

const stop = () => process.exit(1)
const lifetime = new Worker(new URL('../background/lifetime.js', import.meta.url))
lifetime.on('error', stop).on('exit', stop)
await once(lifetime, 'message')
process.stdin.on('end', stop).on('error', stop)
process.stdout.on('error', stop)
frames(process.stdin, ({ id, ...message }) => {
  if (!Number.isSafeInteger(id) || !validRequest(message)) return stop()
  const { file, identity } = locate(message)
  const value = read(file, message.childId)
  if (identity !== locate(message).identity) return stop()
  process.stdout.write(encode({ id, value }))
}, stop)
