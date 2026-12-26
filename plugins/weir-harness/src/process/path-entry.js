import { candidates, validRequest, validReply } from './path-contract.js'
// Fixed helper entry; no command execution, user writes or general file reads.
import { BUNDLED_REL } from '../worktree/pkgmgr.js'
import { unwrap } from './shim.js'
import { closeSync, fstatSync, openSync, readSync, accessSync, constants, opendirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { encode, frames } from '../background/frame.js'

function entries(root) {
  let dir
  try { dir = opendirSync(root) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return []
    throw error
  }
  try {
    const names = []
    for (let i = 0; i <= 128; i++) {
      const entry = dir.readSync()
      if (!entry) return names.sort()
      names.push(entry.name)
    }
    throw new Error('limit')
  } finally { dir.closeSync() }
}

/**
 * Whether a file counts as executable on `platform`: POSIX checks the execute
 * bit, Windows has none, so a regular file with an executable extension is the
 * equivalent (the extensionless file a `.cmd` shim sits next to is not what
 * CreateProcess would run).
 */
function isExecutableFile(path, platform = process.platform) {
  try {
    const stats = statSync(path)
    if (!stats.isFile()) return false
    if (platform === 'win32') return /\.(?:exe|com|bat|cmd|ps1)$/i.test(path)
    try { accessSync(path, constants.X_OK) }
    catch (error) {
      if (error.code === 'EACCES') return false // no execute bit
      throw error
    }
    return true
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    throw error
  }
}

function shim({ command, binaryPath }) {
  if (!/\.(cmd|bat)$/i.test(command)) throw new Error('invalid')
  const fd = openSync(command, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > 65536) throw new Error('limit')
    const bytes = Buffer.alloc(stat.size + 1)
    const size = readSync(fd, bytes, 0, bytes.length, 0)
    if (size !== stat.size) throw new Error('incomplete')
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size))
    return unwrap(command, text, path => statSync(path, { throwIfNoEntry: false })?.isFile(), { binaryPath })
  } finally { closeSync(fd) }
}

function probe(request) {
  if (request.op === 'bundle') {
    const { dshHome, manager, platform } = request
    if (!['pnpm', 'npm'].includes(manager)) throw new Error('invalid')
    const node = BUNDLED_REL.node + (platform === 'win32' ? '.exe' : '')
    const base = join(dshHome, 'dsh-runtimes')
    for (const runtime of entries(base)) {
      const file = name => statSync(join(base, runtime, name), { throwIfNoEntry: false })?.isFile()
      if (file(node) && file(BUNDLED_REL[manager])) return runtime
    }
    return null
  }
  if (request.op === 'shim') return shim(request)
  if (request.op === 'nvm') return entries(join(request.home, '.nvm', 'versions', 'node'))
  if (request.op === 'executable') {
    return candidates(request).find(file => isExecutableFile(file, request.platform)) ?? null
  }
  throw new Error('invalid')
}

const stop = () => process.exit(1)
const lifetime = new Worker(new URL('../background/lifetime.js', import.meta.url))
lifetime.on('error', stop).on('exit', stop)
await once(lifetime, 'message')
process.stdin.on('end', stop).on('error', stop)
process.stdout.on('error', stop)
frames(process.stdin, request => {
  const { id, ...input } = request
  if (!Number.isSafeInteger(id) || !validRequest(input)) return stop()
  try {
    const value = probe(input)
    if (!validReply(input, value)) throw new Error('invalid')
    process.stdout.write(encode({ id, ok: true, value }))
  } catch { process.stdout.write(encode({ id, ok: false })) }
}, stop)
