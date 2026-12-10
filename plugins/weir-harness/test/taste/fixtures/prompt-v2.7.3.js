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
  for (const entry of entries) {
    if (included.length >= maxEntries) break
    const exceptions = entry.exceptions?.length ? `; Except: ${entry.exceptions.map(oneLine).join('; ')}` : ''
    const tags = entry.categories?.length ? `|${entry.categories.join(',')}` : ''
    const line = `\n- [${entry.scope}${tags}] When ${oneLine(entry.when)}: Prefer ${oneLine(entry.prefer)} over ${oneLine(entry.over)}. (Because: ${oneLine(entry.because)}${exceptions})`
    if (text.length + line.length + footer.length > maxChars) continue
    text += line
    included.push(entry)
  }
  return { included, text: included.length ? text + footer : '' }
}

export function renderBoundedTasteEntries(entries, options) {
  return selectBoundedTasteEntries(entries, options).text
}

export function hotTasteEntries(entries) {
  return entries.filter(entry => entry.deletedAt == null && LIVE_STATUSES.includes(entry.status) && entry.tier !== 'warm').sort(compareTasteEntries)
}

function selectTasteCard(entries, { enabled, hotMaxEntries, hotMaxTokens }) {
  if (!enabled) return { included: [], text: '' }
  return selectBoundedTasteEntries(hotTasteEntries(entries), { header: HEADER, maxEntries: hotMaxEntries, maxChars: hotMaxTokens * 4 })
}

export function summarizeTasteCard({ entries, enabled = true, hotMaxEntries = DEFAULT_HOT_MAX_ENTRIES, hotMaxTokens = DEFAULT_HOT_MAX_TOKENS }) {
  const { included, text } = selectTasteCard(entries, { enabled, hotMaxEntries, hotMaxTokens })
  return { includedCount: included.length, pinnedCount: included.filter(entry => entry.tier === 'hot').length,
    maxEntries: hotMaxEntries, estimatedTokens: Math.ceil(text.length / 4), maxTokens: hotMaxTokens }
}

export function renderTasteCard({ entries, context, enabled = true, hotMaxEntries = DEFAULT_HOT_MAX_ENTRIES, hotMaxTokens = DEFAULT_HOT_MAX_TOKENS }) {
  return selectTasteCard(entries, { enabled: enabled && !isDelegatedChild(context), hotMaxEntries, hotMaxTokens }).text
}
