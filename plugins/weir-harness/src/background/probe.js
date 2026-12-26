import { realpathSync, statSync } from 'node:fs'

export function probe(op, input) {
  if (op === 'workspaceRealpath') {
    const path = realpathSync.native(input.root)
    if (statSync(path).isDirectory()) return path
  }
  throw new Error('UNAVAILABLE')
}
