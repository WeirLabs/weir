import { adminRoutes, jsonResponse } from '../shared/http-json.js'
import { snapshotSession, snapshotSidebarBatch } from './aggregator.js'

/** @param {any} ctx @param {import('./aggregator.js').SnapshotOptions} [options] */
export function wireStatusEndpoints(ctx, options = {}) {
  const invalid = message => jsonResponse({ ok: false, error: { code: 'weir-status/invalid', message } }, 400)
  let off = () => {}
  ctx.inject?.(['connection'], scope => {
    const fetch = scope.connection?.fetch
    if (!fetch?.register) return
    const routes = adminRoutes(scope.connection, 'weir-status')
    routes.post('/api/weir-status/view', async body => {
      const sessionId = body?.sessionId
      if (typeof sessionId !== 'string' || !sessionId.trim()) return invalid('body needs { sessionId }')
      return jsonResponse({ ok: true, value: await snapshotSession(ctx, sessionId, options) })
    })
    routes.post('/api/weir-status/sidebar', async body => {
      const sessionIds = body?.sessionIds
      if (!Array.isArray(sessionIds) || !sessionIds.every(id => typeof id === 'string' && id.trim())) {
        return invalid('body needs { sessionIds } as an array of session ids')
      }
      const sessions = snapshotSidebarBatch(ctx, sessionIds.slice(0, 100), options)
      return jsonResponse({ ok: true, value: { sessions } })
    })
    off = routes.close
    return off
  })
  return () => off()
}
