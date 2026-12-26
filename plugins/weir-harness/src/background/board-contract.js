import { isAbsolute } from 'node:path'
import { exact } from './validation.js'

export const LOG = /^session\.v([1-9][0-9]*)\.jsonl(?:\.zstd)?$/
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/
const session = id => typeof id === 'string' && ID.test(id)
export const HEADER_LIMIT = 256 * 1024
export const INPUT_LIMIT = 512 * 1024
export const CHUNK = 4096
export const issues = ['ambiguous Session directories', 'ambiguous canonical log', 'unsupported canonical generation number',
  'Session header identity/cwd mismatch', 'untrusted Session path', 'durable Session log unavailable; sidecars preserved', 'unreadable Session header']

// No absolute filesystem target or unprojected header crosses the pipe.
function inspection(value, { sessionId }) {
  if (value?.sessionId !== sessionId) return false
  if (exact(value, ['sessionId', 'issue'])) return issues.includes(value.issue)
  if (!exact(value, ['sessionId', 'workspace', 'logName', 'identity', 'header', 'bytesRead', 'outputBytes'])) return false
  const { workspace, logName, identity, header, bytesRead, outputBytes } = value
  if (typeof workspace !== 'string' || !workspace || workspace.length > 255 || /[\\/:\0]/.test(workspace) || workspace === '.' || workspace === '..') return false
  if (typeof identity !== 'string' || !/^\d{1,20}(:\d{1,20}){3}$/.test(identity)) return false
  const version = typeof logName === 'string' && Number(LOG.exec(logName)?.[1])
  return Number.isSafeInteger(version) && exact(header, ['type', 'id', 'version', 'cwd', 'delegationDepth', 'parentSession', 'isSeeded']) &&
    header.type === 'session' && header.id === sessionId && header.version === version && typeof header.cwd === 'string' &&
    isAbsolute(header.cwd) && header.cwd.length <= 4096 && !header.cwd.includes('\0') && typeof header.isSeeded === 'boolean' &&
    Number.isSafeInteger(header.delegationDepth) && header.delegationDepth >= 0 &&
    (header.parentSession === null ? header.delegationDepth === 0 : session(header.parentSession)) &&
    Number.isSafeInteger(bytesRead) && bytesRead > 0 && bytesRead <= INPUT_LIMIT &&
    Number.isSafeInteger(outputBytes) && outputBytes > 0 && outputBytes <= HEADER_LIMIT + CHUNK
}
function count(value, input) {
  return exact(value, ['location', 'entryCount']) && inspection(value.location, input) && !value.location.issue &&
    Number.isSafeInteger(value.entryCount) && value.entryCount >= 0
}
const results = new Map([['boardInspect', inspection], ['boardCount', count]])

export function boardOperation(op, input) {
  if (!results.has(op) || !exact(input, ['sessionId']) || !session(input.sessionId)) return
  return { lane: 'probe', board: true, target: input.sessionId }
}

export function boardResult(op, value, input) {
  return results.get(op)?.(value, input) === true
}
