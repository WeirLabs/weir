// Private whitelist probe. Only these five tables can cross the pipe; no file text.
import { exact } from '../background/validation.js'

export const WHITELIST_KEYS = Object.freeze([
  'robashAllow', 'robashGitAllow', 'robashDeny', 'robashPwshAllow', 'robashPwshDeny',
])
export const MAX_BYTES = 256 * 1024
export const validPath = path => typeof path === 'string' && path.length > 0 && path.length <= 4096 && !path.includes('\0')
export const validTable = (value, limit = 4096) => Array.isArray(value) && value.length <= limit &&
  value.every(entry => typeof entry === 'string' && entry.length <= 1024)
export const validTables = value => exact(value, WHITELIST_KEYS) &&
  WHITELIST_KEYS.every(key => value[key] === null || validTable(value[key])) && Buffer.byteLength(JSON.stringify(value)) <= MAX_BYTES + 512
