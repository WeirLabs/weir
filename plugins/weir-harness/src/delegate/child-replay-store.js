// Host-owned, profile-local authority. The workspace audit is a diagnostic
// mirror; it cannot authorize a child or substitute for a missing receipt.
import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'

const safeSegment = (value) => typeof value === 'string' && /^[\w-][\w.-]{0,199}$/.test(value)

export function createChildReplayStore(profile) {
  function pathFor(childId, cwd, create) {
    if (!safeSegment(childId) || !safeSegment(profile?.name) || typeof profile?.home !== 'string' || !isAbsolute(profile.home)) {
      throw new Error('no trusted profile location for child permissions')
    }
    const home = realpathSync(profile.home)
    const dir = join(home, 'weir', 'profiles', profile.name, 'delegate-children')
    if (typeof cwd === 'string' && isAbsolute(cwd)) {
      // Resolve aliases where possible; a cold session's cwd can be gone.
      let workspace = cwd
      try { workspace = realpathSync(cwd) } catch { /* Use the persisted absolute path. */ }
      const rel = relative(workspace, dir)
      if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)) {
        throw new Error('child permissions must be stored outside the workspace')
      }
    }
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (relative(dir, realpathSync(dir)) !== '') throw new Error('child permissions directory is not canonical')
    return join(dir, `${childId}.json`)
  }
  return {
    save(childId, cwd, receipt) {
      // An exclusive write precedes the first activation; a partial record on
      // crash is rejected at read time and never repaired from the audit.
      const fd = openSync(pathFor(childId, cwd, true), 'wx', 0o600)
      try {
        writeFileSync(fd, JSON.stringify(receipt))
        fsyncSync(fd)
      } finally { closeSync(fd) }
    },
    read(childId, cwd) {
      let fd
      try {
        fd = openSync(pathFor(childId, cwd, false), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK)
      } catch (error) {
        if (error?.code === 'ENOENT') return undefined
        throw error
      }
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.nlink !== 1) throw new Error('invalid child permissions file')
        return JSON.parse(readFileSync(fd, 'utf8'))
      } finally { closeSync(fd) }
    },
  }
}
