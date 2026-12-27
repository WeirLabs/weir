// Weir worktree-lanes plugin: wires the lane service to the runtime —
// tools, the /worktree command, the session projection, the standing prompt
// section + live board, the read-only panel endpoints, and the
// `weirWorktreeLanes` service the delegate plugin consumes (binding, lane
// guards, settlement, Worktree mode). Plain ESM, ctx-only (no static
// @deepseek-ai imports). The service is a preset service, so the row sits in
// the `delegation` group with `weirWorktreeLanes` isolated (S24 / S26 S-A).
import { adminRoutes, jsonResponse as reply, wireAdmin } from '../shared/http-json.js'
import { subscribeDetail } from '../status/detail.js'
import { current as authorized, operation, checkCurrent } from './io.js'
import { join } from 'node:path'
import { emitWorktreeQuestionSettled, registerStatusProbe } from '../status/bridge.js'
import { isActive } from './state.js'
import { AUDIT_TYPES, createAudit } from '../shared/audit.js'
import { userTextMessage } from '../shared/user-message.js'
import { DOCTRINE_SECTION_ORDER } from '../core/doctrine.js'
import { isDelegatedChild } from '../shared/child-scope.js'
import { createGit } from './git.js'
import { createGitRunner, createSetupResolver, createShellRunner } from './runner.js'
import { deliveryEvidence, probeDelivery } from './lane-delivery.js'
import { createLaneService } from './lanes.js'
import { createWorktreeTools } from './tools.js'
import { createWorktreeCommand } from './command.js'
import { DEFAULT_ROOT, normalizeRoot } from './rules.js'
import { LANES_CONTEXT_NAME, LANES_CONTEXT_ORDER, LANES_SECTION_NAME, LANES_SECTION_TEXT, LANES_VARIABLE_NAME } from './prompts.js'
import { DEFAULT_WATCH_TIMEOUT_MINUTES } from './watches.js'
import { APPROVE_MODES, WORKTREE_PROJECTION_KEY, foldWorktreeState, initialWorktreeState, worktreeStateSchema, worktreeView, worktreeViewSchema } from './projection.js'
import { recoveryRead } from '../shared/audit-recovery.js'
import { isTerminalStatus, latestCommittedTurn, readAuditTail } from '../shared/terminal-evidence.js'
import { liveProjection } from '../shared/session-state.js'

const name = 'weir-worktree'
// subprocess is a host-plane service every composition mounts; it is a hard
// dependency (ctx.get cannot see it from a preset row — S20). shell and
// sandboxPolicy are optional and captured through ctx.inject below.
const inject = ['tools', 'systemPrompt', 'subprocess']

export const WORKTREE_SERVICE = 'weirWorktreeLanes'
export const LANES_SECTION_ORDER_OFFSET = 20
export const DEFAULTS = Object.freeze({ enabled: true, root: DEFAULT_ROOT, maxActive: 4, autoSetup: true, watchTimeoutMinutes: DEFAULT_WATCH_TIMEOUT_MINUTES })

/**
 * The single resolver for the effective auto-approve mode (design D2): a
 * valid session override wins, then a valid global setting, then the module
 * default `auto-clean`. Pure — the wiring below feeds it the two raw reads.
 * @param {string | null | undefined} sessionApprove - the projection's `approve` (null = no session override)
 * @param {string | null | undefined} globalApprove - weirSettings worktree.autoApprove
 * @returns {'manual' | 'auto-keep' | 'auto-clean'}
 */
export function resolveApproveMode(sessionApprove, globalApprove) {
  if (APPROVE_MODES.includes(sessionApprove)) return sessionApprove
  if (APPROVE_MODES.includes(globalApprove)) return globalApprove
  return 'auto-clean'
}

/**
 * Effective settings: module defaults ← row config ← weirSettings section,
 * re-read at every use so a volatile commit applies to the next operation.
 * @param {any} config @param {any} section
 */
