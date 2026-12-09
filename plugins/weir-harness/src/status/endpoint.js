import { jsonResponse, readJsonBody } from '../shared/http-json.js'
import { snapshotSession, snapshotSidebarBatch } from './aggregator.js'

/** @param {any} ctx @param {import('./aggregator.js').SnapshotOptions} [options] */
export function wireStatusEndpoints(ctx, options = {}) {
  const invalid = message => jsonResponse({ ok: false, error: { code: 'weir-status/invalid', message } }, 400)
  let off = () => {}
  ctx.inject?.(['connection'], scope => {
    const fetch = scope.connection?.fetch
    if (!fetch?.register) return
    const disposers = [
      fetch.register({
        path: '/api/weir-status/view', methods: ['POST'], requestBody: 'buffered',
        async fetch(request) {
          const { sessionId } = await readJsonBody(request) ?? {}
          if (typeof sessionId !== 'string' || !sessionId.trim()) return invalid('body needs { sessionId }')
          return jsonResponse({ ok: true, value: await snapshotSession(ctx, sessionId, options) })
        },
      }),
      fetch.register({
        path: '/api/weir-status/sidebar', methods: ['POST'], requestBody: 'buffered',
        async fetch(request) {
          const { sessionIds } = await readJsonBody(request) ?? {}
          if (!Array.isArray(sessionIds) || !sessionIds.every(id => typeof id === 'string' && id.trim())) {
            return invalid('body needs { sessionIds } as an array of session ids')
          }
          const sessions = snapshotSidebarBatch(ctx, sessionIds.slice(0, 100), options)
          return jsonResponse({ ok: true, value: { sessions } })
        },
      }),
    ]
    off = () => { for (const dispose of disposers.splice(0)) dispose?.() }
    return off
  })
  return () => off()
}
