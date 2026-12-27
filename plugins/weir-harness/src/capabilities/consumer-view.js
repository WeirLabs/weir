// Task 7.1 of the session-capability-manager change: the unified skill
// consumer view. Every Weir consumer of skill availability — the model
// catalog, the stock `skill` tool, slash candidates and submission, the
// delegate tool's load_skills and the intent-gate's skill pointers — consults
// the SAME preset-layer selection view. No consumer keeps its own
// authorization copy or stacks an extra filter: the selection provider's
// per-session candidates (selected + available + invocation flags) ARE the
// view; this module only intersects the flags with the caller's purpose
// ('model' vs 'user') and stamps stable reasons for denials.

import { skillIdentityKey } from './skill-identity.js'
/** The provider tag the selection provider stamps on its own candidates. */
export const SKILL_VIEW_PROVIDER = 'weir-selected'

/** Denial reasons (stable, for audit and error text). */
export const SKILL_VIEW_REASONS = Object.freeze({
  notSelected: 'not-selected',
  notModelInvocable: 'not-model-invocable',
  notUserInvocable: 'not-user-invocable',
})

/**
 * @param {{ provider: { acceptedSelection?(options: unknown): unknown, get?(candidate: unknown, options: unknown): Promise<any>, list(options: unknown): Promise<{ candidates?: unknown[], complete?: boolean }> } }} input
 */
export function createSkillConsumerView({ provider }) {
  /**
   * Conclude on several skill names with ONE provider list (one snapshot —
   * batch callers like the delegate preflight never observe mixed revisions).
   * @param {unknown} options - provider list options ({ cwd, scope })
   * @param {string[]} names
   * @param {'model'|'user'} [purpose]
   * @returns {Promise<Map<string, { name: string, selected: boolean, available: boolean, invocable: boolean, reason: string|null }>>}
   */
  async function conclusions(options, names, purpose = 'model') {
    return evaluate(await provider.list(options), names, purpose).out
  }

  function evaluate(result, names, purpose) {
    const byName = new Map()
    for (const candidate of result?.candidates ?? []) {
      const name = /** @type {{ name?: unknown }} */ (candidate)?.name
      if (typeof name === 'string' && !byName.has(name)) byName.set(name, candidate)
    }
    const out = new Map()
    for (const name of names) {
      const candidate = byName.get(name)
      const invocation = /** @type {{ modelInvocable?: unknown, userInvocable?: unknown }|undefined} */ (
        /** @type {{ invocation?: unknown }} */ (candidate)?.invocation
      )
      const selected = Boolean(
        candidate
        && /** @type {{ provider?: unknown }} */ (candidate).provider === SKILL_VIEW_PROVIDER
        && invocation,
      )
      const permitted = purpose === 'model' ? invocation?.modelInvocable === true : invocation?.userInvocable === true
      out.set(name, {
        name,
        selected,
        available: selected,
        invocable: selected && permitted,
        reason: !selected
          ? SKILL_VIEW_REASONS.notSelected
          : permitted
            ? null
            : purpose === 'model' ? SKILL_VIEW_REASONS.notModelInvocable : SKILL_VIEW_REASONS.notUserInvocable,
      })
    }
    return { out, byName }
  }

  /**
   * One-name convenience for the pointer/delegate gates.
   * @param {unknown} options @param {string} name @param {'model'|'user'} [purpose]
   */
  async function conclusion(options, name, purpose = 'model') {
    return (await conclusions(options, [name], purpose)).get(name)
  }

  async function preflightLoadSkills(items, exec, original = null) {
    const names = [...new Set(items.flatMap(item => item.load_skills ?? []))]
    if (!names.length) return
    const { agent, signal } = exec
    const options = { cwd: agent?.session?.header?.cwd, scope: agent }
    const reject = reason => {
      throw new Error(`delegate: load_skills preflight rejected the whole batch (zero spawned): ${reason}`)
    }
    if (!agent?.session?.id || agent.session.id !== agent.id) reject('missing session authority')
    // Apply publishes a fresh frozen array even when the names did not change.
    const selection = provider.acceptedSelection(options)
    function check() {
      signal?.throwIfAborted()
      if (provider.acceptedSelection(options) !== selection) throw new Error('delegate: load_skills selection changed')
    }
    check()
    const timeout = AbortSignal.timeout(15_000)
    const readSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    async function bounded(operation) {
      readSignal.throwIfAborted()
      let abort
      const cancelled = new Promise((_, reject) => {
        abort = () => reject(readSignal.reason)
        readSignal.addEventListener('abort', abort, { once: true })
      })
      try { return await Promise.race([operation(), cancelled]) }
      finally { readSignal.removeEventListener('abort', abort) }
    }
    const snapshot = await bounded(() => provider.list(options))
    check()
    const { out, byName } = evaluate(snapshot, names, 'model')
    if (!snapshot.complete) reject('incomplete selection')
    const identities = new Map()
    for (const [name, verdict] of out) {
      const candidate = byName.get(name)
      if (verdict.invocable && candidate?.identity) identities.set(name, skillIdentityKey(candidate.identity))
    }
    if (original) {
      for (const [name, key] of identities) if (original.get(name) !== key) identities.delete(name)
    } else {
      const failures = [...out.values()].filter(v => !v.invocable)
      if (failures.length) reject(failures.map(v => `"${v.name}" ${v.reason}`).join(', '))
    }
    return {
      check,
      identities,
      async verify() {
        // The selection provider drops its cached result on source change,
        // even when accepted identities remain the same.
        if (await bounded(() => provider.list(options)) !== snapshot) reject('skill inventory changed')
        check()
      },
      async read(name) {
        check()
        const candidate = byName.get(name)
        if (!identities.has(name) || identities.get(name) !== skillIdentityKey(candidate.identity)) reject('skill identity changed')
        const loaded = candidate?.identity && await bounded(() => provider.get(candidate, { ...options, signal: readSignal }))
        check()
        if (loaded?.provider !== SKILL_VIEW_PROVIDER || loaded.name !== name || typeof loaded.content !== 'string') {
          reject(`"${name}" body unavailable`)
        }
        return loaded.content
      },
    }
  }

  return { conclusions, conclusion, preflightLoadSkills }
}
