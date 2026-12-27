import { join } from 'node:path'
import { io } from './io.js'

/** Local-only rules in the COMMON exclude file, shared across worktrees. */
export async function ensureExclude(commonDir, root) {
  const written = await io('exclude', commonDir, { root, write: true })
  return { file: join(commonDir, 'info', 'exclude'), written }
}
export function hasExclude(commonDir, root) {
  return io('exclude', commonDir, { root, write: false })
}
