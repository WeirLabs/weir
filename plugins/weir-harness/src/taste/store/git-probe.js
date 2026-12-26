import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { originHint } from './git-origin.js'

const maxBytes = 2 * 1024 * 1024
const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW
const unknown = Object.freeze({ status: 'unknown' })
const none = Object.freeze({ status: 'none' })

// Only a missing directory entry is optional. A broken link, access denial or
// a file disappearing between inspection and open is not evidence of absence.
function optionalEntry(path) {
  try { return lstatSync(path) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function readMetadata(path, entry = lstatSync(path)) {
  if (!entry.isFile() || entry.size > maxBytes) throw new Error('Invalid Git metadata')
  const fd = openSync(path, flags)
  try {
    const file = fstatSync(fd)
    if (!file.isFile() || file.size !== entry.size || file.dev !== entry.dev || file.ino !== entry.ino) throw new Error('Changed Git metadata')
    const bytes = Buffer.allocUnsafe(file.size)
    if (readSync(fd, bytes) !== file.size || fstatSync(fd).size !== file.size) throw new Error('Incomplete Git metadata')
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } finally { closeSync(fd) }
}

// Probe only the workspace itself. Return no paths, URLs or underlying errors.
export function probeGit(path) {
  try {
    if (!isAbsolute(path)) return unknown
    const dotGit = join(path, '.git')
    const entry = optionalEntry(dotGit)
    if (!entry) return lstatSync(path).isDirectory() ? none : unknown
    let dir = dotGit
    if (!entry.isDirectory()) {
      const gitDir = /^gitdir:[ \t]*(.+)$/i.exec(readMetadata(dotGit, entry).trim())?.[1].trim()
      if (!gitDir) return unknown
      dir = resolve(path, gitDir)
    }
    const common = join(dir, 'commondir')
    const pointer = optionalEntry(common)
    if (pointer) {
      const relative = readMetadata(common, pointer).trim()
      if (!relative || /[\r\n]/.test(relative)) return unknown
      dir = resolve(dir, relative)
      // A common directory is terminal; never recurse through another pointer.
      if (optionalEntry(join(dir, 'commondir'))) return unknown
    }
    const hint = originHint(readMetadata(join(dir, 'config')))
    return hint ? { status: 'match', hint } : none
  } catch { return unknown }
}
