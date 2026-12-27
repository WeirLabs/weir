// Helper-only. Never follow a link, silently skip an entry, or accept a
// successful write as proof that the whole source is present in the archive.
import fs from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { atomic, directoryKey, readRegular, ledgerIO } from './ledger-io.js'
import { normalizeRoot } from './rules.js'

const LIMIT = 8 * 1024 * 1024
function requireSafe(ok) {
  if (!ok) throw new Error('Scratch verification failed')
}

function scan(root) {
  const tree = new Map()
  let left = LIMIT
  function visit(name, depth) {
    requireSafe(depth <= 32 && tree.size < 1024 && name.length <= 4096)
    const path = join(root, name)
    const stat = fs.lstatSync(path, { bigint: true })
    if (stat.isFile()) {
      requireSafe(name && stat.size <= left)
      const { bytes, version } = readRegular(path, left)
      requireSafe(bytes && version === `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`)
      left -= bytes.length
      tree.set(name, { bytes, version })
      return
    }
    requireSafe(stat.isDirectory())
    const key = directoryKey(path)
    requireSafe(key)
    tree.set(name, { key, version: `${key}:${stat.ctimeNs}:${stat.mtimeNs}` })
    const dir = fs.opendirSync(path)
    try {
      for (let i = 0; i <= 1024; i++) {
        const entry = dir.readSync()
        if (!entry) return
        requireSafe(!entry.name.includes('\ufffd'))
        visit(join(name, entry.name), depth + 1)
      }
      throw new Error('Scratch entry limit exceeded')
    } finally { dir.closeSync() }
  }
  if (directoryKey(root)) visit('', 0)
  return tree
}

function digest(tree) {
  const hash = createHash('sha256')
  for (const name of [...tree.keys()].sort()) {
    const { version, bytes } = tree.get(name)
    hash.update(JSON.stringify([name, version]))
    if (bytes) hash.update(bytes)
  }
  return hash.digest('hex')
}

function verify(source, archive) {
  for (const [name, row] of source) {
    const copy = archive.get(name)
    requireSafe(row.bytes ? copy?.bytes?.equals(row.bytes) : copy?.key)
  }
}

export function scratch(main, { root, id, identity, proof, fence }, verifyOnly) {
  requireSafe(typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id) && normalizeRoot(root) === root)
  const lane = join(main, root, id), from = join(lane, '.weir'), to = join(main, '.weir', 'lanes', id)
  requireSafe(!to.startsWith(lane + sep) && !lane.startsWith(to + sep) && lane !== to)
  const base = directoryKey(main), parents = [join(main, '.weir'), dirname(to)]
  const keys = parents.map(dir => directoryKey(dir))
  function checkRoots() {
    requireSafe(base && directoryKey(main) === base && identity && directoryKey(lane) === identity)
    parents.forEach((dir, i) => requireSafe(directoryKey(dir) === keys[i]))
  }
  function checkFence() {
    requireSafe(fence?.directory === dirname(lane) && fence.lock &&
      ledgerIO('read', fence.directory, { lock: fence.lock, verify: true }).version === fence.version)
  }
  checkFence()
  checkRoots()
  const source = scan(from), before = scan(to)
  const expected = digest(source), previous = digest(before)
  const receipt = archive => createHash('sha256').update(JSON.stringify([base, keys, identity, expected, digest(archive)])).digest('hex')
  if (verifyOnly) {
    requireSafe(receipt(before) === proof)
    verify(source, before)
    checkRoots()
    checkFence()
    return true
  }
  return () => {
    checkRoots()
    requireSafe(digest(scan(from)) === expected && digest(scan(to)) === previous)
    checkFence()
    if (!source.size) return { copied: false, proof: receipt(before) }
    parents.forEach((dir, i) => { keys[i] = directoryKey(dir, true) })
    const created = new Map()
    for (const [name, row] of source) {
      checkRoots()
      const path = join(to, name), old = before.get(name)
      if (name) requireSafe(directoryKey(dirname(path)) === created.get(dirname(path)))
      if (!row.bytes) {
        requireSafe(!old || old.key)
        const key = directoryKey(path, true)
        requireSafe(key && (!old || key === old.key))
        created.set(path, key)
      } else {
        requireSafe(!old || old.bytes)
        atomic(path, row.bytes, () => {
          checkRoots()
          requireSafe(directoryKey(dirname(path)) === created.get(dirname(path)) &&
            readRegular(path, LIMIT).version === (old?.version ?? null))
        })
      }
    }
    const archive = scan(to)
    verify(source, archive)
    for (const [path, key] of created) requireSafe(directoryKey(path) === key)
    requireSafe(digest(scan(from)) === expected)
    checkRoots()
    return { copied: true, proof: receipt(archive) }
  }
}
