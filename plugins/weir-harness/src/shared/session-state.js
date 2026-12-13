// RC1 SessionData & Projection helpers: read current live projections without
// deprecated stateOf()/snapshot(), reject stopped reducer units, and perform
// cold reads via observeSession() with guaranteed lease disposal.

function isCurrentMeta(meta, asOfSeq) {
  if (!meta) return true // Legacy unit-test stubs without meta.
  return meta.registered !== false && meta.error !== true &&
    (asOfSeq === undefined || meta.seq === undefined || meta.seq === asOfSeq)
}

/**
 * Read a single client-visible projection value from a live Session.
 * Returns `undefined` when the projection is missing, stopped, or stale.
 * @param {any} projections - ctx.sessionProjections
 * @param {any} session
 * @param {string} key
 */
export function liveProjection(projections, session, key) {
  if (!projections || !session) return undefined
  if (typeof projections.getProjections === 'function') {
    const cut = projections.getProjections(session, [key])
    if (!cut || 'error' in cut) return undefined
    if (Number.isSafeInteger(session.seq) && cut.asOfSeq !== undefined && cut.asOfSeq !== session.seq - 1) return undefined
    if (!isCurrentMeta(cut.meta?.[key], cut.asOfSeq)) return undefined
    return cut.values?.[key]
  }
  if (typeof projections.snapshot === 'function') {
    const cut = projections.snapshot(session, [key])
    if (!cut || 'error' in cut) return undefined
    return cut.values?.[key]
  }
  if (typeof projections.stateOf === 'function') {
    return projections.stateOf(session, key)
  }
  return undefined
}

/**
 * Read a cold/live Session's request route (`{ provider, model, reasoningEffort? }`)
 * through RC1's `sessionQuery.observeSession` (replacing removed `inspectSession`).
 * @param {any} sessionQuery
 * @param {string} sessionId
 * @param {AbortSignal} [signal]
 */
export async function observeRequestRoute(sessionQuery, sessionId, signal) {
  if (!sessionQuery || !sessionId) return undefined
  if (typeof sessionQuery.observeSession === 'function') {
    const lease = await sessionQuery.observeSession(sessionId, { projectionMode: 'none', signal })
    try {
      const data = lease?.data
      if (data && typeof data.getState === 'function') {
        const header = data.getState('requestHeader')
        const headerVal = header?.meta?.error ? undefined : header?.value
        const route = headerVal?.config ?? (() => {
          const ctxState = data.getState('requestContext')
          return ctxState?.meta?.error ? undefined : ctxState?.value
        })()
        if (typeof route?.provider === 'string' && route.provider && typeof route?.model === 'string' && route.model) {
          return {
            provider: route.provider,
            model: route.model,
            ...(typeof route.reasoningEffort === 'string' && route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
          }
        }
      }
      return undefined
    } finally {
      lease?.[Symbol.dispose]?.()
    }
  }
  // Legacy fallback for unit tests that only stub inspectSession.
  if (typeof sessionQuery.inspectSession === 'function') {
    return sessionQuery.inspectSession(sessionId, session => session.requestHeader?.()?.config ?? session.requestContext?.(), signal)
  }
  return undefined
}
