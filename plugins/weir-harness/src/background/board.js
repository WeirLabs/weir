import { join } from 'node:path'
import { validProfile } from './validation.js'

// Do not introduce a blackboard dependency at startup of other lanes.
async function inspectHeader(root, sessionId) {
  const reader = await import('../blackboard/header-reader.js')
  return reader.inspectHeader(root, sessionId)
}

async function count(root, sessionId) {
  const location = await inspectHeader(root, sessionId)
  if (location.issue || location.header.delegationDepth !== 0) throw new Error('UNAVAILABLE')
  const dir = join(root, location.workspace, sessionId)
  const { sidecars } = await import('../blackboard/sidecar-record.js')
  const records = await sidecars({ dir, id: sessionId })
  return { location, entryCount: records[0]?.record.entries.length ?? 0 }
}

// Helper only. Readers receive a profile-derived root, never a caller path.
const readers = new Map([['boardInspect', inspectHeader], ['boardCount', count]])

export function board({ op, profile, input }) {
  const read = readers.get(op)
  if (!read || !validProfile(profile?.home, profile?.name)) throw new Error('UNAVAILABLE')
  return read(join(profile.home, 'sessions'), input.sessionId)
}
