import { exact, validRoot } from './validation.js'

export const TAIL_BYTES = 256 * 1024
export function validAudit(message) {
  if (!validRoot(message?.root)) return false
  if (message.op === 'append') return exact(message, ['op', 'root', 'line']) &&
    typeof message.line === 'string' && Buffer.byteLength(message.line) + 2 <= TAIL_BYTES &&
    !message.line.includes('\n') && message.line.startsWith('{') && message.line.endsWith('}')
  return message.op === 'tail' && exact(message, ['op', 'root', 'maxBytes']) &&
    Number.isSafeInteger(message.maxBytes) && message.maxBytes > 0 && message.maxBytes <= TAIL_BYTES
}

export function auditResult(message, value) {
  if (message.op === 'append') return value === true
  return message.op === 'tail' && exact(value, ['records', 'partial', 'missing']) &&
    typeof value.partial === 'boolean' && typeof value.missing === 'boolean' && Array.isArray(value.records)
}
