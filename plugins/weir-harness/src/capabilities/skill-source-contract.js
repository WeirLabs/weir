import { isAbsolute } from 'node:path'
import { exact } from '../background/validation.js'

const path = value => typeof value === 'string' && value.length <= 4096 && isAbsolute(value) && !value.includes('\0')

export function validRequest(input) {
  return exact(input, ['op', 'root']) && ['workspace', 'project', 'alias', 'directory'].includes(input.op) && path(input.root)
}

export function validReply(input, value) {
  if (input.op === 'directory') return (exact(value, ['path']) && path(value.path)) ||
    (exact(value, ['code']) && ['path-missing', 'path-not-directory', 'path-unreadable'].includes(value.code))
  return ['workspace', 'project', 'alias'].includes(input.op) && path(value)
}
