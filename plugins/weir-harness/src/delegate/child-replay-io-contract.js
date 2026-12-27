import { invalidReference } from './timeline.js'
import { validTable } from './whitelist-contract.js'
import { exact, validRoot } from '../background/validation.js'

const segment = value => typeof value === 'string' && /^[\w-][\w.-]{0,199}$/.test(value)

export function validRequest(message) {
  const keys = ['home', 'name', 'childId', 'cwd']
  if ('receipt' in message) {
    keys.push('receipt')
    if (!validRecord(message.receipt, message.childId) || Buffer.byteLength(JSON.stringify(message.receipt)) > MAX_BYTES) return false
  }
  return exact(message, keys) && validRoot(message.home) &&
    segment(message.name) && segment(message.childId) && validRoot(message.cwd)
}

export const MAX_BYTES = 512 * 1024
const required = ['version', 'parentId', 'childId', 'lane', 'label', 'persona', 'target', 'toolFilter', 'readOnly', 'worktree']
const optional = ['shellCeiling', 'timeline', 'tasteSliceId']
const fields = (object, keys) => exact(object, keys) && Reflect.ownKeys(object).length === keys.length

// Only the storage shape; the live registry, parent relationship and admission
// checks belong to the caller. Do not turn an unchecked record into authority.
export function validRecord(r, childId) {
  if (!r || !fields(r, [...required, ...optional.filter(key => Object.hasOwn(r, key))]) ||
    r.version !== 1 || r.childId !== childId || !segment(r.parentId) || r.parentId === childId ||
    !['one-shot', 'supervised', 'continuable'].includes(r.lane) || typeof r.readOnly !== 'boolean' ||
    typeof r.label !== 'string' || typeof r.persona !== 'string' ||
    !fields(r.target, ['kind', 'name']) || !['category', 'agent'].includes(r.target.kind) ||
    typeof r.target.name !== 'string' || !r.target.name.length ||
    ('tasteSliceId' in r && r.tasteSliceId !== childId)) return false
  const filter = r.readOnly ? 'allow' : 'deny'
  const list = a => Array.isArray(a) && a.length <= 12288 && a.every(s => typeof s === 'string' && s.length > 0)
  if (!fields(r.toolFilter, [filter]) || !list(r.toolFilter[filter])) return false
  if ('timeline' in r && (!fields(r.timeline, ['tree', 'tasks']) || !list(r.timeline.tasks) || invalidReference(r.timeline) !== null)) return false
  if ('shellCeiling' in r) {
    const keys = ['allow', 'gitAllow', 'deny']
    if (!r.readOnly || !r.toolFilter.allow.some(name => name === 'bash' || name === 'pwsh') ||
      !fields(r.shellCeiling, keys) || !keys.every(k => validTable(r.shellCeiling[k], 12288))) return false
  }
  const w = r.worktree
  return w === null || (r.lane !== 'continuable' && fields(w, ['laneId', 'lanePath', 'readOnly', 'scope']) &&
    typeof w.laneId === 'string' && w.laneId.length > 0 && validRoot(w.lanePath) && w.readOnly === r.readOnly &&
    (w.scope === null || list(w.scope)))
}
