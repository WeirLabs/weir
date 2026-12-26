import { isAbsolute } from 'node:path'
import { exact } from '../background/validation.js'

const path = value => typeof value === 'string' && value.length <= 4096 && isAbsolute(value) && !value.includes('\0')

export function validRequest(input) {
  if (exact(input, ['op', 'root', 'name']) && input.op === 'supplemental') {
    return path(input.root) && typeof input.name === 'string' && /^[^/\\:\0]{1,255}$/.test(input.name) && !['.', '..'].includes(input.name)
  }
  return exact(input, ['op', 'root']) && ['workspace', 'project', 'alias', 'directory'].includes(input.op) && path(input.root)
}

export function validReply(input, value) {
  if (input.op === 'supplemental') return typeof value === 'boolean'
  if (input.op === 'directory') return (exact(value, ['path']) && path(value.path)) ||
    (exact(value, ['code']) && ['path-missing', 'path-not-directory', 'path-unreadable'].includes(value.code))
  return ['workspace', 'project', 'alias'].includes(input.op) && path(value)
}
