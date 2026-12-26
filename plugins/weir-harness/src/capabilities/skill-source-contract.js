import { isAbsolute } from 'node:path'
import { exact } from '../background/validation.js'

const path = value => typeof value === 'string' && value.length <= 4096 && isAbsolute(value) && !value.includes('\0')

export function validRequest(input) {
  return exact(input, ['op', 'root']) && ['workspace', 'project', 'alias'].includes(input.op) && path(input.root)
}

export function validReply(input, value) {
  return ['workspace', 'project', 'alias'].includes(input.op) && path(value)
}
