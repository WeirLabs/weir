import { isAbsolute, join } from 'node:path'
import { exact, validRoot } from '../background/validation.js'

export const MAX_ENTRIES = 1024
export const MAX_FILE = 2 * 1024 * 1024
export function locatorFor(root, leaf, nested) {
  const directory = nested ? join(root, leaf) : root
  return { path: join(directory, nested ? 'SKILL.md' : leaf), directory }
}
const validLeaf = leaf => typeof leaf === 'string' && /^[^/\\:\0]{1,255}$/.test(leaf) && !['.', '..'].includes(leaf)
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const name = value => typeof value === 'string' && value.length <= 255 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)
function validRow(row) {
  if (!validLeaf(row?.leaf) || typeof row.nested !== 'boolean') return false
  if (exact(row, ['leaf', 'nested', 'reason'])) return ['absent', 'invalid-frontmatter', 'too-large', 'not-regular', 'changed', 'unreadable'].includes(row.reason)
  const f = row.fields
  return exact(row, ['leaf', 'nested', 'path', 'digest', 'fields']) && (row.nested || row.leaf.endsWith('.md')) &&
    path(row.path) && digest(row.digest) && name(f?.name) && typeof f.description === 'string' && f.description.length > 0 &&
    Object.keys(f).every(k => ['name', 'description', 'invocation', 'metadata', 'whenToUse'].includes(k)) &&
    exact(f.invocation, ['modelInvocable', 'userInvocable']) && Object.values(f.invocation).every(v => typeof v === 'boolean')
}

const path = value => typeof value === 'string' && value.length <= 4096 && isAbsolute(value) && !value.includes('\0')

export function validRequest(input) {
  if (input?.op === 'office') return exact(input, ['op', 'root']) && validRoot(input.root)
  if (exact(input, ['op', 'root', 'base', 'leaf', 'nested', 'path', 'digest', 'name']) && input.op === 'load') {
    return validRoot(input.root) && validRoot(input.base) && validRoot(input.path) && validLeaf(input.leaf) &&
      typeof input.nested === 'boolean' && (input.nested || input.leaf.endsWith('.md')) && digest(input.digest) && name(input.name)
  }
  if (exact(input, ['op', 'root', 'expected', 'skipSystem']) && input.op === 'scan') {
    return validRoot(input.root) && path(input.expected) && typeof input.skipSystem === 'boolean'
  }
  if (exact(input, ['op', 'root', 'name']) && input.op === 'supplemental') {
    return path(input.root) && typeof input.name === 'string' && /^[^/\\:\0]{1,255}$/.test(input.name) && !['.', '..'].includes(input.name)
  }
  return exact(input, ['op', 'root']) && ['workspace', 'project', 'alias', 'directory'].includes(input.op) && path(input.root)
}

export function validReply(input, value) {
  if (input.op === 'office') return exact(value, ['digest', 'length']) && digest(value.digest) &&
    Number.isSafeInteger(value.length) && value.length > 0 && value.length <= MAX_FILE
  if (input.op === 'load') return exact(value, ['name', 'content']) && value.name === input.name &&
    typeof value.content === 'string' && Buffer.byteLength(value.content) <= MAX_FILE
  if (input.op === 'scan') return (exact(value, ['missing']) && value.missing === true) ||
    (exact(value, ['base', 'rows']) && validRoot(value.base) && Array.isArray(value.rows) && value.rows.length <= MAX_ENTRIES && value.rows.every(validRow))
  if (input.op === 'supplemental') return typeof value === 'boolean'
  if (input.op === 'directory') return (exact(value, ['path']) && path(value.path)) ||
    (exact(value, ['code']) && ['path-missing', 'path-not-directory', 'path-unreadable'].includes(value.code))
  return ['workspace', 'project', 'alias'].includes(input.op) && path(value)
}
