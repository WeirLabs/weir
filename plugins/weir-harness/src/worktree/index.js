// Weir worktree-lanes plugin: wires the lane service to the runtime —
// tools, the /worktree command, the session projection, the standing prompt
// section + live board, the read-only panel endpoints, and the
// `weirWorktreeLanes` service the delegate plugin consumes (binding, lane
// guards, settlement, Worktree mode). Plain ESM, ctx-only (no static
// @deepseek-ai imports). The service is a preset service, so the row sits in
// the `delegation` group with `weirWorktreeLanes` isolated (S24 / S26 S-A).
import { adminRoutes, jsonResponse as reply, wireAdmin } from '../shared/http-json.js'
import { subscribeDetail } from '../status/detail.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { join } from 'node:path'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { emitWorktreeQuestionSettled, registerStatusProbe } from '../status/bridge.js'
import { LEDGER_FILE, validateLedger } from './ledger.js'
import { isActive } from './state.js'
import { AUDIT_TYPES, createAudit } from '../shared/audit.js'
import { userTextMessage } from '../shared/user-message.js'
import { DOCTRINE_SECTION_ORDER } from '../core/doctrine.js'
import { isDelegatedChild } from '../shared/child-scope.js'
import { createGit } from './git.js'
import { createGitRunner, createSetupResolver, createShellRunner } from './runner.js'
import { deliveryEvidence, probeDelivery } from './lane-delivery.js'
import { createLaneCore } from './lane-core.js'
import { createLaneViews } from './lane-views.js'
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

