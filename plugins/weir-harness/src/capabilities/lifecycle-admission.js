import { AsyncLocalStorage } from 'node:async_hooks'
import { lifecycleFeedRegistry } from './lifecycle-feed.js'

const activation = new AsyncLocalStorage()

function synchronous(result) {
  if (result instanceof Promise) void result.catch(() => {})
  return result === true
}

function retained(ctx, agent) {
  const presets = ctx.get('agentPresets')
  const manager = presets.serviceFor(agent, 'weirMcpManager')
  if (manager == null && (agent.session.header?.agentPreset || presets.presetForSession?.(agent.session) ||
      presets.composedPreset?.(agent.ctx))) throw new Error('Missing retained delegation manager')
  return manager
}

// After admission, current child ownership still matters, but the parent and
// the activation's cancellation/deadline no longer govern ordinary messages.
function childOwnership(ctx, manager, feed, childId) {
  return agent => ctx.get('agents').get(childId) === agent && retained(ctx, agent) === manager &&
    feed.sameProfile(ctx.get('profileContext')) &&
    (!feed.lifecycle.owns(agent) || lifecycleFeedRegistry.selectionFor(agent, manager) === feed)
}

/** Resolve a real parent, not an ID-only read key or a preset label. */
export function delegationSelectionFor(ctx, parent) {
  const manager = retained(ctx, parent)
  const feed = lifecycleFeedRegistry.selectionFor(parent, manager)
  const snapshot = feed?.lifecycle.snapshotFor(parent.id, parent)
  if (!feed?.provider || snapshot?.state !== 'ready' || parent.session.id !== parent.id ||
      !feed.sameProfile?.(ctx.get('profileContext')) ||
      (parent.session.header?.delegationDepth ?? 0) !== 0 || ctx.get('agents').get(parent.id) !== parent) {
    throw new Error('Delegation selection owner unavailable')
  }
  const { lifecycle, provider } = feed
  const session = parent.session
  const current = () => parent.session === session && parent.id === snapshot.sessionId &&
    feed.sameProfile(ctx.get('profileContext')) &&
    ctx.get('agents').get(parent.id) === parent && retained(ctx, parent) === manager &&
    lifecycleFeedRegistry.selectionFor(parent, manager) === feed && lifecycle.snapshotFor(parent.id, parent) === snapshot
  async function prepareInherited(childId, constraints, checkAttempt) {
    const live = ctx.get('agents').get(childId)
    if (live && (constraints?.previousChildId !== childId || !lifecycle.owns(live) || retained(ctx, live) !== manager)) {
      throw new Error('Unexpected live inheritance target')
    }
    const liveSession = live?.session
    const previous = constraints?.previousChildId
    const source = previous && ctx.get('agents').get(previous)
    const sourceSession = source?.session
    const sourceCurrent = () => !previous || (ctx.get('agents').get(previous) === source &&
      (source ? source.session === sourceSession && lifecycle.owns(source) && lifecycle.active(source) &&
        retained(ctx, source) === manager : !lifecycle.peek(previous)))
    const stillCurrent = () => {
      const result = checkAttempt()
      return (result === undefined || synchronous(result)) && current()
    }
    // A cold same-ID source becomes the new child at creation, not before.
    let creating = false
    const guard = () => stillCurrent() && (creating && previous === childId && !live || sourceCurrent())
    const candidate = await lifecycle.prepareInherited(childId, snapshot, constraints, guard)
    let used = false
    // The delegate owns physical receipt verification. Only call activate AFTER
    // verifying the previous launch (if any) and the new private receipt. The
    // synchronous predicate must still confirm this exact candidate and attempt.
    async function activate(proof, confirmed, start) {
      if (used || proof !== candidate) throw new Error('Invalid inheritance attempt')
      used = true
      if (!synchronous(confirmed(candidate))) throw new Error('Unverified launch receipt')
      lifecycle.checkInherited(candidate, guard)
      if (ctx.get('agents').get(childId) !== live || live?.session !== liveSession) throw new Error('Changed inheritance target')
      const childCurrent = childOwnership(ctx, manager, feed, childId)
      creating = true
      const window = { lifecycle, candidate, checkAttempt: guard, confirmed, childCurrent, refresh: feed.refresh, stillCurrent }
      try {
        const handoff = activation.run(window, () => {
          // A still-live explicit resume has no creation event. Consume before
          // delivery; a message to a running child never enters this path.
          if (live) lifecycle.admitInherited(live)
          return start()
        })
        const result = typeof handoff?.then === 'function' ? await handoff : handoff
        if (!window.admitted) throw new Error('Missing inheritance admission')
        return result
      } catch (error) {
        if (window.published && lifecycle.peek(childId) === window.published && lifecycle.forget(window.agent)) {
          try { feed.refresh(window.agent) } catch { /* already denied; preserve the launch error */ }
        }
        throw error
      } finally {
        // Descendant async resources may survive the launch for many turns.
        for (const key of Object.keys(window)) window[key] = null
      }
    }
    return Object.freeze({ candidate, activate, confirm: () => lifecycle.confirmInherited(candidate, guard) })
  }
  async function previousInheritance(id, options) {
    const live = ctx.get('agents').get(id), session = live?.session
    return lifecycle.previousInheritance(id, snapshot, options, () => current() &&
      ctx.get('agents').get(id) === live && (!live || live.session === session &&
        lifecycle.owns(live) && lifecycle.active(live) && retained(ctx, live) === manager))
  }
  return { lifecycle, provider, snapshot, previousInheritance, prepareInherited }
}

// Only the current activation can supply the original candidate. Clearing the
// slot before callbacks also fences synchronous reentry and inherited ALS tasks.
export function consumeInheritance(lifecycle) {
  const window = activation.getStore()
  if (!window?.candidate || window.lifecycle !== lifecycle) throw new Error('No current inheritance')
  const { candidate, checkAttempt, confirmed } = window
  window.candidate = null
  if (!synchronous(confirmed(candidate))) throw new Error('Unverified launch receipt')
  return { candidate, checkAttempt, childCurrent: window.childCurrent, admitted(agent) {
    window.agent = agent
    window.published = lifecycle.peek(candidate.sessionId)
    window.refresh(agent)
    if (!synchronous(confirmed(candidate)) || !window.stillCurrent() ||
        lifecycle.snapshotFor(candidate.sessionId, agent) !== window.published) {
      throw new Error('Changed inheritance authority during refresh')
    }
    window.admitted = true
  } }
}
