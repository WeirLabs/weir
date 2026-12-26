// Private to the fixed helper. A directory is one job, never one spawn per file.
import { constants, open, opendir, readdir, realpath, stat, lstat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { parseFrontmatter, parseSkillText } from './frontmatter.js'
import { MAX_FRAME } from '../background/frame.js'
import { MAX_ENTRIES, MAX_FILE, locatorFor } from './skill-source-contract.js'

const info = path => stat(path, { bigint: true })
function same(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs
}
function requireSame(a, b) {
  if (!same(a, b)) throw new Error('changed')
}

// Electron synthesizes a fresh inode for each virtual stat. Pin the physical
// container for this helper's lifetime (Electron also caches archive handles).
const archive = process.versions.electron && process.resourcesPath && join(process.resourcesPath, 'app.asar')
const preset = archive && join(archive, 'dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills')
const members = ['dsh-doc', 'dsh-upgrade-plugin']
const packages = archive && join(archive, 'dsh/node_modules/@deepseek-ai')
const archived = root => Boolean(archive && (root === preset || root === packages))
const officeFiles = ['dsh/package.json', 'dsh-skill-office/package.json', 'dsh-skill-office/assets/office/SKILL.md']
let pinned
async function rootInfo(root) {
  if (!archived(root)) return info(root)
  const physical = createRequire(import.meta.url)('original-fs').promises
  const current = await physical.lstat(archive, { bigint: true })
  if (!current.isFile() || await physical.realpath(archive) !== archive || await realpath(root) !== root ||
      !(await lstat(root)).isDirectory()) throw new Error('changed')
  pinned ??= current
  requireSame(pinned, current)
  return current
}

async function memberInfo(root, file) {
  if (root === preset ? !members.some(name => file === join(preset, name, 'SKILL.md'))
    : !officeFiles.some(path => file === join(packages, path))) throw new Error('changed')
  const physical = createRequire(import.meta.url)('original-fs').promises
  try {
    await physical.lstat(archive + '.unpacked' + file.slice(archive.length))
    throw new Error('changed')
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (await realpath(file) !== file) throw new Error('changed')
  return lstat(file, { bigint: true })
}

async function readSource(root, file, budget, expected = undefined) {
  const path = await realpath(file)
  if (expected && expected.path !== path) throw new Error('changed')
  const before = archived(root) ? await memberInfo(root, file) : await info(path)
  if (!before.isFile()) throw new Error('not-regular')
  if (before.size > MAX_FILE || before.size > budget.left) throw new Error('too-large')
  const size = Number(before.size)
  budget.left -= size
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile() || opened.size !== before.size) throw new Error('changed')
    if (!archived(root)) requireSame(before, opened)
    const buffer = Buffer.alloc(size + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead !== size) throw new Error('changed')
    const bytes = buffer.subarray(0, size)
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (expected?.digest !== undefined && expected.digest !== digest) throw new Error('changed')
    requireSame(opened, await handle.stat({ bigint: true }))
    if (archived(root)) {
      const after = await memberInfo(root, file)
      if (!after.isFile() || after.size !== before.size) throw new Error('changed')
    } else requireSame(before, await info(file))
    if (path !== await realpath(file)) throw new Error('changed')
    return { path, digest, bytes }
  } finally { await handle.close() }
}

// Verify both package manifests and the exact installed asset, not a provider-supplied path.
export async function office(root) {
  if (await realpath(root) !== root || (!archived(root) && /\.asar(?:[\\/]|$)/i.test(root))) throw new Error('changed')
  const before = await rootInfo(root)
  const budget = { left: MAX_FILE }
  const read = async index => {
    const path = join(root, officeFiles[index])
    const { bytes } = await readSource(root, path, budget, { path })
    return new TextDecoder('utf8', { fatal: true }).decode(bytes)
  }
  if (JSON.parse(await read(0)).name !== '@deepseek-ai/dsh' ||
      JSON.parse(await read(1)).name !== '@deepseek-ai/dsh-skill-office') throw new Error('changed')
  const text = await read(2)
  requireSame(before, await rootInfo(root))
  const header = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u.exec(text)
  if (!header) throw new Error('invalid-frontmatter')
  const body = text.slice(header[0].length).trim()
  return { digest: createHash('sha256').update(body).digest('hex'), length: body.length }
}
async function readSkill(root, file, budget, expected = undefined) {
  const { path, digest, bytes } = await readSource(root, file, budget, expected)
  const text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes)
  let parsed
  try { parsed = parseSkillText(text) } catch { throw new Error('invalid-frontmatter') }
  return { path, digest, parsed }
}

export async function supplemental(root, name) {
  const base = await realpath(root)
  if (base === preset && root !== base) return false
  const before = await rootInfo(root)
  const file = locatorFor(base, name, true).path
  const { bytes } = await readSource(root, file, { left: MAX_FILE }, { path: file })
  const text = new TextDecoder('utf8', { fatal: true }).decode(bytes)
  requireSame(before, await rootInfo(root))
  return parseFrontmatter(text)?.data?.name === name && await realpath(root) === base
}

export async function load(input) {
  const { root, base, leaf, nested, name } = input
  if (await realpath(root) !== base) throw new Error('changed')
  const before = await rootInfo(root)
  const { parsed } = await readSkill(root, locatorFor(root, leaf, nested).path, { left: MAX_FILE }, input)
  requireSame(before, await rootInfo(root))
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
  const before = await rootInfo(base)
  if (base === preset ? root !== base : !before.isDirectory()) throw new Error('not a directory')
  const entries = []
  const directory = base === preset ? await readdir(base, { withFileTypes: true }) : await opendir(base)
  for await (const entry of directory) {
    if (base === preset && (!entry.isDirectory() || !members.includes(entry.name))) throw new Error('changed')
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
      const { path, digest, parsed } = await readSkill(base, locatorFor(base, leaf, nested).path, budget)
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
  requireSame(before, await rootInfo(root))
  if (base !== await realpath(root)) throw new Error('changed')
  return { base, rows }
}
