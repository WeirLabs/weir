// Predicates only: each tool decides which empty values carry meaning.
export const nonBlank = value => typeof value === 'string' && value.trim().length > 0
export const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const isBoolean = value => typeof value === 'boolean'
export const positiveNumber = value => Number.isFinite(value) && value > 0

/** Supply only fixed tool vocabulary and paths built from known fields and indices. */
export function argumentError(code, issues, effect) {
  const body = `${code}: ${issues.slice(0, 4).join('\n')}`
  const omitted = issues.length > 4 || body.length + 1 + effect.length > 1024
  const suffix = `${omitted ? '\nAdditional details omitted.' : ''}\n${effect}`
  const message = body.slice(0, Math.max(0, 1024 - suffix.length)) + suffix
  return Object.assign(new Error(message.slice(0, 1024)), { code })
}
