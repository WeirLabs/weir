import { exact } from './validation.js'

// Fixed operation -> result validator. No Session reader is enabled yet.
const results = new Map()

export function boardOperation(op, input) {
  if (!results.has(op) || !exact(input, ['sessionId'])) return
  const { sessionId } = input
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(sessionId)) return
  return { lane: 'probe', board: true, target: sessionId }
}

export function boardResult(op, value, input) {
  return results.get(op)?.(value, input) === true
}
