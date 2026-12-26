import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, parse } from 'node:path'
import { probeGit } from './git-probe.js'

export function canonicalWorkspace(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') ||
      (process.platform === 'win32' && ['/', '\\'].includes(parse(path).root))) return undefined
  try { return statSync(path).isDirectory() ? realpathSync(path) : undefined } catch { return undefined }
}

// Optional decoration for a known owner only. Never use for ownership decisions.
export function gitMatchHint(path) {
  return probeGit(path).hint ?? null
}
