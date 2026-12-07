import { modeBadge, validModeId } from './schema.js'

export const MODE_PROJECTION_KEY = 'weirMode'
// DSH persists CommandResult.text verbatim; the terminal Markdown comment
// carries the versioned receipt without expanding the visible confirmation.
const marker = '\n\n<!-- weir-mode:v1 '
export const OFF = Object.freeze({ kind: 'off' })
export const modeKey = value => value && value.kind !== 'off' ? `${value.kind}:${value.scope ?? ''}:${value.id}` : ''

export function parseModeInput(input) {
  const words = typeof input === 'string' ? input.trim().split(/\s+/) : ['']
  if (words.length === 2 && words[0] === 'pin' && words[1]) return { kind: 'skill', id: words[1] }
  if (words.length !== 1) return null
  if (words[0] === 'off' || words[0] === 'default') return OFF
  if (words[0] === 'list') return { kind: 'list' }
  if (words[0] === 'status' || words[0] === '') return { kind: 'status' }
  return validModeId(words[0]) ? { kind: 'file', id: words[0] } : null
}

export function transitionReceipt(text, record) {
  return text + marker + JSON.stringify(record).replaceAll('-', '\\u002d').replaceAll('<', '\\u003c').replaceAll('>', '\\u003e') + ' -->'
}

function readReceipt(text, target) {
  const start = typeof text === 'string' ? text.lastIndexOf(marker) : -1
  if (start === -1 || !text.endsWith(' -->')) return null
  try {
    const record = JSON.parse(text.slice(start + marker.length, -4))
    if (record?.target?.kind !== target.kind || record.target.id !== target.id) return null
    record.target = record.target.kind === 'off' ? OFF : viewBadge(record.target)
    if (record.warnings !== undefined && !strings(record.warnings)) return null
    return record
  } catch { return null }
}

export function initialModeState() {
  return { inTurn: false, active: null, pending: null, warnings: [], running: {}, activeRecord: null, pendingRecord: null }
}

function promote(state, record) {
  return { ...state, pending: null, pendingRecord: null, active: record.target.kind === 'off' ? null : record.target, activeRecord: record, warnings: record.warnings ?? [] }
}

export function foldModeState(state, event) {
  const data = event?.data
  switch (event?.type) {
    case 'turn/start': return state.inTurn ? state : { ...state, inTurn: true }
    case 'step/end': return state.pendingRecord ? promote(state, state.pendingRecord) : state
    case 'turn/end': {
      const next = state.inTurn ? { ...state, inTurn: false } : state
      return next.pendingRecord ? promote(next, next.pendingRecord) : next
    }
    case 'command/run': {
      if (data?.name !== 'mode' || typeof data.commandId !== 'string') return state
      const target = parseModeInput(data.args)
      if (!target || ['list', 'status'].includes(target.kind)) return state
      return { ...state, running: { ...state.running, [data.commandId]: target } }
    }
    case 'command/done': {
      if (typeof data?.commandId !== 'string' || !Object.hasOwn(state.running, data.commandId)) return state
      const { [data.commandId]: target, ...running } = state.running
      const next = { ...state, running }
      const record = data.kind === 'success' && readReceipt(data.text, target)
      if (!record) return next
      if (modeKey(record.target) === modeKey(state.active)) {
        const activeRecord = state.activeRecord && Number.isSafeInteger(record.rebasedCapabilitiesRevision)
          ? { ...state.activeRecord, appliedCapabilitiesRevision: record.rebasedCapabilitiesRevision } : state.activeRecord
        return { ...next, activeRecord, pending: null, pendingRecord: null, warnings: record.warnings?.length ? [...state.warnings, ...record.warnings] : state.warnings }
      }
      if (state.inTurn) return { ...next, pending: record.target, pendingRecord: record }
      return promote(next, record)
    }
    default: return state
  }
}

const strings = value => Array.isArray(value) && value.every(part => typeof part === 'string')
function viewBadge(badge) {
  if (!badge || !['skill', 'file'].includes(badge.kind) || typeof badge.id !== 'string' || typeof badge.name !== 'string') throw new Error('Invalid mode badge.')
  if (['description', 'icon', 'color'].some(key => badge[key] !== undefined && typeof badge[key] !== 'string')) throw new Error('Invalid mode display fields.')
  if (badge.kind === 'file' && (!validModeId(badge.id) || !['builtin', 'profile', 'project'].includes(badge.scope))) throw new Error('Invalid file mode badge.')
  return modeBadge(badge)
}
function parseView(value) {
  if (!value || !strings(value.warnings)) throw new Error('Invalid mode view.')
  return {
    active: value.active === null ? null : viewBadge(value.active),
    pending: value.pending === null ? null : value.pending?.kind === 'off' ? OFF : viewBadge(value.pending),
    warnings: value.warnings,
  }
}
export function modeView(state) {
  return { active: state.active, pending: state.pending, warnings: state.warnings }
}
const views = new WeakMap()
const projectionView = state => {
  const cached = views.get(state.warnings)
  if (cached?.active === state.active && cached.pending === state.pending) return cached
  const view = modeView(state)
  views.set(state.warnings, view)
  return view
}
export const modeProjection = {
  key: MODE_PROJECTION_KEY,
  stateVersion: 1,
  init: initialModeState,
  apply: foldModeState,
  stateSchema: { parse(value) {
    parseView(value)
    if (typeof value.inTurn !== 'boolean' || !value.running || typeof value.running !== 'object' || !Object.hasOwn(value, 'activeRecord') || !Object.hasOwn(value, 'pendingRecord')) throw new Error('Invalid mode projection state.')
    return value
  } },
  wire: { viewSchema: { parse: parseView }, view: projectionView },
}