export function worktreeSettings(config, section) {
  const pick = (/** @type {keyof typeof DEFAULTS} */ key) => section?.[key] ?? config?.[key] ?? DEFAULTS[key]
  const maxActive = Number(pick('maxActive'))
  const watchTimeoutMinutes = Number(pick('watchTimeoutMinutes'))
  return {
    enabled: pick('enabled') !== false,
    root: String(pick('root')),
    maxActive: Number.isFinite(maxActive) && maxActive >= 1 ? Math.floor(maxActive) : DEFAULTS.maxActive,
    autoSetup: pick('autoSetup') !== false,
    // Frozen into each watch's expiresAt at subscribe time; an online edit
    // applies to the NEXT watch, never retroactively (design D7).
    watchTimeoutMinutes: Number.isFinite(watchTimeoutMinutes) && watchTimeoutMinutes >= 1 ? Math.floor(watchTimeoutMinutes) : DEFAULTS.watchTimeoutMinutes,
  }
}

/** @param {any} ctx @param {any} [config] */
const apply = (ctx, config = {}) => {
  const audit = createAudit(ctx)
  const settings = ctx.get?.('weirSettings')
  const settingsNow = () => worktreeSettings(config, settings?.get?.('worktree'))
  const projections = ctx.get?.('sessionProjections')
  const sessionModeOf = (/** @type {any} */ session) => liveProjection(projections, session, WORKTREE_PROJECTION_KEY)?.mode === true
  // The auto-approve reads (design D2): the projection cell on the same
  // live/cold path as `modeOf`, the volatile global setting re-read on every
  // use. A throwing projection registry (pseudo cold sessions) resolves as
  // "no override" — the global default still answers.
  /** @param {any} session @returns {string | null | undefined} */
  const sessionApproveOf = (session) => {
    try {
      return liveProjection(projections, session, WORKTREE_PROJECTION_KEY)?.approve
    } catch {
      return undefined
    }
  }
  /** The resolved global default (never a raw invalid value). */
  const globalApprove = () => resolveApproveMode(undefined, settings?.get?.('worktree')?.autoApprove)
  /** GUI language last reported by the browser per session (decision-card copy). @type {Map<string, string>} */
  const locales = new Map()
  let lifetime = new AbortController(), closed = false
  const owners = new Map(), retired = new WeakSet()
  const notices = new Set()
  const ownerOf = session => {
    const owner = owners.get(session?.id)
    return owner?.session === session && owner?.current() ? owner : null
  }
  function detach(owner) {
    if (!owner) return
    owners.delete(owner.session.id)
    retired.add(owner.session)
    owner.controller.abort()
  }
  function attach(session, agent) {
    if (!session?.id || closed || retired.has(session)) return null
    const prior = owners.get(session.id)
    if (prior?.session === session && (!agent || prior.agent === agent) && prior.current()) return prior
    if (prior) {
      detach(prior)
      if (prior.session === session) retired.delete(session)
    }
    const cwd = session.header?.cwd
    const controller = new AbortController()
    const owner = { agent, session, controller, signal: controller.signal, repo: null,
      current: () => !closed && !controller.signal.aborted && (!agent || agent.session === session) && session.header?.cwd === cwd,
      ready: repo => { if (owner.current()) owner.repo = repo },
    }
    owners.set(session.id, owner)
    return owner
  }
  function confirmed(session) {
    const owner = ownerOf(session)
    return owner?.repo && owner.repo === service.repoCached(session) ? owner.repo : null
  }
  async function run(session, signal, fn, validate = () => true) {
    const owner = ownerOf(session)
    const cwd = session?.header?.cwd, epoch = lifetime.signal, root = settingsNow().root
    const current = () => !closed && !epoch.aborted && validate() && !retired.has(session) &&
      (!owner || owner.current()) && session?.header?.cwd === cwd && settingsNow().root === root
    return operation.run({ signal: AbortSignal.any([epoch, signal, owner?.signal].filter(Boolean)), current }, async () => {
      checkCurrent()
      const value = await fn()
      checkCurrent()
      const repo = service.repoCached(session)
      if (repo) owner?.ready(repo)
      return value
    })
  }
  // A traceable Cordis service can yield a new proxy on each get. Compare
  // provider identities, not method wrappers. A missing projection is not
  // an explicit choice of the (potentially destructive) global default.
  const identity = value => value?.[Symbol.for('cordis.original')] ?? value
  function decisionCurrent(agent) {
    const session = agent.session, id = agent.id, agents = ctx.get('agents')
    const state = () => liveProjection(ctx.get('sessionProjections'), session, WORKTREE_PROJECTION_KEY)
    const initial = state(), approve = initial?.approve, mode = initial?.mode
    const global = approve == null ? globalApprove() : null
    return () => {
      try {
        if (!id || agent.id !== id || agent.session !== session || !agents || !projections || !settings ||
            identity(ctx.get('agents')) !== identity(agents) || agents.get(id) !== agent ||
            identity(ctx.get('weirSettings')) !== identity(settings) ||
            identity(ctx.get('sessionProjections')) !== identity(projections)) return false
        const view = state()
        return typeof mode === 'boolean' && view?.mode === mode && view.approve === approve &&
          (approve == null ? globalApprove() === global : APPROVE_MODES.includes(approve)) && settingsNow().enabled
      } catch { return false }
    }
  }
  /** Optional executors, captured when (and if) they mount. @type {{ shell?: any, sandboxPolicy?: any }} */
  const shellRef = {}
  ctx.inject?.(['shell'], (/** @type {any} */ scope) => {
    shellRef.shell = scope.shell
    return () => { shellRef.shell = undefined }
  })
  ctx.inject?.(['sandboxPolicy'], (/** @type {any} */ scope) => {
    shellRef.sandboxPolicy = scope.sandboxPolicy
    return () => { shellRef.sandboxPolicy = undefined }
  })

  const subprocess = ctx.subprocess ?? ctx.get?.('subprocess') ?? missingSubprocess()
  const runner = createGitRunner({
    resolveExecutable: subprocess.resolveExecutable?.bind(subprocess),
    spawn(spec) { checkCurrent(); return subprocess.spawn(spec) },
  })
  const git = createGit(async (argv, options) => {
    checkCurrent()
    const result = await runner(argv, { ...options, signal: operation.getStore()?.signal ?? lifetime.signal })
    // Do not turn a confirmed external effect into a lost receipt. Each
    // new dispatch, including the actual spawn, checks its own authority.
    if (!['merge', 'branch'].includes(argv[1]) && argv[2] !== 'remove') checkCurrent()
    return result
  })
  /** @type {Parameters<typeof createLaneService>[0]} */
  const deps = {
    git, lifetime: () => lifetime.signal,
    resolveSetup: createSetupResolver({ subprocess }),
    shellRun: (request) => {
      const run = createShellRunner(shellRef.shell ?? ctx.get?.('shell'), shellRef.sandboxPolicy ?? ctx.get?.('sandboxPolicy'))
      if (!run) return Promise.reject(new Error('no shell executor is available in this composition'))
      checkCurrent()
      return run({ ...request, signal: operation.getStore()?.signal ?? lifetime.signal })
    },
    settings: settingsNow,
    ask(agent, questions, signal) {
      checkCurrent()
      return createAsk(ctx)(agent, questions, AbortSignal.any([signal, lifetime.signal, operation.getStore()?.signal].filter(Boolean)))
    },
    notify: (sessionId, text) => deliver(ctx, audit, sessionId, text, notices, lifetime.signal),
    audit: (kind, data, root, sessionId) => !closed && authorized() && audit({ id: sessionId ?? null, header: { cwd: root } }, `${AUDIT_TYPES.worktree}/${kind}`, data, { root }),
    modeOf: sessionModeOf,
    approveModeOf: (session) => resolveApproveMode(sessionApproveOf(session), globalApprove()),
    approveModeSourceOf: (session) => (APPROVE_MODES.includes(sessionApproveOf(session)) ? 'session' : 'global'),
    approveGlobal: globalApprove,
    localeOf: (sessionId) => (sessionId ? locales.get(sessionId) : undefined) ?? locales.get('*'),
    bindingLiveness: createBindingLiveness(ctx),
    logger: ctx.logger,
  }
  const service = createLaneService(deps)
  // Observe actual land attempts (tool and command), not speculative calls
  // in the session log. Failure before a state transition still counts.
  const land = service.land
  service.land = (agent, id, options) => {
    try {
      const delivery = deliveryEvidence(confirmed(agent.session), agent.session, id)
      if (delivery?.child) ctx.get?.('weirSupervisionEvidence')?.landRequested?.(agent, id, delivery.child)
    } catch { /* Evidence collection cannot authorize or interfere with Git. */ }
    return land(agent, id, options)
  }
  // Service API for the delegate plugin (same realm; see the row comment).
  ctx.reflect?.provide?.(WORKTREE_SERVICE, {
    enabled: () => settingsNow().enabled,
    modeOf: (/** @type {any} */ session) => settingsNow().enabled && sessionModeOf(session),
    approveModeOf: (/** @type {any} */ session) => resolveApproveMode(sessionApproveOf(session), globalApprove()),
    approveModeSourceOf: (/** @type {any} */ session) => (APPROVE_MODES.includes(sessionApproveOf(session)) ? 'session' : 'global'),
    prepareBind: (session, id, options) => run(session, options?.signal, async () => {
      const binding = await service.prepareBind(session, id, options)
      const owner = ownerOf(session) ?? attach(session)
      owner?.ready(binding.repo)
      const context = operation.getStore()
      for (const key of ['commit', 'rollback', 'transfer']) {
        const action = binding[key]
        if (action) binding[key] = (...args) => operation.run(context, () => action(...args))
      }
      return binding
    }),
    probeDelivery: (session, id, signal) => run(session, signal, async () => {
      if (!ownerOf(session)) return null
      const repo = await service.repoFor(session.header.cwd)
      return probeDelivery(git, repo, session, id, signal)
    }),
    deliveryFor: (session, id) => deliveryEvidence(confirmed(session), session, id),
    guardSpecOf: (session, ...args) => run(session, null, () => service.guardSpecOf(session, ...args)),
    writerBindingOf: (session, id) => run(session, null, () => service.writerBindingOf(session, id)),
    childSettled: (id, session, options) => run(session, null, () => service.childSettled(id, session, options)),
    claimChildBinding(session, guard, childId, ownerId, { parent, signal, isCurrent } = {}) {
      // Keep the originating attempt in the transaction context through the
      // helper's final publish handshake, not just either side of the await.
      const agents = ctx.get('agents'), owner = parent?.session, cwd = owner?.header?.cwd
      return run(session, signal, () => service.claimChildBinding(session, guard, childId, ownerId), () => {
        try {
          return !!ownerId && parent?.id === ownerId && owner?.id === ownerId && parent.session === owner &&
            owner.header?.cwd === cwd && !retired.has(owner) && identity(ctx.get('agents')) === identity(agents) &&
            agents.get(ownerId) === parent && identity(ctx.get('weirSettings')) === identity(settings) &&
            settingsNow().enabled && isCurrent() === true
        } catch { return false }
      })
    },
    recoverChildBinding: (id, session, ...args) => run(session, null, () => service.recoverChildBinding(id, session, ...args)),
    resolveArgPath: service.resolveArgPath,
    handoffEvidence: (session, signal) => run(session, signal, () => service.handoffEvidence(session, signal)),
  })

  // The projection is registered unconditionally: it only folds existing
  // events, and keeping it stable keeps the client marker correct across a
  // gate flip.
  const offProjection = projections?.register?.({
    key: WORKTREE_PROJECTION_KEY,
    stateVersion: 1,
    stateSchema: worktreeStateSchema,
    init: initialWorktreeState,
    apply: foldWorktreeState,
    wire: { viewSchema: worktreeViewSchema, view: worktreeView },
  })

  /** @type {null | { dispose: () => void }} */
  let surface = null
  function setupSurface() {
    if (surface) return
    /** @type {Array<() => void>} */
    const disposers = []
    const registration = lifetime.signal
    for (const tool of createWorktreeTools(service)) {
      disposers.push(ctx.tools.register({ ...tool, execute(args, exec) {
        const session = exec.agent.session
        const agent = exec.agent
        // Let the tool's main-only gate reject a child before any privileged
        // projection read. It cannot enter a decision workflow.
        if ((session?.header?.delegationDepth ?? 0) >= 1 && ['worktree_land', 'worktree_cleanup', 'worktree_abandon'].includes(tool.name)) return tool.execute(args, exec)
        const valid = ['worktree_land', 'worktree_cleanup', 'worktree_abandon'].includes(tool.name) ? decisionCurrent(agent) : () => true
        return run(session, exec.signal, () => tool.execute(args, exec), () => !registration.aborted && exec.agent === agent && agent.session === session && valid())
      } }))
    }
    // The lanes section and the live board are orchestrator-facing: a
    // delegated child renders '' for both (a lane-bound child already receives
    // the lane contract in its delegation prompt, so it loses nothing). Main
    // agents render both byte-identically; isDelegatedChild fails open to
    // them. The section's suppression rides a variable provider (static bare
    // reference text — a function-valued section text proved fragile in this
    // runtime); the live board keeps the context-text function this
    // registration always used, now guarded.
    disposers.push(ctx.systemPrompt.section({ name: LANES_SECTION_NAME, order: DOCTRINE_SECTION_ORDER + LANES_SECTION_ORDER_OFFSET, text: `{{${LANES_VARIABLE_NAME}}}` }))
    disposers.push(ctx.systemPrompt.variable(LANES_VARIABLE_NAME, (/** @type {any} */ context) => (isDelegatedChild(context) ? '' : LANES_SECTION_TEXT)))
    if (ctx.systemPrompt.context) {
      disposers.push(ctx.systemPrompt.context({ name: LANES_CONTEXT_NAME, order: LANES_CONTEXT_ORDER, text(context) {
        if (isDelegatedChild(context) || registration.aborted) return ''
        const agent = context?.agent, session = agent?.session
        const owner = ownerOf(session)
        return service.board(session, owner?.agent === agent ? owner : null)
      } }))
    }
    // Serial creation dispatch never waits for repository or ledger IO.
    disposers.push(ctx.on?.('agent/created', context => {
      if (registration.aborted || isDelegatedChild(context)) return
      const session = context.agent?.session
      const owner = attach(session, context.agent)
      if (owner) service.warm(session, owner)
    }))
    disposers.push(ctx.on?.('agent/pre-step', (context, next) => {
      const session = context.agent?.session
      const owner = ownerOf(session)
      if (owner && !registration.aborted && owner.agent === context.agent) service.warm(session, owner)
      return next()
    }))
    disposers.push(ctx.on?.('agent/disposed', ({ agent }) => {
      const owner = owners.get(agent?.session?.id)
      if (owner?.agent === agent) detach(owner)
    }))
    const commands = ctx.get?.('commands')
    if (commands?.register) {
      const command = createWorktreeCommand(service, {
        modeAvailable: async (/** @type {any} */ session) => {
          try {
            await service.repoFor(session?.header?.cwd)
            return null
          } catch (error) {
            return /** @type {any} */ (error)?.reason ?? /** @type {any} */ (error)?.message ?? String(error)
          }
        },
      })
      disposers.push(commands.register({ ...command, handler(invocation) {
        const session = invocation.agent?.session
        const agent = invocation.agent
        const valid = agent && /^\s*(land|clean|abandon)(?:\s|$)/.test(invocation.rawInput) ? decisionCurrent(agent) : () => true
        return run(session, invocation.signal, () => command.handler(invocation), () => !registration.aborted && invocation.agent === agent && agent?.session === session && valid())
      } }))
    }
    surface = { dispose: () => disposers.forEach((dispose) => dispose?.()) }
  }
  let root = settingsNow().root
  function reset() {
    lifetime.abort()
    for (const timer of notices) clearTimeout(timer)
    notices.clear()
    for (const owner of owners.values()) owner.repo = null
    surface?.dispose()
    surface = null
    service.reset()
  }
  function applyGate() {
    if (closed) return
    const next = settingsNow()
    if (root !== next.root || !next.enabled) reset()
    root = next.root
    if (next.enabled && !surface) {
      lifetime = new AbortController()
      setupSurface()
      for (const owner of owners.values()) if (owner.current()) service.warm(owner.session, owner)
    }
  }
  const offSettings = settings?.onChange?.(applyGate)
  applyGate()

  // Panel and command share ledger facts and timers, not request cancellation.
  const offEndpoints = wireAdmin(ctx, ['connection'], scope => {
    if (!scope.connection?.fetch?.register) return
    const routes = adminRoutes(scope.connection, 'weir-worktree')
    const invalid = (message, status = 400) => reply({ ok: false, error: { code: 'weir-worktree/invalid', message } }, status)
    const stale = () => invalid('Session changed', 409)
    const live = id => ctx.get?.('agents')?.get?.(id)?.session ?? ctx.get?.('sessions')?.get?.(id)

    // Share only immutable facts, never the lease. A late observation stays
    // charged until it settles and is released even if nobody is listening.
    function observe(sessionId, signal) {
      return subscribeDetail('worktree-panel', routes, { sessionId, signal }, async stop => {
        const observation = await ctx.get?.('sessionQuery')?.observeSession?.(sessionId, { signal: stop })
        try {
          if (!observation || stop.aborted || live(sessionId)) return null
          const header = observation.header
          if (header?.id !== sessionId) return null
          const state = observation.projections?.values?.[WORKTREE_PROJECTION_KEY]
          const override = APPROVE_MODES.includes(state?.approve)
          return {
            session: { id: sessionId, header: { cwd: header.cwd } },
            options: { mode: state?.mode === true, approve: override ? state.approve : null, approveSource: override ? 'session' : 'global' },
          }
        } finally { observation?.[Symbol.dispose]?.() }
      })
    }

    async function read(body, signal, diff) {
      // adminRoutes allows up to 1 s for the body within 5 s total. Leave
      // another 200 ms for the reply; cold observation spends this budget too.
      const statsUntil = performance.now() + 3800
      const { sessionId, lane, locale } = body ?? {}
      if (typeof sessionId !== 'string' || !sessionId.trim() || (diff && (typeof lane !== 'string' || !lane.trim()))) {
        return invalid(diff ? 'body needs { sessionId, lane } of a live session' : 'body needs { sessionId }')
      }
      const initial = live(sessionId)
      const cwd = initial?.header?.cwd
      const current = () => !signal.aborted && initial === live(sessionId) && (!initial || (initial.id === sessionId && initial.header?.cwd === cwd))
      const cold = initial ? null : await observe(sessionId, signal)
      if (!current()) return stale()
      const session = initial ?? cold?.session
      if (typeof locale === 'string' && /^[a-z]{2}(?:-[A-Za-z0-9-]+)?$/.test(locale)) {
        if (session) locales.set(sessionId, locale)
        locales.set('*', locale)
      }
      if (diff) {
        if (!session) return invalid('body needs { sessionId, lane } of a live session')
        try {
          const value = await run(session, signal, () => service.diffOf(session, lane), current)
          return current() ? reply({ ok: true, value: { lane, diff: value } }) : stale()
        } catch (error) {
          return current() ? reply({ ok: false, error: { code: error?.code ?? 'weir-worktree/internal', message: error?.reason ?? error?.message ?? String(error) } }, 500) : stale()
        }
      }
      const enabled = settingsNow().enabled
      if (!enabled || !session) {
        const error = enabled ? { code: 'SESSION_NOT_LIVE', message: 'open the session to load its lanes' }
          : { code: 'WORKTREE_DISABLED', message: 'worktree lanes are disabled' }
        return reply({ ok: true, value: { available: false, enabled, mode: false, approveMode: globalApprove(), approveModeSource: 'global', lanes: [], ownedBySession: [], unmanaged: [], repo: null, error } })
      }
      const value = await run(session, signal, () => service.view(session, { ...cold?.options, statsUntil }), current).catch(error => { if (current()) throw error })
      return current() ? reply({ ok: true, value: { enabled, ...value } }) : stale()
    }
    routes.post('/api/weir-worktree/view', (body, signal) => read(body, signal, false))
    routes.post('/api/weir-worktree/diff', (body, signal) => read(body, signal, true))
    return routes.close
  })

  const offStatusProbe = registerStatusProbe('worktree', async ({ session, sessionId, signal }) => {
    // Sibling preset mounts race here. No evidence for this exact Session
    // means unavailable, never a successful zero ahead of the owning mount.
    const repo = confirmed(session)
    const current = () => {
      if (signal?.aborted || !repo || repo !== confirmed(session) ||
          session?.id !== sessionId || session.header?.cwd !== repo.cwd) return false
      const settings = settingsNow()
      return settings.enabled && normalizeRoot(settings.root) === repo.root
    }
    if (!current()) return null
    const { lanes } = await run(session, signal, () => repo.ledger.read({ status: true }), current)
    if (!lanes || !current()) return null
    const counts = { enabled: true, activeCount: 0, landableCount: 0, dirtyCount: 0 }
    for (const lane of lanes) {
      if (typeof lane.ownerSession !== 'string' || !lane.ownerSession) return null
      if (lane.ownerSession !== sessionId) continue
      if (isActive(lane)) counts.activeCount++
      if (lane.state === 'landable') counts.landableCount++
      if (lane.state === 'dirty') counts.dirtyCount++
    }
    return counts
  })
  return () => {
    if (closed) return
    closed = true
    reset()
    service.close()
    owners.clear()
    offStatusProbe()
    offSettings?.()
    if (typeof offProjection === 'function') offProjection()
    else void Promise.resolve(offProjection).then(handle => handle?.dispose?.()).catch(() => {})
    offEndpoints()
  }
}

