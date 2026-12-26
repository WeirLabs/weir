import { exact, validRoot } from './validation.js'

export function probeOperation(op, input) {
  if (['workspaceRealpath', 'workspaceGit'].includes(op) && exact(input, ['root']) && validRoot(input.root)) {
    return { lane: 'probe', target: input.root }
  }
}

export function probeResult(op, value) {
  if (op === 'workspaceGit') return (exact(value, ['status']) && ['none', 'unknown'].includes(value.status)) ||
    (exact(value, ['status', 'hint']) && value.status === 'match' && /^repo_[a-f0-9]{16}$/.test(value.hint))
  return op === 'workspaceRealpath' && validRoot(value)
}
