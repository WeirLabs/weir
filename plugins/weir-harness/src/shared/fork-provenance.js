// RC1 ordinary fork provenance: DSH 0.3 forks via `source.data.fork(childId)`
// followed by `agents.createFromData(childData, { mode: 'create' })`.
// Neither step writes `parentSession` onto an ordinary fork's header, so we
// wrap `sessionController.fork` + `agents.createFromData` (and `agents.create`
// for legacy/stub callers) inside an AsyncLocalStorage window and expose the
// observed source id to both blackboard seeding and capability inheritance.
import { AsyncLocalStorage } from 'node:async_hooks'

const forkScope = globalThis[Symbol.for('weir.fork-provenance.v3')] ??= new AsyncLocalStorage()
const forkSources = globalThis[Symbol.for('weir.fork-sources.v3')] ??= new Map()

/** Read the captured fork source id for `childId` (non-destructive while in creation window). */
export function peekForkSource(childId) {
  if (typeof childId !== 'string' || !childId) return undefined
  const active = forkScope.getStore()
  if (active?.childId === childId && active.sourceId) return active.sourceId
  return forkSources.get(childId)
}

/** Consume and delete the captured fork source id once used. */
export function takeForkSource(childId) {
  if (typeof childId !== 'string' || !childId) return undefined
  const source = forkSources.get(childId)
  if (source !== undefined) forkSources.delete(childId)
  return source ?? peekForkSource(childId)
}

function wrapMethod(target, key, wrapper) {
  const original = Object.getOwnPropertyDescriptor(target, key)
  target[key] = wrapper
  return () => {
    if (original) Object.defineProperty(target, key, original)
    else delete target[key]
  }
}

/**
 * Install the shared fork provenance hook on `sessionController.fork` +
 * `agents.createFromData` (with `agents.create` fallback). Reference-counted
 * per `runtime` so dual mounts (`weir` + `weir-creative`) share one hook.
 * @param {any} ctx @param {any} runtime
 * @returns {() => void}
 */
export function installForkProvenance(ctx, runtime) {
  const state = runtime.forkProvenance ??= { holders: 0, release: undefined, warned: false }
  runtime.forkSources ??= forkSources
  state.holders += 1
  const warnOnce = (message) => {
    if (state.warned) return
    state.warned = true
    ctx.logger?.warn?.(message)
  }
  let disposed = false
  let offScope = () => {}
  try {
    const off = ctx.inject?.(['sessionController', 'agents'], scope => {
      if (disposed || state.release !== undefined) return undefined
      const controller = scope.sessionController
      const agents = scope.agents
      const origFork = controller?.fork
      const hasCreateFromData = typeof agents?.createFromData === 'function'
      const hasCreate = typeof agents?.create === 'function'
      if (typeof origFork !== 'function' || (!hasCreateFromData && !hasCreate)) {
        warnOnce('fork provenance unavailable: host Session Controller or Agents service lacks fork/create')
        return undefined
      }

      let inFlight = 0
      /** @type {(() => void) | null} */
      let restoreAgents = null

      const patchAgents = () => {
        const restorers = []
        if (typeof agents.createFromData === 'function') {
          const orig = agents.createFromData
          restorers.push(wrapMethod(agents, 'createFromData', /** @this {any} */ async function (data, options, ...rest) {
            const store = forkScope.getStore()
            const childId = data?.header?.id
            if (store?.sourceId && typeof childId === 'string' && childId.length > 0 && childId !== store.sourceId) {
              forkSources.set(childId, store.sourceId)
              return forkScope.run({ sourceId: store.sourceId, childId }, () => orig.call(this, data, options, ...rest))
            }
            return orig.call(this, data, options, ...rest)
          }))
        }
        if (typeof agents.create === 'function') {
          const orig = agents.create
          restorers.push(wrapMethod(agents, 'create', /** @this {any} */ async function (options, ...rest) {
            const store = forkScope.getStore()
            const childId = options?.sessionId
            if (store?.sourceId && typeof childId === 'string' && childId.length > 0 && childId !== store.sourceId) {
              forkSources.set(childId, store.sourceId)
              return forkScope.run({ sourceId: store.sourceId, childId }, () => orig.call(this, options, ...rest))
            }
            return orig.call(this, options, ...rest)
          }))
        }
        return () => {
          for (const restore of restorers.reverse()) restore()
        }
      }

      const restoreFork = wrapMethod(controller, 'fork', /** @this {any} */ async function (request, ...rest) {
        const sourceId = typeof request?.sessionId === 'string' && request.sessionId.length > 0 ? request.sessionId : undefined
        if (!sourceId) return origFork.call(this, request, ...rest)
        if (inFlight === 0) restoreAgents = patchAgents()
        inFlight += 1
        try {
          return await forkScope.run({ sourceId, childId: undefined }, () => origFork.call(this, request, ...rest))
        } catch (error) {
          warnOnce(`fork provenance failed: ${String(error)}`)
          throw error
        } finally {
          inFlight -= 1
          if (inFlight === 0 && restoreAgents) {
            const r = restoreAgents
            restoreAgents = null
            r()
          }
        }
      })

      state.release = () => {
        restoreFork()
        if (restoreAgents) {
          const r = restoreAgents
          restoreAgents = null
          r()
        }
        state.release = undefined
      }
      return undefined
    })
    offScope = typeof off === 'function' ? off : () => {}
  } catch (error) {
    warnOnce(`fork provenance unavailable: ${String(error)}`)
  }
  return () => {
    if (disposed) return
    disposed = true
    state.holders = Math.max(0, state.holders - 1)
    if (state.holders === 0) state.release?.()
    try { offScope() } catch { /* disposal is best-effort */ }
  }
}
