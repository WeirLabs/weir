// The preset entry point of the file-lease feature (design D4, D5, D10, D11).
//
// This module owns exactly three things the arbiter cannot know:
//
//  1. The tool surface: five ownership tools that always exist, plus the
//     negotiation reply tool that exists only while a request is pending. A
//     tool nobody can answer is noise; a tool that vanishes mid-turn makes a
//     late answer report "unknown tool", so the reply tool is retired when its
//     pending set empties and no later than the turn boundary.
//  2. The turn lifecycle (D10): `turn/end` releases what the turn acquired
//     without releasing retention, `agent/disposed` releases everything,
//     retention included. Both are best-effort — a missed release is covered by
//     the lease validity, which is why neither path may ever throw.
//  3. Wake delivery (D4): a transfer request addressed to a session that is
//     idle in this process opens ONE turn so it can answer; a request addressed
//     to a session that is mid-turn simply lands inside that turn and costs no
//     extra wake. A request for a session that is not here (another process, a
//     disposed agent) is silently dropped: the arbiter will expire it.
//  4. Release subscriptions (D2, D4, D5): ONE in-memory coordinator per lease
//     client, shared by every mount of this bundle. A broadcast `released` fact
//     is consumed once and delivered as a timer-deferred full UserMessage; a
//     connection reset is a terminal state that tells each subscriber to
//     re-check, never that the path is free.
//
// The transport is process-wide (D8/D11). Two preset mounts of this bundle
// share ONE client per socket path, and unmounting must never close it — that
// would rip the connection out from under the sibling mount. The default
// client is therefore a module-level lazy singleton, and the injected `client`
// option is the seam tests (and any future embedder) use instead.
//
// Nothing here imports `@deepseek-ai/*`: services arrive through `ctx`.

import { createLineageResolver } from './lineage.js'
import { userTextMessage } from '../shared/user-message.js'
import { createLeaseTools, REPLY_TOOL, shortName } from './tools.js'
import { createTransferNegotiation } from './negotiation.js'
import { createWatchCoordinator } from './watch.js'
import { AUDIT_TYPES, createAudit } from '../shared/audit.js'
import { getSharedLeaseClient } from './singleton.js'
import { buildLeaseView } from './view.js'

/** Plugin name (composition identity only; this row publishes no service). */
const PLUGIN_NAME = 'weir-file-lease'

/**
 * The one read-only HTTP route of the feature (design D13). The path keeps the
 * pre-rebuild name on purpose: the client chunk that reads it, the feature doc
 * and the spec all name `/api/weir-edit-lock/view`, and a rename would buy
 * nothing a reader could see.
 */
const VIEW_PATH = '/api/weir-edit-lock/view'

/**
 * The host's exact-duplicate-route refusal, and nothing else.
 *
 * Several preset mounts of this bundle live in ONE process (D11), while `fetch`
 * routes are process-wide: the first mount owns the route and the host refuses
 * a later mount's identical registration. Only that exact message is tolerated;
 * every other registration error is a real fault and must surface.
 * @param {unknown} error
 * @returns {boolean}
 */
function duplicateRouteRegistration(error) {
  return messageOf(error) === `connection: exact Fetch route ${JSON.stringify(VIEW_PATH)} is already registered`
}

/** Producer tag every injected message carries (AGENTS §3.4). */
const SOURCE_KIND = 'weir-file-lease'

/**
 * Request ids this process has already handed to a holder agent.
 *
 * Two preset mounts share ONE client (D11), so both hear the same `request`
 * event; without this a holder would be woken twice for one request, which
 * D4/spec explicitly forbid ("no second wake is spent for the same request").
 * The arbiter allocates a monotonic request id per request and never reuses
 * one, so a value in this set means exactly "this request was delivered".
 * Cleared when the reply window closes (answer, turn end, disposal).
 * @type {WeakMap<object, Set<string>>}
 */
const noticedByAgent = new WeakMap()

