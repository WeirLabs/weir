// Private to the fixed helper. A directory is one job, never one spawn per file.
import { constants, open, opendir, realpath, stat, lstat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { parseSkillText } from './frontmatter.js'
import { MAX_FRAME } from '../background/frame.js'
import { MAX_ENTRIES, MAX_FILE, locatorFor } from './skill-source-contract.js'

const info = path => stat(path, { bigint: true })
function same(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs
}
function requireSame(a, b) {
  if (!same(a, b)) throw new Error('changed')
}

async function readSkill(file, budget, expected = undefined) {
  const path = await realpath(file)
  if (expected && expected.path !== path) throw new Error('changed')
  const before = await info(path)
  if (!before.isFile()) throw new Error('not-regular')
  if (before.size > MAX_FILE || before.size > budget.left) throw new Error('too-large')
  const size = Number(before.size)
  budget.left -= size
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    requireSame(before, await handle.stat({ bigint: true }))
    const buffer = Buffer.alloc(size + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead !== size) throw new Error('changed')
    const bytes = buffer.subarray(0, size)
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (expected && expected.digest !== digest) throw new Error('changed')
    requireSame(before, await handle.stat({ bigint: true }))
    requireSame(before, await info(file))
    if (path !== await realpath(file)) throw new Error('changed')
    const text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes)
    let parsed
    try { parsed = parseSkillText(text) } catch { throw new Error('invalid-frontmatter') }
    return { path, digest, parsed }
  } finally { await handle.close() }
}

export async function load(input) {
  const { root, base, leaf, nested, name } = input
  if (await realpath(root) !== base) throw new Error('changed')
  const before = await info(root)
  const { parsed } = await readSkill(locatorFor(root, leaf, nested).path, { left: MAX_FILE }, input)
  requireSame(before, await info(root))
  if (parsed.name !== name || await realpath(root) !== base) throw new Error('changed')
  return { name, content: parsed.content }
}

export async function scan({ root, expected, skipSystem }) {
  try { await lstat(root) } catch (error) {
    if (error.code === 'ENOENT') return { missing: true }
    throw error
  }
  const base = await realpath(root)
  const key = process.platform === 'win32' ? base.replaceAll('\\', '/').toLowerCase() : base
  if (key !== expected) throw new Error('changed')
  const before = await info(base)
  if (!before.isDirectory()) throw new Error('not a directory')
  const entries = []
  for await (const entry of await opendir(base)) {
    if (entries.length >= MAX_ENTRIES || entry.name.includes('\ufffd')) throw new Error('directory limit')
    entries.push(entry)
  }
  const rows = []
  const budget = { left: 32 * 1024 * 1024 }
  let remaining = 1024 * 1024
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const leaf = entry.name
    if (skipSystem && leaf === '.system') continue
    let nested = false, row
    try {
      const type = entry.isSymbolicLink() ? await stat(join(base, leaf)) : entry
      nested = type.isDirectory()
      if (!nested && !leaf.endsWith('.md')) continue
      const { path, digest, parsed } = await readSkill(locatorFor(base, leaf, nested).path, budget)
      const { content, ...fields } = parsed
      const reply = { id: Number.MAX_SAFE_INTEGER, ok: true, value: { name: fields.name, content } }
      if (Buffer.byteLength(JSON.stringify(reply)) + 1 > MAX_FRAME) throw new Error('too-large')
      if (Buffer.byteLength(JSON.stringify(fields)) > 65536) throw new Error('too-large')
      row = { leaf, nested, path, digest, fields }
    } catch (error) {
      const reason = error.code === 'ENOENT' ? 'absent' :
        ['invalid-frontmatter', 'too-large', 'not-regular', 'changed'].includes(error.message) ? error.message : 'unreadable'
      row = { leaf, nested, reason }
    }
    remaining -= Buffer.byteLength(JSON.stringify(row)) + 1
    if (remaining < 0) throw new Error('metadata limit')
    rows.push(row)
  }
  requireSame(before, await info(root))
  if (base !== await realpath(root)) throw new Error('changed')
  return { base, rows }
}
