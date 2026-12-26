import { auditSnapshot } from '../shared/audit-snapshot.js'
import { AUDIT_TYPES } from '../shared/audit.js'

const COMMITTED_SESSION_EVENT = ['session', 'event'].join('/')
const observers = new WeakMap()

export function mountToolUsageObservability({ ctx, audit }) {
  const root = ctx[Symbol.for('cordis.root')] ?? ctx.root ?? ctx
  let observer = observers.get(root)
  if (!observer) {
    const audits = new Map()
    const emit = (session, kind, data) => {
      const currentAudit = audits.values().next().value
      if (!currentAudit) return
      try {
        const receipt = currentAudit(session, `${AUDIT_TYPES.toolUsage}/${kind}`, data)
        if (receipt instanceof Promise) receipt.catch(() => {})
      } catch { /* audit never affects runtime behavior */ }
    }
    const offRequest = root.on(COMMITTED_SESSION_EVENT, (session, event) => {
      if (event?.type !== 'request/header') return
      try {
        const header = event.data?.header
        if (!Array.isArray(header?.tools)) return
        if (header.tools.length > 1024) throw new Error()
        const budget = { units: 256 * 1024, nodes: 16384 }
        let schemaBytes = 0
        let deferredCount = 0
        let deferredSchemaBytes = 0
        for (const schema of header.tools) {
          const serialized = JSON.stringify(auditSnapshot(schema, budget))
          if (typeof serialized !== 'string') return
          const bytes = Buffer.byteLength(serialized)
          schemaBytes += bytes
          if (schema?.deferLoading === true) {
            deferredCount += 1
            deferredSchemaBytes += bytes
          }
        }
        const config = header.config
        emit(session, 'request', {
          ...(Number.isSafeInteger(event.seq) ? { seq: event.seq } : {}),
          ...(typeof config?.provider === 'string' && config.provider.length <= 512 ? { provider: config.provider } : {}),
          ...(typeof config?.model === 'string' && config.model.length <= 512 ? { model: config.model } : {}),
          schemaCount: header.tools.length,
          deferredCount,
          schemaBytes,
          deferredSchemaBytes,
        })
      } catch { /* malformed observations never affect the committed request */ }
    })
    const offResult = root.on('tools/result', (exec, result) => {
      try {
        if (typeof exec?.name !== 'string' || exec.name.length > 512) return
        const agent = exec.agent
        const session = agent?.session ?? (typeof agent?.id === 'string' ? { id: agent.id } : null)
        const code = result?.error?.info?.code
        emit(session, 'result', {
          name: exec.name,
          isError: result?.isError === true,
          ...(typeof code === 'string' && code.length <= 128 ? { code } : {}),
          ...(typeof exec.callId === 'string' && exec.callId.length <= 512 ? { callId: exec.callId } : {}),
        })
      } catch { /* observation never changes the frozen tool outcome */ }
    })
    observer = {
      audits,
      dispose() {
        try { offRequest?.() } catch { /* observation teardown is best-effort */ }
        try { offResult?.() } catch { /* observation teardown is best-effort */ }
      },
    }
    observers.set(root, observer)
  }
  const lease = {}
  observer.audits.set(lease, audit)
  let active = true
  return () => {
    if (!active) return
    active = false
    observer.audits.delete(lease)
    if (observer.audits.size > 0) return
    if (observers.get(root) === observer) observers.delete(root)
    observer.dispose()
  }
}
