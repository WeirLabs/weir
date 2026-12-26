import * as fs from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, resolve } from 'node:path'

const uid = () => /** @type {any} */ (process).getuid?.()
export const identity = stat => `${stat.dev}:${stat.ino}`

export function owned(stat) {
  if (uid() !== undefined && stat.uid !== uid()) throw new Error('blackboard: untrusted ownership')
  return stat
}

// Never resolve through aliases, including intermediate symlinks. Only the
// private Session tree (not system ancestors) must be owned by this user.
export async function trusted(path, kind = 'file', absent = false, allowLinks = false) {
  const absolute = resolve(path)
  const parent = dirname(absolute)
  if (parent !== absolute) await trusted(parent, 'directory')
  let stat
  try { stat = await fs.lstat(absolute) } catch (error) {
    if (absent && /** @type {any} */ (error)?.code === 'ENOENT') return false
    throw error
  }
  if (stat.isSymbolicLink() || (kind === 'directory' ? !stat.isDirectory() : !stat.isFile())) throw new Error('blackboard: untrusted file type')
  if (kind === 'file') checkFile(stat, allowLinks)
  return stat
}

function checkFile(stat, allowLinks) {
  if (!stat.isFile() || (!allowLinks && stat.nlink !== 1)) throw new Error('blackboard: untrusted file')
  owned(stat)
}

export async function readTrusted(path, read, allowLinks = false) {
  const before = await trusted(path, 'file', false, allowLinks)
  const fd = await fs.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = await fd.stat()
    checkFile(opened, allowLinks)
    if (identity(opened) !== identity(before)) throw new Error('blackboard: file changed')
    const result = await read(fd, opened)
    const after = await trusted(path, 'file', false, allowLinks)
    if (identity(after) !== identity(before)) throw new Error('blackboard: file changed')
    return result
  } finally { await fd.close() }
}

export async function names(dir, limit = 1024) {
  const entries = []
  for await (const entry of await fs.opendir(dir)) {
    if (entries.length >= limit) throw new Error('blackboard: directory limit')
    entries.push(entry.name)
  }
  return entries
}
