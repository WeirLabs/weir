import { overlayConfig } from '../shared/runtime-messages.js'
import { TasteBroker } from './broker.js'
import { createTasteAudit } from './audit.js'

export function tasteBrokerConfig(ctx) {
  const section = overlayConfig(ctx, 'taste', {}, {})
  return Object.fromEntries(Object.entries(section).map(([key, value]) => [`taste${key[0].toUpperCase()}${key.slice(1)}`, value]))
}

export function apply(ctx) {
  const broker = new TasteBroker({
    profileContext: ctx.get('profileContext'), config: () => tasteBrokerConfig(ctx),
    workspaceRegistry: () => ctx.get('workspaceRegistry'),
    agents: ctx.get('agents'), sessionQuery: ctx.get('sessionQuery'), llm: ctx.get('llm'), audit: createTasteAudit(ctx),
    onNotify: notification => ctx.emit('weir/taste/notify', notification),
  })
  ctx.reflect.provide('weirTasteBroker', broker)
  const reconcile = ({ session } = {}) => Promise.resolve().then(() => broker.reconcileWorkspaces({ session, existingOnly: true })).catch(() => {
    ctx.logger?.warn?.('weir taste: workspace association reconciliation failed.')
  })
  // Registry can appear after this Host row; the optional dependency must
  // never hold a headless composition waiting for a GUI-only service.
  ctx.inject?.(['workspaceRegistry'], () => { void reconcile() })
  let workspaceChange
  ctx.on?.('domain/changed', change => {
    if (change.domain !== 'workspace' || !['', 'environments'].includes(change.table) || change.value?.pendingMutation) return
    // The domain emits after its own commit, just before the registry adopts
    // the new order. Only use the registry's final published snapshot.
    workspaceChange ??= setImmediate(() => { workspaceChange = undefined; void reconcile() })
  })
  ctx.on?.('agent/created', ({ agent }) => {
    if ((agent.session?.header?.delegationDepth ?? 0) < 1 && agent.session?.header?.origin !== 'subagent') void reconcile({ session: agent.session })
  })
  ctx.effect(() => () => { clearImmediate(workspaceChange); return broker.close() })
  return broker
}

export const name = 'weir-taste-broker'
export const inject = ['agents', 'llm', 'sessionQuery', 'fs']