/** Decision cards whose arrival raises a system notification (consumed by
 * weir-notify's `worktree/question` listener). THE whitelist decision point:
 * a card id not listed here — including any future one — defaults to NOT
 * notifying. `cleanup` is deliberately absent: it always immediately follows
 * the merge approval the user just answered, or a user-typed /worktree land. */
const NOTIFY_CARD_IDS = new Set(['merge', 'abandon'])

/**
 * The lane service's ask funnel: resolve the userQuestions service, side-emit
 * the notification event for whitelisted decision cards, then ask. Split from
 * `apply` so unit tests can drive it with a mock ctx.
 * @param {any} ctx
 */
export function createAsk(ctx) {
  /** @param {any} agent @param {any[]} questions @param {AbortSignal} [signal] */
  return (agent, questions, signal) => {
    const userQuestions = ctx.get?.('userQuestions')
    if (!userQuestions?.ask) return Promise.reject(Object.assign(new Error('no user-questions service'), { code: 'NO_PROVIDER' }))
    if (!NOTIFY_CARD_IDS.has(questions?.[0]?.id)) return userQuestions.ask({ questions, agent, ...(signal ? { signal } : {}) })
    const payload = { question: questions[0].question }
    try { ctx.emit('worktree/question', agent?.session, payload) }
    catch (/** @type {any} */ error) { ctx.logger?.warn?.(`worktree: question notify emit failed: ${error?.message ?? error}`) }
    const done = () => emitWorktreeQuestionSettled(agent?.session?.id, payload)
    try {
      return Promise.resolve(userQuestions.ask({ questions, agent, ...(signal ? { signal } : {}) })).finally(done)
    } catch (error) {
      done()
      throw error
    }
  }
}
/**
 * Read-only liveness probe for a suspected-zombie lane binding
 * (worktree-zombie-lane-reclamation D2). Live evidence is the single-process
 * agents registry (a miss proves offline, never dead); terminal evidence is
 * ironclad only — a terminate fact or a completed/terminated settle fact in
 * the audit tail, or a STATUS: completed report as the child's final word
 * (blocked never counts: a blocked member stands by for resume). Any
 * ambiguity keeps the LANE_BUSY refusal standing (064: offline is not dead).
 * Exported for tests.
 * @param {any} ctx
 */
