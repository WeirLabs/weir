import { join } from 'node:path'
import { validProfile } from './validation.js'

// Helper only. Readers receive a profile-derived root, never a caller path.
const readers = new Map()

export function board({ op, profile, input }) {
  const read = readers.get(op)
  if (!read || !validProfile(profile?.home, profile?.name)) throw new Error('UNAVAILABLE')
  return read(join(profile.home, 'sessions'), input.sessionId)
}
