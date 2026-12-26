// One demand-driven read, never a profile-wide preload. Only two proven
// absences allow root initialization. No I/O result publishes by itself.
export async function readEffective(store, sessionId, check) {
  for (const kind of ['selection', 'inherited']) {
    check()
    const record = await store.read({ kind, sessionId })
    check()
    if (record.kind === 'absent') continue
    if (record.kind !== 'ok') return { reason: record.kind, inherited: kind === 'inherited' }
    const { payload, revision } = record
    const parent = kind === 'inherited' && payload?.parent
    return {
      revision, skills: payload?.skills, mcpServers: payload?.mcpServers,
      mcpIncarnations: payload?.mcpIncarnations,
      captured: parent?.sessionId ? {
        parentSessionId: parent.sessionId,
        parentRevision: Number.isSafeInteger(parent.revision) ? parent.revision : null,
        capturedAt: Number.isFinite(payload.capturedAt) ? payload.capturedAt : 0,
      } : null,
    }
  }
  return null
}