export function createBindingLiveness(ctx) {
  /**
   * @param {string} boundChild @param {string | null} ownerSession
   * @param {{ root: string }} context - the lane repository's main root (audit anchor)
   * @returns {Promise<{ childAlive: boolean, ownerAlive: boolean, terminalEvidence: { source: string, detail: string } | null }>}
   */
  return async (boundChild, ownerSession, context) => {
    const agents = ctx.get?.('agents')
    const childAlive = typeof boundChild === 'string' && boundChild.length > 0 && agents?.get?.(boundChild) != null
    const ownerAlive = typeof ownerSession === 'string' && ownerSession.length > 0 && agents?.get?.(ownerSession) != null
    /** @type {{ source: string, detail: string } | null} */
    let terminalEvidence = null
    if (!childAlive && typeof boundChild === 'string' && boundChild.length > 0) {
      // Ironclad (a): a TERMINAL supervision fact in the audit tail (bounded
      // 256KB window — an aged-out fact degrades to "no evidence", never to a
      // wrong release; the card's force-reclaim is the escape). Terminal means
      // a terminate fact, or a settle fact whose status is completed or
      // terminated (resumable-lane-workers D6): a blocked settle is a
      // stand-by, not a death certificate — the member may still be resumed.
      const { records, code, partial } = await readAuditTail(join(context.root, '.weir', 'audit.jsonl'))
      const fact = records.findLast(record => record?.session === ownerSession && record?.data?.childId === boundChild &&
        ['weir/supervision/spawn', 'weir/supervision/resume', 'weir/supervision/settle', 'weir/supervision/terminate'].includes(record.type))
      if (!code && !partial && fact && fact.type === `weir/supervision/${fact.data.kind}` &&
          (fact.data.kind === 'terminate' || (fact.data.kind === 'settle' && isTerminalStatus(fact.data.status)))) {
        terminalEvidence = { source: 'audit', detail: `${fact.type} (childId ${boundChild})` }
      } else if (!code && !partial && !fact && ownerSession) {
        // A previous assistant message is not a completed turn. Never fall
        // back across a newer resume, a damaged tail or a failed probe.
        const sessionQuery = ctx.get?.('sessionQuery')
        if (sessionQuery?.readSession) {
          try {
            const read = await recoveryRead(() => sessionQuery.readSession(boundChild))
            const turn = latestCommittedTurn(read)
            if (read?.session?.id === boundChild && read.session.parentSession === ownerSession && read.session.origin === 'subagent' &&
                turn?.reason?.kind === 'completed' && !turn.laterInput && turn.terminal?.status === 'completed') {
              terminalEvidence = { source: 'session-log', detail: 'terminal STATUS: completed' }
            }
          } catch { /* A missing or unreadable log is not evidence. */ }
        }
      }
    }
    const active = ctx.get?.('agents')
    const childNow = childAlive || active?.get?.(boundChild) != null
    const ownerNow = ownerAlive || (ownerSession != null && active?.get?.(ownerSession) != null)
    return { childAlive: childNow, ownerAlive: ownerNow, terminalEvidence: childNow || !active?.get ? null : terminalEvidence }
  }
}

