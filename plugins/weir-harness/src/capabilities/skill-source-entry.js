import { validRequest, validReply } from './skill-source-contract.js'
import { scan, load, supplemental, office } from './skill-source-files.js'
import { constants, access, lstat, realpath, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { encode, frames } from '../background/frame.js'

// Only a genuinely missing suffix can establish absence. In particular, a
// dangling symlink exists but does not prove what directory it represents.
async function workspace(root, alias = false) {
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
    if (current === root) return canonical
    return alias && dirname(current) !== current ? join(canonical, root.slice(current.length)) : root
  }
  throw new Error('depth')
}

async function project(root) {
  const initial = await workspace(root)
  let current = initial
  for (let depth = 0; depth < 128; depth++) {
    const marker = join(current, '.git')
    let info
    try { info = await lstat(marker) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    if (info) {
      if (!info.isFile() && !info.isDirectory()) throw new Error('invalid marker')
      await access(marker)
      if (await workspace(root) !== initial) throw new Error('project changed')
      return current
    }
    const parent = dirname(current)
    if (current === parent) return initial
    current = parent
  }
  throw new Error('depth')
}

async function directory(root) {
  try {
    const path = await realpath(root)
    const before = await stat(path)
    if (!before.isDirectory()) return { code: 'path-not-directory' }
    await access(path, constants.R_OK | constants.X_OK)
    const after = await stat(root)
    if (await realpath(root) !== path || after.dev !== before.dev || after.ino !== before.ino) throw new Error('changed')
    return { path }
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return { code: 'path-missing' }
    if (['EPERM', 'EACCES'].includes(error.code)) return { code: 'path-unreadable' }
    throw error
  }
}

function probe(input) {
  if (input.op === 'office') return office(input.root)
  if (input.op === 'scan') return scan(input)
  if (input.op === 'load') return load(input)
  if (input.op === 'supplemental') return supplemental(input.root, input.name)
  if (input.op === 'directory') return directory(input.root)
  if (input.op === 'alias') return workspace(input.root, true)
  if (input.op === 'project') return project(input.root)
  if (input.op === 'workspace') return workspace(input.root)
  throw new Error('invalid')
}

const stop = () => process.exit(1)
const lifetime = new Worker(new URL('../background/lifetime.js', import.meta.url))
lifetime.on('error', stop).on('exit', stop)
await once(lifetime, 'message')
process.stdin.on('end', stop).on('error', stop)
process.stdout.on('error', stop)
let busy = false
frames(process.stdin, async request => {
  if (busy) return stop()
  busy = true
  const { id, ...input } = request
  if (!Number.isSafeInteger(id) || !validRequest(input)) return stop()
  try {
    const value = await probe(input)
    if (!validReply(input, value)) throw new Error('invalid')
    process.stdout.write(encode({ id, ok: true, value }))
  } catch { process.stdout.write(encode({ id, ok: false })) }
  finally { busy = false }
}, stop)