/** @param {unknown} value @returns {string | undefined} */
function text(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * The delivery memo for one holder agent.
 * @param {object} agent
 * @returns {Set<string>}
 */
function noticedFor(agent) {
  let noticed = noticedByAgent.get(agent)
  if (noticed === undefined) {
    noticed = new Set()
    noticedByAgent.set(agent, noticed)
  }
  return noticed
}

/**
 * The settled outcomes this process has already delivered, per requesting agent.
 *
 * One `settled` event is one process-wide fact, but every mount hears it and the
 * requester must be told exactly once (D4). `issued` cannot dedupe it: a turn
 * boundary clears that map while the outcome is allowed to arrive afterwards —
 * which is exactly when this memo is the only thing that keeps a second mount
 * from delivering the same outcome a second time. It is keyed by the live agent
 * because that is this process's handle on the requesting session, and it is
 * bounded because the arbiter settles a request exactly once: forgetting an old
 * id can only lose a repeat that never comes.
 * @type {WeakMap<object, Map<string, number>>}
 */
const settledNoticesByAgent = new WeakMap()

/** How many delivered outcomes one agent's memo remembers (bounded, FIFO). */
const SETTLED_NOTICE_MEMO_LIMIT = 64

/**
 * The broker incarnation every memo entry belongs to.
 *
 * Request ids come from the daemon's own counter, which starts over whenever a
 * new daemon takes the socket, so a live session can be handed an id this
 * process already delivered an outcome for. A transport reset is the boundary
 * between two incarnations: nothing recorded before it says anything about an id
 * issued after it.
 */
let settledEpoch = 0

/**
 * Claim the one model-facing delivery of a settled outcome (D4).
 * @param {object} agent @param {string} requestId
 * @returns {boolean} whether this caller is the one that may deliver it
 */
function claimSettledNotice(agent, requestId) {
  let notices = settledNoticesByAgent.get(agent)
  if (notices === undefined) {
    notices = new Map()
    settledNoticesByAgent.set(agent, notices)
  }
  if (notices.get(requestId) === settledEpoch) return false
  notices.set(requestId, settledEpoch)
  if (notices.size > SETTLED_NOTICE_MEMO_LIMIT) {
    // Oldest first: the ids evicted here belong to outcomes the arbiter already
    // announced once and will never announce again.
    const [oldest] = notices.keys()
    if (oldest !== undefined) notices.delete(oldest)
  }
  return true
}

/** @param {unknown} error @returns {string} */
function messageOf(error) {
  return String(/** @type {any} */ (error)?.message ?? error)
}

/**
 * ONE release-subscription coordinator per lease client (design D2/D4).
 *
 * The client is process-wide, so its view of who waits for which path must be
 * too: keying the coordinator by the client makes two preset mounts share one
 * entry, one status flight and one notice, and lets either mount deliver a
 * pending notice after the other one is gone. The map is weak because the
 * coordinator — like the client — lives exactly as long as something holds it.
 * @type {WeakMap<object, import('./watch.js').WatchCoordinator>}
 */
const watchCoordinators = new WeakMap()

/**
 * @param {object} client
 * @returns {import('./watch.js').WatchCoordinator}
 */
function coordinatorFor(client) {
  let coordinator = watchCoordinators.get(client)
  if (coordinator === undefined) {
    coordinator = createWatchCoordinator()
    watchCoordinators.set(client, coordinator)
  }
  return coordinator
}

/**
 * The session this agent acts for: the durable header id when there is one,
 * else the live session id, else the agent id. Non-empty by construction, and
 * `undefined` only for an agent object with no identity at all — a caller that
 * cannot name a session cannot release one either.
 * @param {any} agent
 * @returns {string | undefined}
 */
function sessionIdOf(agent) {
  return text(agent?.session?.header?.id) ?? text(agent?.session?.id) ?? text(agent?.id)
}

/** @param {any} agent @returns {string | undefined} */
function cwdOf(agent) {
  return text(agent?.session?.header?.cwd)
}

/**
 * Resolve `ownerOf(agent)` from the live lineage rule (D9): the lineage id plus
 * the session and label the arbiter only ever formats.
 * @param {() => any} agents lazy accessor for the `agents` service
 * @returns {(agent: any) => { id: string, session: string, label: string }}
 */
function createOwnerResolver(agents) {
  const resolver = createLineageResolver({
    // The ancestor walk reads one header per hop; a missing registry (a cold or
    // partially mounted host) degrades to "this session is its own lineage".
    sessions: {
      get: (/** @type {string} */ id) => {
        try {
          return agents()?.get?.(id)
        } catch {
          return undefined
        }
      },
    },
  })
  return (agent) => {
    const lineage = resolver.lineageOf(agent)
    return {
      id: lineage,
      session: sessionIdOf(agent) ?? lineage,
      label: resolver.labelOf(agent),
    }
  }
}

/**
 * Deliver one model-facing notice (AGENTS §3.4): `followup` when the wake flag
 * is set and the agent is idle — that single call is what opens the turn the
 * holder needs in order to answer — and `steer` otherwise, which lands inside a
 * running turn instead of spending an extra one. Both channels failing is
 * silence: the negotiation simply expires and audit belongs to the client (D7).
 *
 * @param {any} agent
 * @param {string} text
 * @param {boolean} [wake]
 * @returns {Promise<boolean>} whether a channel accepted the message
 */
async function defaultDeliver(agent, text, wake = false) {
  const message = userTextMessage(text, SOURCE_KIND)
  // `followup` only when asked to wake an idle agent: a followup to a running
  // agent would queue a second turn, which is exactly the cost D4 forbids.
  const channels = wake && agent?.status === 'idle' ? ['followup', 'steer'] : ['steer', 'followup']
  for (const channel of channels) {
    try {
      const send = agent?.[channel]
      if (typeof send !== 'function') continue
      await send.call(agent, message)
      return true
    } catch {
      // Fall through to the other channel; a total failure stays silent.
    }
  }
  return false
}

/**
 * The request notice addressed to the holder. Model-facing only: it names the
 * requester, names the tool and the request id, and states that inaction keeps
 * ownership. It must never read like something for a human to act on.
 * @param {{ requestId: string, short: string, label: string, fromSession: string, seconds: number }} detail
 * @returns {string}
 */
function requestText({ requestId, short, label, fromSession, seconds }) {
  return [
    `Session "${label}" (session ${fromSession}) is asking to take over ${short}.`,
    `Answer with edit_lock_reply: request_id "${requestId}", decision "release" to hand it over, or "keep" to hold on to it.`,
    `Nothing moves until you answer — if you do not answer, ownership stays yours and the request expires by itself (about ${seconds}s left).`,
  ].join(' ')
}

/**
 * The result notice addressed to the requester once its request settled.
 * @param {string} state `transferred` | `declined` | `expired`
 * @param {string} requestId
 * @param {string} short
 * @returns {string}
 */
function settledText(state, requestId, short) {
  if (state === 'transferred') {
    return `Request ${requestId}: ownership of ${short} was transferred to this session. It is yours now — edit it, and claim it again only if it lapses.`
  }
  if (state === 'declined') {
    return `Request ${requestId}: the holder kept ${short}. Ownership is unchanged, and it becomes available when its validity ends — do not retry the same edit blindly.`
  }
  return `Request ${requestId}: no answer arrived for ${short}, so the request expired and ownership is unchanged. It becomes available when its validity ends; ask again later if you still need it.`
}

/**
 * The release notice addressed to a subscriber (D4).
 *
 * It says what happened, what to do next, and — explicitly — what it does NOT
 * mean: the arbiter selected no winner and the path may already be gone again.
 * The path is the model's short name; an absolute path never lands in a message.
 * @param {string} short
 * @returns {string}
 */
function releasedNoticeText(short) {
  return [
    `${short} is no longer held by another session.`,
    'This is only an opportunity to call edit_lock_acquire for it — not a grant of ownership, and not a reservation: another session waiting for the same release may claim it first, and the ordinary holder conflict still applies.',
    'If your claim is refused, negotiate with edit_lock_try_steal or call edit_lock_watch again for the next release.',
  ].join(' ')
}

/**
 * The notice for a subscription a connection reset ended (D5).
 *
 * A reset says nothing about ownership, so this must not read like a release:
 * the subscriber is told to re-check and to subscribe again if it is still
 * refused, and nothing else.
 * @param {string} short
 * @returns {string}
 */
function resetNoticeText(short) {
  return [
    `The ownership arbiter connection was reset, so the release subscription for ${short} ended without learning anything about ownership.`,
    'Nothing was released and nothing is free by this notice. Re-check with edit_lock_status, and call edit_lock_watch again if the path is still held by another session.',
  ].join(' ')
}

/**
 * Adapt one degradation record from the lease client to the shared audit
 * channel (design D7, `AUDIT_TYPES.fileLease`).
 *
 * The client calls its sink synchronously at the moment a managed write
 * degrades, and rate limits it itself (one record per process window), so this
 * adapter must never throttle again. `detail.session` is the owning session id;
 * the shared channel takes the LIVE session object so the JSONL mirror lands in
 * that session's workspace. A session this process can no longer resolve still
 * emits the in-process event with `session: null` — audit is log-only and the
 * degraded write proceeds either way.
 *
 * The client's detail is flat (`{code, session, lineage, scope, paths, at}`);
 * the record names the owner under `owner` so a reader never depends on the
 * client's internal field names. `paths` is a COUNT — no path content.
 *
 * @param {(session: any, type: string, data?: unknown) => void} audit the shared audit emitter
 * @param {() => any} agents lazy `agents` service accessor
 * @param {string} kind the degradation kind (`'degraded'`)
 * @param {Record<string, any>} [detail] the client's degradation detail
 */
function auditLeaseDegradation(audit, agents, kind, detail) {
  try {
    const sessionId = text(detail?.session)
    /** @type {any} */
    let session = null
    if (sessionId !== undefined) {
      try {
        session = agents()?.get?.(sessionId)?.session ?? null
      } catch {
        session = null
      }
    }
    audit(session, AUDIT_TYPES.fileLease, {
      kind,
      ...detail,
      owner: { session: sessionId ?? null, lineage: text(detail?.lineage) ?? null },
    })
  } catch {
    // Audit is log-only: a broken sink must never break a managed write.
  }
}

/**
 * Create one plugin instance. Every collaborator is injectable so a unit test
 * can drive the whole surface with a fake client and a fake ctx: the default
 * client is the process-wide singleton and the default cortex is a live cordis
 * context, neither of which a unit test should touch.
 *
 * @param {object} [options]
 * @param {any} [options.client] lease client (default: the process-wide singleton)
 * @param {(overrides?: any) => any} [options.sharedClient] shared-client factory
 *   (default: the process-wide singleton; injectable so a unit test can observe
 *   the degradation-audit wiring without a socket)
 * @param {(agent: any) => { id: string, session: string, label: string }} [options.ownerOf] owner identity (default: the lineage rule)
 * @param {(agent: any, text: string, wake?: boolean) => any} [options.deliver] model-facing message channel
 * @param {() => number} [options.now] injected clock (epoch ms)
 * @returns {{ name: string, inject: string[], apply: (ctx: any, config?: { enabled?: boolean }) => (() => void) | undefined }}
 */
export function createFileLeasePlugin(options = {}) {
  const injectedClient = options?.client ?? null
  const sharedClient = typeof options?.sharedClient === 'function' ? options.sharedClient : getSharedLeaseClient
  const injectedOwnerOf = options?.ownerOf ?? null
  const injectedDeliver = options?.deliver ?? null
  const now = typeof options?.now === 'function' ? options.now : Date.now

  /**
   * Mount this row.
   *
   * `config.enabled === false` is a COMPOSITION-LAYER SEAM, not a user setting
   * and not a feature flag: it exists so a test composition (or an embedder) can
   * mount this row switched off for one boot without deleting it from the patch.
   * The production presets never write that key — the feature is always on there
   * — so no settings schema, no command and no documentation promises it. With
   * the seam off the mount does nothing at all: no tool is registered and no
   * event is subscribed, which is exactly what "this row is not here" means.
   * Every other value (including omitted) is enabled.
   *
   * @param {any} ctx the row's cordis context
   * @param {{ enabled?: boolean }} [config] composition config (`enabled` seam only)
   * @returns {(() => void) | undefined} the unmount disposer
   */
  const apply = (ctx, config) => {
    // The seam is checked before anything touches the ctx: a disabled mount must
    // leave no tool, no listener and no subscription behind (design D11 mount
    // lifetime), so there is nothing to return a disposer for.
    if (config?.enabled === false) return undefined
    /** @type {(() => void)[]} */
    const disposers = []
    // Pending requests and their outcome/lifetime rules belong to THIS mount,
    // just like its conditional tool registrations (D11). Process-wide delivery
    // dedupe stays in noticedByAgent; the broker remains the request authority.
    const negotiation = createTransferNegotiation()
    /** @type {WeakMap<object, { dispose: () => void }>} */
    const replyTools = new WeakMap()
    /** @type {Set<any>} agents whose reply tool this mount registered */
    const replyAgents = new Set()
    /**
     * `requestId -> the session that asked for it`. A `settled` event names the
     * requester's session, but a broker older than that field pushes the outcome
     * only to the requesting connection (which every session of this process
     * shares), so this map remains the fallback route. It is routing state,
     * never authority: the arbiter decides (D6).
     * @type {Map<string, { session: string, path: string }>}
     */
    const issued = new Map()
    let disposed = false
    /** @type {() => void} this mount's read-only view route disposer (D13) */
    let disposeView = () => {}

    /** @returns {any} the `agents` service, or undefined when it is not mounted */
    function agents() {
      try {
        return ctx.get?.('agents')
      } catch {
        return undefined
      }
    }

    // The process-wide client (D11): shared with every other mount of this row
    // and never closed by an unmount. An injected client wins and creates nothing.
    //
    // D7 wiring: the client's own degradation sink is already rate limited per
    // process, so the adapter below only maps it onto the shared audit channel
    // (never a second throttle). Only the SHARED client gets it — an injected
    // client belongs to its embedder and keeps whatever sink it was built with.
    const weirAudit = createAudit(ctx)
    const client = injectedClient ?? sharedClient({
      audit: (/** @type {string} */ kind, /** @type {Record<string, any>} */ detail) =>
        auditLeaseDegradation(weirAudit, agents, kind, detail),
    })
    const ownerOf = injectedOwnerOf ?? createOwnerResolver(agents)
    const deliver = injectedDeliver ?? defaultDeliver
    /**
     * This client's release subscriptions (D2/D4). ONE coordinator per client,
     * not per mount: two mounts that subscribe the same session and path share
     * one entry, one status flight and one notice, and one mount's teardown
     * cannot cancel a wait another mount still owns.
     */
    const watches = coordinatorFor(client)
    /**
     * This mount's reference on the shared coordinator plus the notice channel it
     * speaks through. The coordinator maintains `disposed`; `notify` only renders
     * the outcome it has already re-checked (a release fact or a reset).
     * @type {import('./watch.js').WatchMount}
     */
    const watchMount = {
      disposed: false,
      agentFor: (/** @type {string} */ session) => agentFor(session),
      notify: (/** @type {import('./watch.js').WatchEntry} */ entry, /** @type {any} */ agent) => {
        const short = shortName(entry.path, cwdOf(agent))
        notify(agent, entry.state === 'reset' ? resetNoticeText(short) : releasedNoticeText(short), agent?.status === 'idle')
      },
    }
    watches.join(watchMount)

    /**
     * Deliver a notice without letting delivery break the caller: both channels
     * failing is silence, by contract.
     * @param {any} agent @param {string} text @param {boolean} [wake]
     */
    function notify(agent, text, wake = false) {
      if (disposed) return
      try {
        const outcome = deliver(agent, text, wake)
        const promise = /** @type {any} */ (outcome)
        if (promise !== null && typeof promise === 'object' && typeof promise.then === 'function') {
          promise.then(undefined, () => {})
        }
      } catch {
        // Silent: the negotiation expires on its own.
      }
    }

    /**
     * Run a best-effort release. Never throws and never keeps state to retry:
     * the lease validity is the guarantee, this is the optimisation (D10).
     * @param {() => any} run
     */
    function quiet(run) {
      try {
        const outcome = run()
        const promise = /** @type {any} */ (outcome)
        if (promise !== null && typeof promise === 'object' && typeof promise.then === 'function') {
          promise.then(undefined, () => {})
        }
      } catch {
        // Same rule as notify().
      }
    }

    /** @param {string | undefined} session @returns {any} */
    function agentFor(session) {
      if (session === undefined) return undefined
      try {
        return agents()?.get?.(session)
      } catch {
        return undefined
      }
    }


    /**
     * Register the reply tool on THIS AGENT's scope (not the mount's): the tool
     * answers a request addressed to one holder, and a tool visible to every
     * agent in the preset would offer an answer nobody can give.
     *
     * Idempotent by construction — a second mount on the same agent scope must
     * not throw, and a registration of the same name that this mount does not
     * own is left alone.
     * @param {any} agent
     */
    function registerReplyTool(agent) {
      if (disposed || replyTools.has(agent)) return
      const scope = agent?.ctx
      if (!scope?.tools?.register) return
      try {
        if (typeof scope.tools.get === 'function' && scope.tools.get(REPLY_TOOL) !== undefined) return
      } catch {
        // A registry probe must never break delivery.
      }
      try {
        const dispose = scope.tools.register(replyToolFor(agent))
        replyTools.set(agent, { dispose: typeof dispose === 'function' ? dispose : () => {} })
        replyAgents.add(agent)
      } catch (error) {
        ctx.logger?.warn?.(`file-lease: the reply tool could not be registered: ${messageOf(error)}`)
      }
    }

    /**
     * The reply definition, wrapped so this mount learns that a pending request
     * was answered (the broker reports it to the requester, not to the holder).
     * @param {any} agent
     * @returns {any}
     */
    function replyToolFor(agent) {
      const definition = /** @type {any} */ (replyDefinition)
      return {
        ...definition,
        async execute(/** @type {any} */ args, /** @type {any} */ exec) {
          /** @type {any} */
          let outcome
          try {
            const result = await definition.execute(args, exec)
            outcome = result
            return result
          } catch (error) {
            // Domain errors retain their structured code through tools.js; no
            // message parsing belongs in this registration adapter.
            outcome = error
            throw error
          } finally {
            finishReply(agent, args?.request_id, outcome)
          }
        },
      }
    }

    /**
     * Reconcile one reply attempt with its own local request. The negotiation
     * instance decides whether the window survives; the adapter only retires
     * the registration when no request remains.
     * @param {any} agent @param {unknown} requestId @param {any} outcome
     */
    function finishReply(agent, requestId, outcome) {
      if (negotiation.finishReply(agent, requestId, outcome) === 0) retireReplyTool(agent)
    }

    /**
     * The reply window for this agent is over: the tool goes, and the delivery
     * memo goes with it so a later request is never mistaken for a repeat.
     * @param {any} agent
     */
    function retireReplyTool(agent) {
      if (agent === null || typeof agent !== 'object') return
      const registered = replyTools.get(agent)
      replyTools.delete(agent)
      replyAgents.delete(agent)
      negotiation.closeAgent(agent)
      noticedByAgent.delete(agent)
      if (registered === undefined) return
      try {
        registered.dispose()
      } catch {
        // Already unregistered by the scope's own teardown.
      }
    }

    /** @param {string | undefined} session */
    function forgetIssued(session) {
      if (session === undefined) return
      for (const [requestId, entry] of [...issued]) if (entry.session === session) issued.delete(requestId)
    }

    /**
     * The turn boundary (D10). ANY reason releases — completed, aborted by the
     * user, or an error: the turn is over, so the session is no longer editing,
     * and the next message must be able to edit immediately. Retention is what
     * survives a boundary, which `releaseSession` already encodes.
     * @param {any} agent
     */
    function releaseOnTurnEnd(agent) {
      const session = sessionIdOf(agent)
      // The reply tool exists for one turn's pending answers; the boundary ends
      // that window whether or not the holder replied.
      retireReplyTool(agent)
      forgetIssued(session)
      if (session === undefined) return
      quiet(() => client.releaseSession(session))
    }

    /**
     * A disposed agent never comes back, so its retention ends with it (D10).
     * @param {any} agent
     */
    function releaseOnDisposed(agent) {
      const session = sessionIdOf(agent)
      retireReplyTool(agent)
      forgetIssued(session)
      // A disposed agent never comes back: its subscriptions end with it — the
      // active waits AND the consumed notices still waiting for their timer.
      if (session !== undefined) watches.cancelSession(session)
      if (session === undefined) return
      quiet(() => client.releaseAll(session))
    }

    /**
     * The holder a `request` event is addressed to. The wire event names the
     * requester (`from`) but not the holder — it is pushed to the holder's
     * connection, which this process shares across every session — so the
     * holder is whoever the arbiter reports holding that path (D8). A future
     * transport that names the holder is honoured first.
     * @param {any} event @param {string} path
     * @returns {Promise<string | undefined>}
     */
    async function holderSession(event, path) {
      const named = text(event?.session) ?? text(event?.holder?.session) ?? text(event?.to?.session)
      if (named !== undefined) return named
      try {
        const reply = await client.status({ path })
        const leases = Array.isArray(reply?.leases) ? reply.leases : []
        return text(leases[0]?.owner?.session)
      } catch {
        return undefined
      }
    }

    /** @param {any} event */
    async function onRequest(event) {
      const requestId = text(event?.requestId)
      const path = text(event?.path)
      if (requestId === undefined || path === undefined) return
      const session = await holderSession(event, path)
      if (session === undefined) return
      const agent = agentFor(session)
      // Cross-process or already gone: drop silently. The arbiter expires the
      // request and the requester is told; nothing here is asked to fix it.
      if (!agent) return
      // One delivery per request per process, however many mounts are alive.
      const noticed = noticedFor(agent)
      if (noticed.has(requestId)) return
      noticed.add(requestId)
      negotiation.openRequest(agent, requestId, { path, from: event?.from })
      registerReplyTool(agent)
      const from = event?.from ?? {}
      const label = text(from.label) ?? 'another session'
      const fromSession = text(from.session) ?? 'unknown'
      const expiresAt = typeof event?.expiresAt === 'number' ? event.expiresAt : now()
      const seconds = Math.max(0, Math.ceil((expiresAt - now()) / 1000))
      notify(agent, requestText({ requestId, short: shortName(path, cwdOf(agent)), label, fromSession, seconds }), agent?.status === 'idle')
    }

    /**
     * One negotiation outcome from the broker (D4).
     *
     * The event names the requester (`session`) and the path it asked about, and
     * that pair is the routing address: a request outlives the turn that made it,
     * while this mount's `issued` memo does not — a turn boundary clears it — so
     * `issued` only routes an older broker's event, which names no session. An
     * event that names neither is another process's outcome and is ignored here.
     * @param {any} event
     */
    function onSettled(event) {
      const requestId = text(event?.requestId)
      if (requestId === undefined) return
      const state = text(event?.state) ?? 'expired'
      const entry = issued.get(requestId)
      issued.delete(requestId)
      // The transfer made this session an owner by another route, so a later
      // release notice for the same path would wake it for nothing: the wait is
      // over because the goal was reached, not because a release happened. The
      // wait ends BEFORE the outcome is routed, so the cancellation can never be
      // lost to a cleared route.
      const session = text(event?.session) ?? entry?.session
      const path = text(event?.path) ?? entry?.path
      if (state === 'transferred' && session !== undefined && path !== undefined) {
        watches.settleSelf(session, path)
      }
      // No session and no route: the request was issued in another process.
      if (session === undefined || path === undefined) return
      const agent = agentFor(session)
      if (!agent) return
      // ONE delivery per request in this process, however many mounts hear this
      // event — including the mount whose `issued` entry routed it here.
      if (!claimSettledNotice(agent, requestId)) return
      notify(agent, settledText(state, requestId, shortName(path, cwdOf(agent))), agent?.status === 'idle')
    }

    /**
     * One release fact from the broker (D1/D2).
     *
     * Consumption happens inside the coordinator, before anything is scheduled:
     * the entry leaves the active map in `hit`, so a duplicate or repeated
     * observation of the same release finds nothing to consume and delivers
     * nothing. The fact carries no session, so every subscription of this client
     * for that path is consumed — the arbiter never chooses a winner.
     * @param {any} event
     */
    function onReleased(event) {
      const path = text(event?.path)
      if (path !== undefined) watches.consumePath(path)
    }

    /**
     * The connection that could have delivered a release is gone (D5).
     *
     * Every active subscription ends in `reset` — a terminal state that claims
     * nothing about ownership — and the coordinator's deferred notice tells each
     * live subscriber to re-check and re-subscribe, never that the path became
     * free.
     */
    function onConnectionReset() {
      // A reset also ends the broker incarnation that allocated the request ids
      // already answered in this process: the next one counts from its own zero.
      settledEpoch += 1
      if (disposed) return
      watches.resetAll()
    }

    /** @param {any} event */
    async function onClientEvent(event) {
      if (disposed || event === null || typeof event !== 'object') return
      try {
        if (event.event === 'request') await onRequest(event)
        else if (event.event === 'settled') onSettled(event)
        else if (event.event === 'released') onReleased(event)
      } catch {
        // A listener is a consumer; it must never break the transport.
      }
    }

    /**
     * The tools see the client through this narrow facade for one reason: the
     * requester of a transfer has to be remembered from the moment the request
     * is made, because a broker older than `settled.session` pushes the outcome
     * without naming it. The facade adds that routing memo and nothing else —
     * every call still ends in the arbiter.
     */
    const routedClient = Object.freeze({
      acquire: (/** @type {any} */ owner, /** @type {any} */ paths, /** @type {any} */ scope) => client.acquire(owner, paths, scope),
      release: (/** @type {any} */ owner, /** @type {any} */ paths) => client.release(owner, paths),
      hold: (/** @type {any} */ paths, /** @type {any} */ minutes, /** @type {any} */ owner) => client.hold(paths, minutes, owner),
      status: (/** @type {any} */ filter) => client.status(filter),
      request: (/** @type {any} */ op, /** @type {any} */ payload) => client.request(op, payload),
      reply: (/** @type {any} */ input) => client.reply(input),
      // Capability is a property of the CURRENT handshake. A client facade
      // without the query (an embedder, an older injection) advertises nothing,
      // so the watch tool fails explicitly instead of waiting for an event that
      // cannot arrive.
      supportsEvent: (/** @type {string} */ name) =>
        typeof client.supportsEvent === 'function' ? client.supportsEvent(name) === true : false,
      requestTransfer: async (/** @type {any} */ path, /** @type {any} */ from) => {
        const reply = await client.requestTransfer(path, from)
        const requestId = text(reply?.requestId)
        if (requestId !== undefined) issued.set(requestId, { session: text(from?.session) ?? '', path })
        return reply
      },
    })

    const definitions = createLeaseTools({
      client: routedClient,
      ownerOf,
      deliverNotice: (agent, text) => notify(agent, text, false),
      watchCoordinator: watches,
      mount: watchMount,
    })
    const replyDefinition = definitions.find((definition) => definition?.name === REPLY_TOOL)
    const staticDefinitions = definitions.filter((definition) => definition?.name !== REPLY_TOOL)

    for (const definition of staticDefinitions) {
      // A second mount on the same scope must not throw: the tool is already
      // there, provided by the sibling mount (D11 allows exactly that shape).
      try {
        if (typeof ctx.tools?.get === 'function' && ctx.tools.get(definition.name) !== undefined) continue
      } catch {
        // A registry probe must never abort the mount.
      }
      try {
        const dispose = ctx.tools?.register?.(definition)
        if (typeof dispose === 'function') disposers.push(dispose)
      } catch (error) {
        ctx.logger?.warn?.(`file-lease: tool ${String(definition?.name)} was not registered: ${messageOf(error)}`)
      }
    }

    // The turn boundary. `turn/end` is the host-level event this surface is
    // defined against; this runtime publishes the same boundary as the durable
    // `turn/end` session event, so both feed the ONE handler (release is
    // idempotent per protocol, so a host that emits both is harmless).
    const offTurnEnd = ctx.on?.('turn/end', (/** @type {any} */ payload) => {
      releaseOnTurnEnd(payload?.agent)
    })
    if (typeof offTurnEnd === 'function') disposers.push(offTurnEnd)

    const offSession = ctx.on?.('session/event', (/** @type {any} */ session, /** @type {any} */ event) => {
      if (event?.type !== 'turn/end') return
      const agent = agentFor(text(session?.id))
      if (agent === undefined) return
      releaseOnTurnEnd(agent)
    })
    if (typeof offSession === 'function') disposers.push(offSession)

    const offDisposed = ctx.on?.('agent/disposed', (/** @type {any} */ payload) => {
      releaseOnDisposed(payload?.agent)
    })
    if (typeof offDisposed === 'function') disposers.push(offDisposed)

    /** @type {() => void} */
    let offEvents = () => {}
    try {
      const off = client.onEvent((/** @type {any} */ event) => {
        void onClientEvent(event)
      })
      if (typeof off === 'function') offEvents = off
    } catch (error) {
      ctx.logger?.warn?.(`file-lease: negotiation events are unavailable: ${messageOf(error)}`)
    }

    // A vanished broker cannot announce anything, so the reset is a transport
    // lifecycle signal rather than a wire event (D5). A client without it simply
    // never reports resets — the other paths still work.
    /** @type {() => void} */
    let offReset = () => {}
    try {
      const off = typeof client.onReset === 'function' ? client.onReset(() => onConnectionReset()) : undefined
      if (typeof off === 'function') offReset = off
    } catch (error) {
      ctx.logger?.warn?.(`file-lease: transport resets are unavailable: ${messageOf(error)}`)
    }

    /**
     * The arbiter's health as the read-only surface reports it (D13): the client's
     * own connection state, never a fresh probe, so looking cannot change a
     * verdict. A client that cannot answer is `unavailable` — an unknown
     * connection must never be presented as healthy.
     * @returns {'ok' | 'degraded' | 'unavailable'}
     */
    function arbiterState() {
      try {
        const state = typeof client.connectionState === 'function' ? client.connectionState() : 'unavailable'
        return state === 'ok' || state === 'degraded' || state === 'unavailable' ? state : 'unavailable'
      } catch {
        return 'unavailable'
      }
    }

    // ---- The read-only ownership view (design D13) --------------------------
    //
    // The ONLY user-facing ownership read in the rebuild, and it reads. Nothing
    // in this handler acquires, releases, retains, negotiates or records
    // anything: no lease changes, no conversation entry, no audit row. Every
    // ownership state resolves by itself (turn end, expiry, negotiation; D10),
    // so a surface that could act would reintroduce exactly the "some state
    // needs a human" the redesign deletes.
    //
    // `connection` is a host-plane service, so the preset realm cannot hide it.
    // Its fetch routes are process-wide (D11), which is why a second mount's
    // identical registration is tolerated below and nothing else is.
    ctx.inject?.(['connection'], (/** @type {any} */ scope) => {
      const fetchRegistry = scope?.connection?.fetch
      if (!fetchRegistry?.register) return
      const reply = (/** @type {any} */ payload, /** @type {number} */ status = 200) =>
        new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
      /** @type {(() => void) | undefined} */
      let dispose
      try {
        dispose = fetchRegistry.register({
          path: VIEW_PATH,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: async (/** @type {any} */ request) => {
            let body
            try {
              body = await request.json()
            } catch {
              body = null
            }
            const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
            if (sessionId === '') {
              return reply({ ok: false, error: { code: 'weir-edit-lock/invalid', message: 'body needs { sessionId }' } }, 400)
            }
            const agent = agentFor(sessionId)
            const cwd = cwdOf(agent)
            // A session with no live agent is its own lineage (D9), and its
            // leases died with the process that held them (D10): the honest
            // answer is "nothing held", never an error to act on.
            const mineLineage = agent === undefined ? sessionId : ownerOf(agent).id
            /** @type {any[]} */
            let leases = []
            try {
              const snapshot = await client.status(cwd === undefined ? {} : { scope: cwd })
              leases = Array.isArray(snapshot?.leases) ? snapshot.leases : []
            } catch {
              // An unreadable arbiter IS the degraded state (D7): answer with the
              // same envelope so the panel reports it, and never claim "nothing
              // held" on the strength of a failed read.
              leases = []
            }
            return reply({ ok: true, value: buildLeaseView({ leases, mineLineage, cwd, arbiter: arbiterState(), now: now() }) })
          },
        })
      } catch (error) {
        // Duplicate-route tolerance (D11): the first mount in this process owns
        // this process-wide route, and the host refuses a later mount's
        // identical registration. Skipping ONLY that exact refusal keeps this
        // mount's inject callback intact instead of aborting it mid-mount, and
        // correctness never depends on mount order because the client and the
        // owner rule are process-wide too.
        if (!duplicateRouteRegistration(error)) throw error
        return
      }
      disposeView = () => {
        try {
          dispose?.()
        } catch {
          // Already released by the injection scope's own teardown.
        }
      }
      return disposeView
    })

    // Unmount: drop this mount's tools, its listeners, its event subscription and
    // its view route. The client and the daemon keep running (D11) — a sibling
    // mount, or the next mount of this row, owns the connection.
    return () => {
      if (disposed) return
      disposed = true
      try {
        offEvents()
      } catch {
        // Already gone.
      }
      try {
        offReset()
      } catch {
        // Already gone.
      }
      // This mount's references leave the shared coordinator. A wait another
      // mount still owns survives, and a pending notice transfers to a surviving
      // reference; the last mount's teardown clears everything that is left.
      watches.leave(watchMount)
      try {
        disposeView()
      } catch {
        // Already released by the injection scope's own teardown.
      }
      disposeView = () => {}
      for (const agent of [...replyAgents]) retireReplyTool(agent)
      replyAgents.clear()
      issued.clear()
      for (const dispose of disposers.splice(0)) {
        try {
          dispose()
        } catch {
          // Already disposed by the scope's own teardown.
        }
      }
    }
  }

  return { name: PLUGIN_NAME, inject: ['tools', 'agents'], apply }
}

/**
 * The default instance: same export shape as every other row in this bundle, so
 * `cordis.patch.yml` can mount the module directly.
 */
const { name, inject, apply } = createFileLeasePlugin()

export { name, inject, apply }