/** A subprocess stand-in that fails every git call with a clear reason. */
function missingSubprocess() {
  return {
    resolveExecutable: async () => undefined,
    spawn: () => {
      throw new Error('no subprocess service in this composition')
    },
  }
}

/**
 * Deliver a lane notice to the owning main agent: timer-deferred (never from
 * inside an event dispatch), steer while it works, followup wake when idle;
 * bounded retry, final failure audited.
 * @param {any} ctx @param {any} audit @param {string} sessionId @param {string} text
 */
function deliver(ctx, audit, sessionId, text, notices, signal) {
  const context = operation.getStore()
  if (!authorized(context) || signal.aborted) return
  const agent = ctx.get?.('agents')?.get?.(sessionId)
  if (!agent) return
  const session = agent.session
  const valid = () => !signal.aborted && authorized(context) && agent.session === session && ctx.get?.('agents')?.get?.(sessionId) === agent
  const message = userTextMessage(text, 'weir-worktree')
  const attempt = (/** @type {number} */ count) => {
    const timer = setTimeout(() => {
      notices.delete(timer)
      if (!valid()) return
      let outcome
      try {
        outcome = agent.status === 'idle' ? agent.followup(message) : agent.steer(message)
      } catch (error) {
        outcome = Promise.reject(error)
      }
      Promise.resolve(outcome).catch((error) => {
        if (!valid()) return
        if (count < 3) attempt(count + 1)
        else audit(agent.session, AUDIT_TYPES.worktree, { note: `lane notice delivery failed: ${String(error?.message ?? error)}` })
      })
    }, count === 1 ? 0 : 200 * (count - 1))
    notices.add(timer)
    timer.unref?.()
  }
  attempt(1)
}

export { name, inject, apply }
