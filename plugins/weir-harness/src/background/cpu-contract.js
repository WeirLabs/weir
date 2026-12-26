import { exact, ownData } from './validation.js'

function patterns(array) {
  if (!Array.isArray(array) || array.length > 32 || Object.keys(array).length !== array.length) return false
  for (let i = 0; i < array.length; i++) {
    if (!ownData(array, i) || typeof array[i] !== 'string' || !array[i].length || array[i].length > 1024) return false
  }
  return true
}

export function cpuOperation(op, input) {
  if (op === 'intentMatch' && exact(input, ['text', 'matchers', 'suppressedMatchers']) &&
    typeof input.text === 'string' && input.text.length <= 131072 && patterns(input.matchers) &&
    input.matchers.length && patterns(input.suppressedMatchers)) return { lane: 'cpu' }
}

export function cpuResult(op, value) {
  return op === 'intentMatch' && exact(value, ['matched', 'suppressed']) &&
    typeof value.matched === 'boolean' && typeof value.suppressed === 'boolean'
}
