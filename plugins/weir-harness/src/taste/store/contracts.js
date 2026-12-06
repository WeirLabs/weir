export const TASTE_SCOPES = Object.freeze(['global', 'workspace'])
export const TASTE_CATEGORIES = Object.freeze(['architecture', 'ui', 'coding', 'writing', 'workflow', 'communication', 'general'])
export const TASTE_TIERS = Object.freeze(['hot', 'auto', 'warm'])
export const TASTE_STATUSES = Object.freeze(['candidate', 'trial', 'active', 'disabled', 'rejected'])
export const TASTE_ACTORS = Object.freeze(['user', 'auto_extract', 'auto_refine', 'migration', 'sync'])
export const LIVE_STATUSES = Object.freeze(['active', 'trial'])
export const TUPLE_LIMITS = Object.freeze({ when: 400, prefer: 400, over: 400, because: 600 })
export const TASTE_TARGET_DOCS = Object.freeze(['AGENTS.md', 'docs/spikes.md', 'docs/design.md'])

export class TasteContractError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'TasteContractError'
    this.code = code
  }
}

export function canonicalText(value, field, max) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text || text.length > max || text.includes('\0')) {
    throw new TasteContractError('INVALID_INPUT', `${field} must contain 1 to ${max} characters without NULs.`)
  }
  return text
}

export function canonicalEnum(value, values, field) {
  if (!values.includes(value)) throw new TasteContractError('INVALID_INPUT', `${field} must be one of: ${values.join(', ')}.`)
  return value
}

export function normalizeTasteText(text) {
  return text.normalize('NFKC').toLowerCase().trim().replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim()
}

// Deliberately ignore URL paths and option-like slashes inside a word.
const LOCAL_PATH = /\bfile:\/\/[^\s"'`<>]+|(?<![\p{L}\p{N}_:/])(?:[A-Za-z]:[\\/][^\s"'`<>]+|\\\\[^\s"'`<>]+|\/(?:[^\s"'`<>/]+\/)+[^\s"'`<>]*)/gu

export function redactLocalPaths(text) {
  return text.replace(LOCAL_PATH, '[local path]')
}

export function portableText(value, field, max) {
  const text = canonicalText(value, field, max)
  if (redactLocalPaths(text) !== text) {
    throw new TasteContractError('INVALID_INPUT', `${field} must use relative paths rather than local absolute paths.`)
  }
  return text
}

export function validateTasteTuple(input) {
  return Object.fromEntries(Object.entries(TUPLE_LIMITS).map(([field, max]) => [field, portableText(input[field], field, max)]))
}

export function validateExceptions(value) {
  if (!Array.isArray(value) || value.length > 32) throw new TasteContractError('INVALID_INPUT', 'exceptions must be an array of at most 32 strings.')
  return [...new Set(Array.from(value, text => portableText(text, 'exception', 400)))]
}

export function validateCategories(value) {
  if (!Array.isArray(value)) throw new TasteContractError('INVALID_INPUT', 'categories must be an array.')
  return [...new Set(Array.from(value, category => canonicalEnum(category, TASTE_CATEGORIES, 'category')))].sort()
}

export const UUID_PATTERN = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i
const LEGACY_OWNER_PATTERN = /^repo_[a-f0-9]{16}$/

export function validateOwnerId(value) {
  if (typeof value !== 'string' || !(UUID_PATTERN.test(value) || LEGACY_OWNER_PATTERN.test(value))) {
    throw new TasteContractError('INVALID_INPUT', 'A portable preference owner ID is required.')
  }
  return value
}

export function validateOwnerName(value) {
  const name = portableText(value, 'owner name', 256)
  // Relative display components only. Also reject embedded rooted components
  // (e.g. a DSH title like "Writing (/Drafts)"), without changing prose rules.
  if (/(?<![\p{L}\p{N}_:/])\/[\p{L}\p{N}._~%-]+/u.test(name) ||
      !name.split('/').every(part => part && part === part.trim() && part !== '.' && part !== '..' && !/[:@\\\u0000-\u001f]/.test(part))) {
    throw new TasteContractError('INVALID_INPUT', 'The owner name must be a relative display name.')
  }
  return name
}

export function validateGitHint(value) {
  if (typeof value !== 'string' || !LEGACY_OWNER_PATTERN.test(value)) {
    throw new TasteContractError('INVALID_INPUT', 'Invalid Git match hint.')
  }
  return value
}
