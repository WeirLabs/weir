import { probeGit } from '../taste/store/git-probe.js'
import { realpathSync, statSync } from 'node:fs'

export function probe(op, input) {
  if (op === 'workspaceGit') return realpathSync.native(input.root) === input.root ? probeGit(input.root) : { status: 'unknown' }
  if (op === 'workspaceRealpath') {
    const path = realpathSync.native(input.root)
    if (statSync(path).isDirectory()) return path
  }
  throw new Error('UNAVAILABLE')
}
