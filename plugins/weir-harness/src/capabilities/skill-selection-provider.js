import { createSkillIdentity, skillIdentityKey } from './skill-identity.js'
import { classifySelectionFailure } from './selection-status.js'
import { limited } from '../process/deadline.js'

export const SELECTION_PROVIDER = 'weir-selected'
const MAX_EPOCH_RETRIES = 4
const message = error => error instanceof Error ? error.message : String(error)

/** Validate explicit identities, never names. Conflicts reject the entire Apply. */
export function validateSkillSelection(identities) {
  if (!Array.isArray(identities)) throw new TypeError('Selected skills must be an identity array')
  const unique = new Map(identities.map(identity => {
    const value = createSkillIdentity(identity)
    return [skillIdentityKey(value), value]
  }))
  const names = new Map()
  for (const identity of unique.values()) {
    const group = names.get(identity.name) ?? []
    group.push(identity)
    names.set(identity.name, group)
  }
  return {
    identities: [...unique.values()],
    conflicts: [...names].filter(([, items]) => items.length > 1).map(([name, identities]) => ({ name, identities })),
  }
}

/**
 * Weir-owned identity selection. The host registry still resolves get by name.
 * readSelection(options) returns identities; inventory(options, previous) returns
 * the raw Weir inventory. No host merged catalog is used as an inventory.
 * acceptSelection is an in-memory publication hook AFTER durable Apply succeeds;
 * it does not write policy. Call validateSkillSelection before committing policy.
 *
 * Status face (tasks 5.1/5.3): status(options) reports
 * { error, reason, hint, conflicts }. A collect failure classifies into a
 * stable machine reason plus an actionable hint; an externally reported
 * resume failure (noteFailure — e.g. another process holding the session log)
 * pins the state: the menu stays EMPTY (denial shadows only, never a guessed
 * non-empty list) until the note is cleared by clearFailure or by an accepted
 * Apply (acceptSelection), and status keeps showing the reason and hint even
 * when there is no collect error.
 */
