import { isDelegatedChild } from '../../shared/child-scope.js'
import { LIVE_STATUSES } from '../store/contracts.js'

export const TASTE_SECTION_NAME = 'weir:taste'
export const TASTE_SECTION_ORDER = 620
export const TASTE_VARIABLE_NAME = 'weir_taste_card'
export const DEFAULT_HOT_MAX_ENTRIES = 20
export const DEFAULT_HOT_MAX_TOKENS = 800

const HEADER = '# User Preferences & Taste (Active)\nApply these established preferences to low-risk, reversible choices and mention the preference briefly in your summary. Use taste_recall for deeper guidance.'
const weight = entry => (entry.reinforcements ?? 0) + (entry.appliedCount ?? 0)
const oneLine = text => text.replace(/\s+/gu, ' ').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('{{', '&#123;&#123;')

export function compareTasteEntries(a, b) {
  return Number(b.tier === 'hot') - Number(a.tier === 'hot') ||
    Number(b.scope === 'workspace') - Number(a.scope === 'workspace') ||
    Number(b.status === 'active') - Number(a.status === 'active') ||
    weight(b) - weight(a) || (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0)
}

function selectBoundedTasteEntries(entries, { header, footer = '', maxEntries, maxChars }) {
  let text = header
  const included = []
  const linesById = new Map()
  for (const entry of entries) {
    if (included.length >= maxEntries) break
    const exceptions = entry.exceptions?.length ? `; Except: ${entry.exceptions.map(oneLine).join('; ')}` : ''
    const tags = entry.categories?.length ? `|${entry.categories.join(',')}` : ''
    const line = `- [${entry.scope}${tags}] When ${oneLine(entry.when)}: Prefer ${oneLine(entry.prefer)} over ${oneLine(entry.over)}. (Because: ${oneLine(entry.because)}${exceptions})`
    if (text.length + 1 + line.length + footer.length > maxChars) continue
    text += `\n${line}`
    included.push(entry)
    linesById.set(entry.entryId, { entry, line })
  }
  return { included, linesById, text: included.length ? text + footer : '' }
}

export function renderBoundedTasteEntries(entries, options) {
  return selectBoundedTasteEntries(entries, options).text
}

export function hotTasteEntries(entries) {
  return entries.filter(entry => entry.deletedAt == null && LIVE_STATUSES.includes(entry.status) && entry.tier !== 'warm').sort(compareTasteEntries)
}

export function selectTasteCardSnapshot({ entries, context = undefined, enabled = true, hotMaxEntries = DEFAULT_HOT_MAX_ENTRIES, hotMaxTokens = DEFAULT_HOT_MAX_TOKENS }) {
  if (!enabled || isDelegatedChild(context)) return { included: [], linesById: new Map(), text: '' }
  return selectBoundedTasteEntries(hotTasteEntries(entries), { header: HEADER, maxEntries: hotMaxEntries, maxChars: hotMaxTokens * 4 })
}

export function summarizeTasteCard({ entries, enabled = true, hotMaxEntries = DEFAULT_HOT_MAX_ENTRIES, hotMaxTokens = DEFAULT_HOT_MAX_TOKENS }) {
  const { included, text } = selectTasteCardSnapshot({ entries, enabled, hotMaxEntries, hotMaxTokens })
  return { includedCount: included.length, pinnedCount: included.filter(entry => entry.tier === 'hot').length,
    maxEntries: hotMaxEntries, estimatedTokens: Math.ceil(text.length / 4), maxTokens: hotMaxTokens }
}

export function renderTasteDelta(previous, current, { maxChars }) {
  const open = '<system-reminder>'
  const close = '</system-reminder>'
  const reminder = lines => [open, ...lines, close].join('\n')
  if (previous.enabled === true && current.enabled === false) {
    return reminder(['User preferences and taste injection was disabled for this session. Earlier preferences no longer apply.'])
  }

  const lines = previous.enabled === false && current.enabled === true
    ? ['User preferences and taste injection is enabled again for this session.'] : []
  const addedHeading = 'Added or updated preferences:'
  let remaining = maxChars - reminder([...lines, addedHeading]).length
  const added = []
  for (const [id, { line }] of current.linesById) {
    if (previous.linesById.get(id)?.line === line || line.length + 1 > remaining) continue
    added.push(line)
    remaining -= line.length + 1
  }
  if (added.length) lines.push(addedHeading, ...added)

  // Retractions must survive even if a budget reduction leaves no room for new lines.
  const removed = []
  for (const [id, { entry }] of previous.linesById) {
    if (current.linesById.has(id)) continue
    const summary = Array.from(entry.prefer?.trim() || id)
    removed.push(`- ${oneLine(summary.length > 120 ? `${summary.slice(0, 119).join('')}…` : summary.join(''))}`)
  }
  if (removed.length) lines.push('No longer active in this session:', ...removed)
  return lines.length ? reminder(lines) : ''
}
