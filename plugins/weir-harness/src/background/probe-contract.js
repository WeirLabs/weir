import { exact, validRoot } from './validation.js'

export function probeOperation(op, input) {
  if (op === 'workspaceRealpath' && exact(input, ['root']) && validRoot(input.root)) {
    return { lane: 'probe', target: input.root }
  }
}

export function probeResult(op, value) {
  return op === 'workspaceRealpath' && validRoot(value)
}
