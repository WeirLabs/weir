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
  const lines = bytes.toString('utf8').split('\n')
  let partial = start > 0
  if (partial) lines.shift()
  const records = []
  for (const line of lines) {
    if (!line.trim()) continue
    try { records.push(JSON.parse(line)) } catch { partial = true }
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
  const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NONBLOCK | constants.O_NOFOLLOW, 0o600)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error()
    appendFileSync(fd, line + '\n')
  } finally { closeSync(fd) }
  return true
}