export function createSkillSelectionProvider({ control, readSelection, inventory, denials = () => [], active = () => true }) {
  const states = new Map()
  const issued = new WeakMap()
  const readers = { active: 0, max: 32 }
  let emitting = false
  let scheduled
  let disposed = false
  const keyOf = options => JSON.stringify([options.scope?.session?.id ?? null, options.cwd ?? null])
  const stateOf = options => {
    if (!active(options.scope)) {
      const error = options.scope?.session?.header?.delegationDepth > 0 ? 'Inherited skill snapshot is unavailable' : null
      return { options, retired: true, conflicts: [], error }
    }
    const key = keyOf(options)
    if (!states.has(key)) states.set(key, { options, selected: null, snapshot: null, result: null, pending: null, epoch: 0, error: null, failure: null, note: null, conflicts: [] })
    return states.get(key)
  }
  const invalidate = () => {
    if (disposed) return
    emitting = true
    try { control.invalidate() } finally { emitting = false }
  }
  const clear = state => {
    state.epoch++
    state.result = state.grants = null
    state.controller?.abort()
    state.controller = null
  }
  const contextFor = (state, until) => {
    const controller = state.controller ??= new AbortController()
    return { until, signal: controller.signal, owner: controller }
  }
  function collect(state) {
    if (disposed || state.retired) return { candidates: denials(), complete: false }
    // A pinned resume failure keeps the menu empty (task 5.3): never fall
    // back to a non-empty list while the note stands.
    if (state.note) return { candidates: denials(), complete: false }
    if (state.result && state.officeCurrent?.() === false) clear(state)
    if (state.result) return state.result
    if (state.pending) return state.pending
    // Keep all readers on one promise across skills/change and Apply. Never
    // publish a stale snapshot (or its failure) into the replacement epoch.
    state.pending = (async () => {
      const until = performance.now() + 5000
      for (let retry = 0; retry <= MAX_EPOCH_RETRIES && !disposed && !state.retired && !state.note; retry++) {
        const epoch = state.epoch
        try {
          const selection = validateSkillSelection(state.selected ?? await readSelection(state.options))
          if (epoch !== state.epoch || disposed) continue
          state.conflicts = selection.conflicts
          if (selection.conflicts.length) throw new Error('Selected skill names conflict; explicit resolution is required')
          const snapshot = selection.identities.length
            ? await inventory(state.options, state.snapshot, { ...contextFor(state, until), providerRead: true }) : { complete: true, candidates: [] }
          if (epoch !== state.epoch || disposed) continue
          if (!active(state.options.scope)) break
          if (selection.identities.length) state.snapshot = snapshot
          const selected = new Set(selection.identities.map(skillIdentityKey))
          const matches = snapshot.candidates.filter(candidate => candidate.status === 'parsed' && selected.has(skillIdentityKey(candidate.identity)))
          // Missing, ambiguous or stale inventory cannot authorize a substitute.
          const complete = snapshot.complete || (snapshot.localComplete && selection.identities.every(row => row.name !== 'office'))
          if (!complete || matches.length !== selected.size || new Set(matches.map(c => skillIdentityKey(c.identity))).size !== matches.length) {
            throw new Error('Selected skill inventory is missing, ambiguous or incomplete')
          }
          // The candidates this provider returns ARE the session's effective
          // selection (denial placeholders aside) — stamp the flag explicitly so
          // the /capabilities receipt and manager rows can tell a selected match
          // from an office denial placeholder (which never carries it).
          state.grants = new Map(matches.map(candidate => [skillIdentityKey(candidate.identity), candidate]))
          state.officeCurrent = matches.find(row => row.current)?.current
          const candidates = [...matches.map(({ load, current, reader, ...candidate }) => {
            const view = { ...candidate, provider: SELECTION_PROVIDER, selected: true }
            if (current) issued.set(view, { state, current, selection: state.selected })
            return view
          }),
            ...denials().filter(candidate => !matches.some(match => match.name === candidate.name))]
          state.error = null
          state.failure = null
          state.result = { candidates, complete: true }
          return state.result
        } catch (error) {
          if (epoch !== state.epoch || disposed) continue
          state.error = message(error)
          state.failure = classifySelectionFailure(error)
          break
        }
      }
      return { candidates: denials(), complete: false }
    })().finally(() => { state.pending = null })
    return state.pending
  }
  const provider = {
    name: SELECTION_PROVIDER,
    list: async (options = {}) => collect(stateOf(options)),
    beginStep(options) {
      const flight = states.get(keyOf(options))?.foreground
      if (flight?.missed) flight.until = performance.now() + 300
    },
    // Only the host catalog may stop waiting. Management and loads still join
    // the very same collection to completion. Retain one deadline per flight,
    // even if the host enumerates repeatedly while preparing a single step.
    async catalog(options = {}) {
      if (!options.scope?.session?.id || options.scope.session.header?.delegationDepth > 0) return provider.list(options)
      const state = stateOf(options)
      const restricted = () => ({ candidates: denials(), complete: false })
      if (options.signal?.aborted || disposed || state.retired) return restricted()
      const result = collect(state)
      if (!state.pending || result !== state.pending) return result
      if (!state.foreground) {
        const flight = state.foreground = { until: performance.now() + 300, missed: false }
        const finish = value => {
          if (state.foreground === flight) state.foreground = null
          if (flight.missed && !state.retired && value?.complete && value === state.result) invalidate()
        }
        result.then(finish, () => finish(null))
      }
      const flight = state.foreground
      try {
        const value = await limited(readers, flight.until, options.signal, () => result)
        return !disposed && !state.retired && value === state.result ? value : restricted()
      } catch {
        flight.missed = true
        return restricted()
      }
    },
    // A receipt/confirmed source must observe the current inventory, not a
    // provider result cached before an external Skill directory changed.
    fresh(options = {}) {
      const state = stateOf(options)
      // A collect already in flight IS the freshest answer available: clearing
      // and starting a second one trips the first collect's stale-epoch guard,
      // degrading BOTH callers to a complete:false receipt with no error (the
      // Badge and the manager panel fetch concurrently — 2026-10-12 live
      // diagnosis, audit channel `weir/capability-read`).
      if (state.pending) return state.pending
      clear(state)
      return collect(state)
    },
    async get(candidate, options = {}) {
      const state = stateOf(options)
      const epoch = state.epoch
      const until = performance.now() + 5000
      try {
        if (!candidate.identity) return undefined
        const result = await collect(state)
        if (!result.complete || epoch !== state.epoch || disposed || !active(options.scope)) return undefined
        const current = state.grants?.get(skillIdentityKey(candidate.identity))
        if (!current?.load || options.signal?.aborted) return undefined
        if (current.current) {
          const origin = issued.get(candidate)
          if (origin?.state !== state || origin.selection !== state.selected || !origin.current() || !current.current()) return undefined
        }
        const context = contextFor(state, until)
        if (options.signal) context.signal = AbortSignal.any([context.signal, options.signal])
        const authorized = current.reader?.(options.scope)
        if (authorized && !authorized()) return undefined
        const loaded = await current.load(options, context)
        if (!loaded || loaded.name !== current.name || epoch !== state.epoch || disposed || context.signal.aborted || !active(options.scope)) return undefined
        if (authorized && !authorized()) return undefined
        return { ...loaded, provider: SELECTION_PROVIDER }
      } catch (error) {
        if (epoch !== state.epoch || disposed || options.signal?.aborted || !active(options.scope)) return undefined
        state.error = message(error)
        state.failure = classifySelectionFailure(error)
        clear(state)
        invalidate()
        return undefined
      }
    },
    status(options = {}) {
      const state = stateOf(options)
      const failure = state.error ? state.failure ?? classifySelectionFailure(state.error) : state.note
      return structuredClone({
        error: state.error ?? state.note?.error ?? null,
        reason: failure?.reason ?? null,
        hint: failure?.hint ?? null,
        conflicts: state.conflicts,
      })
    },
    // Synchronous policy readers must see an explicit empty Apply as a
    // revocation, distinct from a cold scope with no publication yet.
    acceptedSelection(options) {
      return states.get(keyOf(options))?.selected ?? null
    },
    acceptSelection(identities, options = {}) {
      const state = stateOf(options)
      const selection = validateSkillSelection(identities)
      state.conflicts = selection.conflicts
      if (selection.conflicts.length) return { accepted: false, conflicts: structuredClone(selection.conflicts) }
      const selected = Object.freeze(selection.identities)
      const id = options.scope?.session?.id
      if (id) {
        for (const other of states.values()) {
          if (other === state || other.options.scope?.session?.id !== id) continue
          other.selected = selected
          other.note = null
          clear(other)
        }
      }
      state.selected = selected
      // An accepted Apply proves the session live and working: any pinned
      // resume-failure note is obsolete.
      state.note = null
      clear(state)
      invalidate()
      return { accepted: true, conflicts: [] }
    },
    /**
     * Pin an externally observed availability failure (task 5.3) — e.g. the
     * host reporting that another process holds the session log writer. While
     * pinned, list() stays fail-closed empty and status() carries the reason
     * and an actionable hint. Never a guessed non-empty list.
     * @param {unknown} options @param {unknown} failure - Error, { code, message } or string
     */
    noteFailure(options = {}, failure) {
      const state = stateOf(options)
      const classified = classifySelectionFailure(failure)
      state.note = { error: failure instanceof Error ? failure.message : typeof failure === 'string' ? failure : String(failure?.message ?? failure ?? 'resume failed'), ...classified }
      clear(state)
      invalidate()
    },
    /** Lift a pinned failure note (recovery hook; the 5.5 integration wires it). */
    clearFailure(options = {}) {
      const state = stateOf(options)
      if (!state.note) return
      state.note = null
      clear(state)
      invalidate()
    },
    // The host emits skills/change without a source. Ignore our synchronous echo
    // and coalesce each burst; enumerate lazily on the next list boundary.
    sourceChanged() {
      if (emitting || disposed || scheduled) return
      for (const state of states.values()) clear(state)
      scheduled = Promise.resolve().then(() => { scheduled = null })
      // Invalidate synchronously while every observer's burst guard is active;
      // deferring the emission would let multiple mounted providers ping-pong.
      invalidate()
    },
    resetSession(id) {
      for (const [key, state] of states) {
        if (state.options.scope?.session?.id !== id) continue
        state.retired = true
        clear(state)
        states.delete(key)
      }
    },
    refreshSession(id) {
      for (const state of states.values()) {
        if (state.options.scope?.session?.id === id && !state.pending) clear(state)
      }
      invalidate()
    },
    dispose() { disposed = true; for (const state of states.values()) clear(state); states.clear() },
  }
  control.signal?.addEventListener('abort', () => provider.dispose(), { once: true })
  return provider
}