// Refuse large snapshots instead of scanning unbounded history. Never use
// the authoritative reader here: it can write corruption backups.
const STATUS_LEDGER_BYTES = 1024 * 1024
async function statusLanes(repo, signal) {
  let directory = repo.mainRoot
  if (!(await lstat(directory)).isDirectory()) return null
  const path = join(repo.rootPath, LEDGER_FILE)
  let entry
  try {
    // Missing before first open is normal; a dangling link is not.
    for (const part of repo.root.split('/')) {
      signal?.throwIfAborted()
      directory = join(directory, part)
      if (!(await lstat(directory)).isDirectory()) return null
    }
    signal?.throwIfAborted()
    entry = await lstat(path)
  } catch (error) { return error?.code === 'ENOENT' ? [] : null }
  if (!entry.isFile() || entry.size > STATUS_LEDGER_BYTES) return null
  signal?.throwIfAborted()
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    const same = stat => stat.isFile() && stat.dev === entry.dev && stat.ino === entry.ino &&
      stat.size === entry.size && stat.ctimeMs === entry.ctimeMs
    signal?.throwIfAborted()
    if (!same(await file.stat())) return null
    signal?.throwIfAborted()
    const bytes = Buffer.alloc(entry.size + 1)
    if ((await file.read(bytes)).bytesRead !== entry.size) return null
    signal?.throwIfAborted()
    if (!same(await lstat(path))) return null
    signal?.throwIfAborted()
    const ledger = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, entry.size)))
    return validateLedger(ledger) ? null : ledger.lanes
  } finally { await file.close() }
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
  const statusRepos = new WeakMap()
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
  const git = createGit(createGitRunner(subprocess))
  /** @type {Parameters<typeof createLaneService>[0]} */
  const deps = {
    git,
    resolveSetup: createSetupResolver({ subprocess }),
    shellRun: (request) => {
      const run = createShellRunner(shellRef.shell ?? ctx.get?.('shell'), shellRef.sandboxPolicy ?? ctx.get?.('sandboxPolicy'))
      if (!run) return Promise.reject(new Error('no shell executor is available in this composition'))
      return run(request)
    },
    settings: settingsNow,
    ask: createAsk(ctx),
    notify: (sessionId, text) => deliver(ctx, audit, sessionId, text),
    audit: (kind, data, root, sessionId) => audit({ id: sessionId ?? null, header: { cwd: root } }, `${AUDIT_TYPES.worktree}/${kind}`, data, { root }),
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
      const delivery = deliveryEvidence(statusRepos.get(agent.session), agent.session, id)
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
    prepareBind: async (session, id, options) => {
      const binding = await service.prepareBind(session, id, options)
      statusRepos.set(session, binding.repo)
      return binding
    },
    probeDelivery: (session, id, signal) => probeDelivery(git, statusRepos.get(session), session, id, signal),
    deliveryFor: (session, id) => settingsNow().enabled ? deliveryEvidence(statusRepos.get(session), session, id) : null,
    guardSpecOf: service.guardSpecOf,
    writerBindingOf: service.writerBindingOf,
    childSettled: service.childSettled,
    claimChildBinding: service.claimChildBinding,
    recoverChildBinding: service.recoverChildBinding,
    resolveArgPath: service.resolveArgPath,
    handoffEvidence: service.handoffEvidence,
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
    for (const tool of createWorktreeTools(service)) disposers.push(ctx.tools.register(tool))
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
      disposers.push(ctx.systemPrompt.context({ name: LANES_CONTEXT_NAME, order: LANES_CONTEXT_ORDER, text: (/** @type {any} */ context) => (isDelegatedChild(context) ? '' : service.board(context?.agent?.session)) }))
      // DSH awaits agent/created before releasing queued input, including on
      // resume. Warm only the repository identity (no refresh/reconciliation):
      // the synchronous context callback must see the ledger on its first read.
      // Worktree mode is a write guard, not whether an existing lane is visible.
      disposers.push(ctx.on?.('agent/created', async (/** @type {any} */ context) => {
        if (isDelegatedChild(context)) return
        const session = context.agent?.session
        const cwd = session?.header?.cwd
        if (cwd) {
          const repo = await service.repoFor(cwd).catch(() => null)
          if (repo) statusRepos.set(session, repo)
        }
      }))
    }
    const commands = ctx.get?.('commands')
    if (commands?.register) {
      disposers.push(commands.register(createWorktreeCommand(service, {
        modeAvailable: async (/** @type {any} */ session) => {
          try {
            await service.repoFor(session?.header?.cwd)
            return null
          } catch (error) {
            return /** @type {any} */ (error)?.reason ?? /** @type {any} */ (error)?.message ?? String(error)
          }
        },
      })))
    }
    surface = { dispose: () => disposers.forEach((dispose) => dispose?.()) }
  }
  function applyGate() {
    if (settingsNow().enabled) setupSurface()
    else {
      surface?.dispose()
      surface = null
    }
  }
  const offSettings = settings?.onChange?.(applyGate)
  applyGate()

  // Read-only panel endpoints (S26 S-B): never written to the session log.
  // Keep cancellable discovery out of the shared tool/version cache. Refresh
  // must still share watch timers, reconciliation and audit across requests.
  const panel = new AsyncLocalStorage()
  const checkPanel = () => {
    const request = panel.getStore()
    if (!request.current()) throw new Error('Session changed')
    return request.signal
  }
  const runPanelGit = createGitRunner({
    resolveExecutable: subprocess.resolveExecutable?.bind(subprocess),
    spawn(spec) { checkPanel(); return subprocess.spawn(spec) },
  })
  const panelGit = createGit(async (argv, options) => {
    const result = await runPanelGit(argv, { ...options, signal: checkPanel() })
    checkPanel()
    return result
  })
  const panelCore = createLaneCore({ ...deps, git: panelGit,
    // Watch expiry belongs to the ledger, not the HTTP request that found it.
    setTimer: (handler, delay) => panel.run(undefined, () => setTimeout(handler, delay).unref()),
  })
  const views = createLaneViews({ ...panelCore,
    async repoFor(cwd) {
      checkPanel()
      const repo = await createLaneCore({ ...deps, git: panelGit }).repoFor(cwd)
      checkPanel()
      return repo
    },
    laneOf(repo, id) { checkPanel(); return panelCore.laneOf(repo, id) },
    async refresh(repo) {
      checkPanel()
      const result = await panelCore.refresh(repo)
      checkPanel()
      return result
    },
  })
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
          const value = await panel.run({ current, signal }, () => views.diffOf(session, lane))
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
      const value = await panel.run({ current, signal }, () => views.view(session, cold?.options))
      return current() ? reply({ ok: true, value: { enabled, ...value } }) : stale()
    }
    routes.post('/api/weir-worktree/view', (body, signal) => read(body, signal, false))
    routes.post('/api/weir-worktree/diff', (body, signal) => read(body, signal, true))
    return routes.close
  })

  const offStatusProbe = registerStatusProbe('worktree', async ({ session, sessionId, signal }) => {
    // Sibling preset mounts race here. No evidence for this exact Session
    // means unavailable, never a successful zero ahead of the owning mount.
    const repo = statusRepos.get(session)
    const current = () => {
      if (signal?.aborted || !repo || repo !== statusRepos.get(session) ||
          session?.id !== sessionId || session.header?.cwd !== repo.cwd) return false
      const settings = settingsNow()
      return settings.enabled && normalizeRoot(settings.root) === repo.root
    }
    if (!current()) return null
    const lanes = await statusLanes(repo, signal)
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
    offStatusProbe()
    offSettings?.()
    offProjection?.()
    offEndpoints()
    surface?.dispose()
    surface = null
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
function deliver(ctx, audit, sessionId, text) {
  const agent = ctx.get?.('agents')?.get?.(sessionId)
  if (!agent) return
  const message = userTextMessage(text, 'weir-worktree')
  const attempt = (/** @type {number} */ count) => {
    const timer = setTimeout(() => {
      let outcome
      try {
        outcome = agent.status === 'idle' ? agent.followup(message) : agent.steer(message)
      } catch (error) {
        outcome = Promise.reject(error)
      }
      Promise.resolve(outcome).catch((error) => {
        if (count < 3) attempt(count + 1)
        else audit(agent.session, AUDIT_TYPES.worktree, { note: `lane notice delivery failed: ${String(error?.message ?? error)}` })
      })
    }, count === 1 ? 0 : 200 * (count - 1))
    timer.unref?.()
  }
  attempt(1)
}

export { name, inject, apply }
