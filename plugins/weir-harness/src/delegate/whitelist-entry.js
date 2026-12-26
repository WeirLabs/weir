// Fixed probe entry, never imported by the Host. Only the settings owner supplies a path.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import { encode, frames } from '../background/frame.js'
import { exact } from '../background/validation.js'
import { MAX_BYTES, WHITELIST_KEYS, validPath, validTable, validTables } from './whitelist-contract.js'

function read(path) {
  const before = lstatSync(path, { bigint: true })
  if (!before.isFile() || before.size > MAX_BYTES) return null
  const matches = stat => stat.isFile() && ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => before[key] === stat[key])
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    if (!matches(fstatSync(fd, { bigint: true }))) return null
    const size = Number(before.size)
    const bytes = Buffer.alloc(size + 1)
    if (readSync(fd, bytes, 0, bytes.length, 0) !== size ||
      !matches(fstatSync(fd, { bigint: true })) || !matches(lstatSync(path, { bigint: true }))) return null
    const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const tables = Object.fromEntries(WHITELIST_KEYS.map(key => [key, validTable(raw[key]) ? raw[key] : null]))
    return validTables(tables) ? tables : null
  } finally { closeSync(fd) }
}

const stop = () => process.exit(1)
const lifetime = new Worker(new URL('../background/lifetime.js', import.meta.url))
lifetime.on('error', stop).on('exit', stop)
await once(lifetime, 'message')
process.stdin.on('end', stop).on('error', stop)
process.stdout.on('error', stop)
frames(process.stdin, request => {
  if (!exact(request, ['id', 'path']) || !Number.isSafeInteger(request.id) || !validPath(request.path)) return stop()
  let tables = null
  try { tables = read(request.path) } catch { /* Do not forward paths or contents. */ }
  process.stdout.write(encode({ id: request.id, tables }))
}, stop)
