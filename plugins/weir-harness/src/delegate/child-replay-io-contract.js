import { invalidReference } from './timeline.js'
import { validTable } from './whitelist-contract.js'
import { exact, ownData, validRoot } from '../background/validation.js'

const segment = value => typeof value === 'string' && value.length <= 200 && /^[\w-][\w.-]*$/.test(value) &&
  !value.endsWith('.') && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(value)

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
  // Bound the cumulative work *before* cloning, trimming IDs or serializing.
  let remaining = MAX_BYTES
  const text = s => typeof s === 'string' && (remaining -= s.length) >= 0
  function list(a, empty = false) {
    if (!Array.isArray(a) || Object.getPrototypeOf(a) !== Array.prototype || a.length > 12288 ||
      Reflect.ownKeys(a).length !== a.length + 1) return false
    for (let i = 0; i < a.length; i++) {
      if (!ownData(a, i) || !text(a[i]) || (!empty && !a[i].length)) return false
    }
    return true
  }
  if (!segment(childId)) return false
  if (!r || !fields(r, [...required, ...optional.filter(key => Object.hasOwn(r, key))]) ||
    r.version !== 1 || r.childId !== childId || !segment(r.parentId) || r.parentId === childId ||
    !['one-shot', 'supervised', 'continuable'].includes(r.lane) || typeof r.readOnly !== 'boolean' ||
    !text(r.label) || !text(r.persona) ||
    !fields(r.target, ['kind', 'name']) || !['category', 'agent'].includes(r.target.kind) ||
    !text(r.target.name) || !r.target.name.length ||
    ('tasteSliceId' in r && r.tasteSliceId !== childId)) return false
  const filter = r.readOnly ? 'allow' : 'deny'
  if (!fields(r.toolFilter, [filter]) || !list(r.toolFilter[filter])) return false
  if ('timeline' in r && (!fields(r.timeline, ['tree', 'tasks']) || !text(r.timeline.tree) ||
    !list(r.timeline.tasks) || invalidReference(r.timeline) !== null)) return false
  if ('shellCeiling' in r) {
    const keys = ['allow', 'gitAllow', 'deny']
    if (!r.readOnly || !r.toolFilter.allow.some(name => name === 'bash' || name === 'pwsh') ||
      !fields(r.shellCeiling, keys) || !keys.every(k => list(r.shellCeiling[k], true) && validTable(r.shellCeiling[k], 12288))) return false
  }
  const w = r.worktree
  return w === null || (r.lane !== 'continuable' && fields(w, ['laneId', 'lanePath', 'readOnly', 'scope']) &&
    text(w.laneId) && w.laneId.length > 0 && validRoot(w.lanePath) && w.readOnly === r.readOnly &&
    (w.scope === null || list(w.scope)))
}
