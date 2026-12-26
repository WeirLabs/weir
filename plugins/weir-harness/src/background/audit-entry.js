// Private helper only. Neither the entry nor the target filename is configurable.
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { join } from 'node:path'
import { appendFileSync, mkdirSync, fstatSync, openSync, readSync, closeSync, statSync, lstatSync, constants } from 'node:fs'
import { encode, frames } from './frame.js'
import { validAudit } from './audit-contract.js'

const stop = () => process.exit(1)
const lifetime = new Worker(new URL('./lifetime.js', import.meta.url))
lifetime.on('error', stop).on('exit', stop)
await once(lifetime, 'message')
process.stdin.on('end', () => process.exit(0)).on('error', stop)
process.stdout.on('error', stop)
frames(process.stdin, ({ id, ...request }) => {
  if (!Number.isSafeInteger(id) || !validAudit(request)) return stop()
  try {
    const dir = join(request.root, '.weir')
    const file = join(dir, 'audit.jsonl')
    const value = request.op === 'append' ? append(dir, file, request.line) : tail(dir, file, request.maxBytes)
    process.stdout.write(encode({ id, ok: true, value }))
  } catch {
    process.stdout.write(encode({ id, ok: false, code: 'UNAVAILABLE' }))
  }
}, stop)

function tail(dir, file, maxBytes) {
  let stat
  try {
    if (!lstatSync(dir).isDirectory()) throw new Error()
    stat = lstatSync(file)
  } catch (error) {
    if (error.code === 'ENOENT') return { records: [], partial: false, missing: true }
    throw error
  }
  if (!stat.isFile() || stat.nlink !== 1 || !Number.isSafeInteger(stat.size)) throw new Error()
  const { size } = stat
  const same = current => current.isFile() && current.nlink === 1 && current.dev === stat.dev &&
    current.ino === stat.ino && current.size === size && current.ctimeMs === stat.ctimeMs
  if (!same(statSync(file))) throw new Error()
  const start = Math.max(0, size - maxBytes)
  const bytes = Buffer.alloc(size - start)
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!same(fstatSync(fd)) || readSync(fd, bytes, 0, bytes.length, start) !== bytes.length ||
        !same(lstatSync(file)) || !lstatSync(dir).isDirectory()) throw new Error()
  } finally { closeSync(fd) }
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let partial = start > 0
  const records = []
  for (let offset = 0; offset < bytes.length;) {
    const end = bytes.indexOf(10, offset)
    if (end < 0) { partial = true; break }
    if (!start || offset) {
      try {
        const line = decoder.decode(bytes.subarray(offset, end))
        if (line.trim()) records.push(JSON.parse(line))
      } catch { partial = true }
    }
    offset = end + 1
  }
  return { records, partial, missing: false }
}

function append(dir, file, line) {
  // Never follow a substituted audit symlink or write a special file.
  const record = JSON.parse(line)
  if (typeof record.type !== 'string' || !record.type.startsWith('weir/')) throw new Error()
  try { mkdirSync(dir, { mode: 0o700 }) } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  if (!lstatSync(dir).isDirectory()) throw new Error()
  const prior = lstatSync(file, { throwIfNoEntry: false })
  if (prior && (!prior.isFile() || prior.nlink !== 1)) throw new Error()
  const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NONBLOCK | constants.O_NOFOLLOW, 0o600)
  try {
    const stat = fstatSync(fd)
    const same = (other, size) => other.isFile() && other.nlink === 1 && other.size === size &&
      other.dev === stat.dev && other.ino === stat.ino
    if (!Number.isSafeInteger(stat.size) || !same(stat, stat.size) ||
        (prior && (!same(prior, stat.size) || prior.ctimeMs !== stat.ctimeMs))) throw new Error()
    // A bare newline could turn an uncommitted fragment into a valid fact.
    // Poison only that line, in the same append as the independent new one.
    const reader = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    try {
      if (!same(fstatSync(reader), stat.size)) throw new Error()
      const last = Buffer.alloc(1)
      if (stat.size && readSync(reader, last, 0, 1, stat.size - 1) !== 1) throw new Error()
      const breakLine = stat.size && last[0] !== 10
      const payload = (breakLine ? '!\n' : '') + line + '\n'
      appendFileSync(fd, payload)
      // Read back the exact record including its leading boundary. Never retry
      // a short, interleaved or displaced write with an unknown outcome.
      const boundary = stat.size && !breakLine ? 1 : 0
      const expected = Buffer.from((boundary ? '\n' : '') + payload)
      const start = stat.size - boundary
      const bytes = Buffer.alloc(expected.length)
      if (readSync(reader, bytes, 0, bytes.length, start) !== bytes.length || !bytes.equals(expected) ||
          !same(lstatSync(file), start + bytes.length) || !lstatSync(dir).isDirectory()) throw new Error()
    } finally { closeSync(reader) }
  } finally { closeSync(fd) }
  return true
}
