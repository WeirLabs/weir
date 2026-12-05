import { createTasteRemoteService, tasteRemoteContribution, TASTE_REMOTE_METHODS, TASTE_REMOTE_NAMESPACE, TASTE_REMOTE_SERVICE_KEY } from './remote.js'

export function apply(ctx) {
  const typert = ctx.get?.('typert')
  if (!typert?.register) {
    ctx.logger?.warn?.('weir taste remote: typert is unavailable.')
    return
  }
  const endpointsLive = () => TASTE_REMOTE_METHODS.every(method => Boolean(typert.local?.get?.(`${TASTE_REMOTE_NAMESPACE}/${method}`)))
  const ensureRegistered = () => {
    if (endpointsLive()) return true
    try { typert.register(tasteRemoteContribution()) } catch {
      if (!endpointsLive()) ctx.logger?.warn?.('weir taste remote: registration failed.')
    }
    return endpointsLive()
  }
  let service = ctx.get?.(TASTE_REMOTE_SERVICE_KEY)
  if (!service) {
    service = createTasteRemoteService({ broker: () => ctx.get('weirTasteBroker'), ensureRegistered })
    service.typertRemote = Object.freeze({ service, serviceKey: TASTE_REMOTE_SERVICE_KEY, namespace: TASTE_REMOTE_NAMESPACE })
    ctx.root.reflect.provide(TASTE_REMOTE_SERVICE_KEY, Object.freeze(service))
  }
  ensureRegistered()
  return service
}

export const name = 'weir-taste-remote'
export const inject = ['typert']
