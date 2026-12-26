import { exact, validRoot } from './validation.js'

export const TAIL_BYTES = 256 * 1024
export function validAudit(message) {
  return validRoot(message?.root) && message.op === 'tail' && exact(message, ['op', 'root', 'maxBytes']) &&
    Number.isSafeInteger(message.maxBytes) && message.maxBytes > 0 && message.maxBytes <= TAIL_BYTES
}

export function auditResult(message, value) {
  return message.op === 'tail' && exact(value, ['records', 'partial', 'missing']) &&
    typeof value.partial === 'boolean' && typeof value.missing === 'boolean' && Array.isArray(value.records)
}
