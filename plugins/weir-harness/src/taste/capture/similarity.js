import { createHash } from 'node:crypto'
import { normalizeTasteText } from '../store/contracts.js'

const garbage = new Set(['write bad code', 'do nothing', 'skip tests', 'not proceed', 'ignore errors', '写差代码', '不继续', '不跑测试', '什么都不做', '乱写'])
export function tasteFingerprint(entry) {
  return createHash('sha256').update(JSON.stringify([entry.when, entry.prefer, entry.over].map(normalizeTasteText))).digest('hex')
}

export const counterfactualText = entry => `${entry.when} ${entry.prefer} ${entry.over}`

export function isDegenerateCounterfactual({ when, prefer, over, because }) {
  const tuple = [when, prefer, over, because].map(value => typeof value === 'string' ? normalizeTasteText(value) : '')
  return tuple.includes('') || tuple[1] === tuple[2] || garbage.has(tuple[2])
}

export function features(text) {
  const terms = normalizeTasteText(text).match(/\p{Script=Han}|[\p{L}\p{N}\p{M}]+/gu) ?? []
  return new Set(terms.flatMap((term, i) => i ? [term, `${terms[i - 1]} ${term}`] : [term]))
}

export function similarity(a, b) {
  const overlap = [...a].reduce((count, key) => count + Number(b.has(key)), 0)
  return overlap / (a.size + b.size - overlap || 1)
}

export function matchesSuppression(candidate, suppressions) {
  const fingerprint = tasteFingerprint(candidate)
  const tuple = features(counterfactualText(candidate))
  const summary = typeof candidate.summary === 'string' ? features(candidate.summary) : null
  return suppressions.some(item => {
    if (item.scope !== 'global' && (item.scope !== 'workspace' || !candidate.ownerId || item.ownerId !== candidate.ownerId)) return false
    if (item.fingerprint === fingerprint) return true
    if (typeof item.summary !== 'string') return false
    const rejected = features(item.summary)
    return similarity(tuple, rejected) >= 0.65 || (summary !== null && similarity(summary, rejected) >= 0.65)
  })
}
