// Weir notify: system-level notifications for session state changes — the
// agent needs the user (tool approval, a question, plan review), a turn
// failed or stopped, or a long turn finished. Mounted at PROFILE level (like
// weir-settings) so it covers every session, not only Weir-preset ones.
//
// Pure observer: it listens to the post-commit `session/event` feed and
// `agent/status`, never appends to a session (cold-read red line) and never
// steers/follows up. Delivery goes through the platform's stock notification
// command (./notifier.js); a delivery failure can never reach a turn.
// Plain ESM, ctx-only.
import { basename } from 'node:path'
import { isGenuineUserMessage, overlayConfig } from '../shared/runtime-messages.js'
import { liveProjection } from '../shared/session-state.js'
import { childIdForJob, collectChildren, isWeirPreset, presetOf, rootIdOf } from '../status/aggregator.js'
import { onSupervisionSettled, onWorktreeQuestionSettled, readStatusProbe } from '../status/bridge.js'
import { onTaskExecutionChanged } from '../status/task-events.js'
import { wireStatusEndpoints } from '../status/endpoint.js'
import { attentionOfToolCall, classifyTurnEnd, createCoalescer, DEFAULTS, isChildSession, isUserAbort } from './policy.js'
import { compose } from './messages.js'
import { createNotifier } from './notifier.js'
import { RENOTIFY, tagFor } from './tags.js'
import { createWebChannel } from './web-channel.js'
import { wireNotifyPermissions } from './permissions-admin.js'
import { TEST_NOTE } from './permissions.js'

const name = 'weir-notify'
const inject = []

/** The `notify` settings section: every key that is a switch must stay a real boolean. */
const SWITCHES = ['enabled', 'onComplete', 'onAttention', 'sound']
/** Allowed values of the foreground policy. */
const FOREGROUND_VALUES = ['skip', 'always']
/** Events older than this are replay, not news (a resumed session re-feeds history). */
const STALE_EVENT_MS = 60_000
/** Longest parent chain walked to find the session the user actually sees. */
const MAX_ANCESTORS = 8

/**
 * Platforms whose page can both DISPLAY a notification and REPORT whether it
 * appeared, so handing the note to the page first is sound there: macOS and
 * Linux. Windows is deliberately absent — the page's web `Notification` can
 * neither display nor report failure there. Electron only shows a toast for an
 * app that owns a Start Menu shortcut with an AppUserModelID and a
 * ToastActivatorCLSID (the DSH desktop bundle declares no app identity), so
 * Chromium drops it with nothing but a debug log; and in a secure context with
 * permission granted, Blink never fails the constructor and never fires
 * `error`. The page could therefore only answer `shown`/`pending`, both
 * terminal, which would suppress the fallback forever. So Windows goes
 * straight to the platform command, which uses a branded Windows AUMID
 * with the OS-registered PowerShell identity as a fallback.
 */
export const PAGE_DELIVERY_PLATFORMS = Object.freeze(['darwin', 'linux'])

/**
 * Whether the page leg can carry a delivery on this platform.
 *
 * @param {string} platform - a `process.platform` value
 * @returns {boolean}
 */
export function usesPageDelivery(platform) {
  return PAGE_DELIVERY_PLATFORMS.includes(platform)
}

/**
 * Resolve the effective options NOW (the settings service is live: a
 * volatile commit takes effect on the next event, no remount). Unusable
 * values fall back to the module defaults rather than throwing inside an
 * event listener.
 *
 * @param {any} ctx
 * @param {object} config
 */
function resolveOptions(ctx, config) {
  const merged = /** @type {Record<string, any>} */ (overlayConfig(ctx, 'notify', config, { defaults: DEFAULTS }))
  for (const key of SWITCHES) if (typeof merged[key] !== 'boolean') merged[key] = /** @type {Record<string, any>} */ (DEFAULTS)[key]
  for (const key of ['minTurnSeconds', 'settleMs', 'childSettleMs', 'coalesceMs']) {
    const value = merged[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) merged[key] = /** @type {Record<string, any>} */ (DEFAULTS)[key]
  }
  if (!FOREGROUND_VALUES.includes(merged.foreground)) merged.foreground = DEFAULTS.foreground
  return /** @type {typeof DEFAULTS} */ (merged)
}

/**
 * Wire the listeners. Split from `apply` so tests drive the logic with an
 * injected notifier, clock and timers.
 *
 * @param {any} ctx
 * @param {object} config
 * @param {object} deps
 * @param {{ send(note: { title: string, body: string, urgent: boolean }, options: { sound: boolean }): boolean }} deps.notifier
 * @param {{ send(note: any): unknown } | undefined} [deps.channel] - web delivery channel; absent = system command only
 * @param {() => number} [deps.now]
 * @param {(fn: () => void, ms: number) => unknown} [deps.setTimer]
 * @param {(handle: any) => void} [deps.clearTimer]
 * @returns {(() => void) & { getNotifyState: (id: string) => import('../status/aggregator.js').NotifyState | null }}
 */
export function wire(ctx, config, { notifier, channel, now = Date.now, setTimer, clearTimer }) {
  const startTimer =
    setTimer ??
    ((/** @type {() => void} */ fn, /** @type {number} */ ms) => {
      const handle = globalThis.setTimeout(fn, ms)
      // A pending notification must never keep the host process alive.
      ;/** @type {any} */ (handle)?.unref?.()
      return handle
    })
  const stopTimer = clearTimer ?? ((/** @type {any} */ handle) => globalThis.clearTimeout(handle))

  /** @type {Map<string, number>} sessionId → turn start time */
  const turnStart = new Map()
  /** @type {Map<string, unknown>} sessionId → pending settle timer */
  const pending = new Map()
  const episodes = new Map()
  const lastOutcomes = new Map()
  // Each prompt is owned by its originating session and correlation id, not
  // a single boolean that a different child's answer could clear.
  const prompts = new Map()
  const liveSession = id => ctx.get?.('sessions')?.get?.(id) ?? ctx.get?.('agents')?.get?.(id)?.session
  const weirRoot = session => !!session && isWeirPreset(presetOf(ctx, session)) &&
    (!isChildSession(session) || (session.header?.delegationDepth === 0 && session.header.origin !== 'subagent'))

  function getNotifyState(id) {
    const episode = episodes.get(id)
    const waitingUser = !!prompts.get(id)?.size
    const lastOutcome = lastOutcomes.get(id) ?? null
    if (!episode && !waitingUser && !lastOutcome) return null
    return {
      startedAt: episode?.startedAt ?? null, awaitingChildren: episode?.awaitingChildren ?? false,
      subagentIds: new Set([...episode?.subagentIds ?? [], ...episode?.pendingJobs ?? []]), waitingUser, lastOutcome, settling: pending.has(id),
    }
  }
  // The coalescing window is read once: it is a code-level knob, not a setting.
  const coalescer = createCoalescer(resolveOptions(ctx, config).coalesceMs, now)

  /** @param {string} sessionId */
  function cancelPending(sessionId) {
    const handle = pending.get(sessionId)
    if (handle === undefined) return
    stopTimer(handle)
    pending.delete(sessionId)
  }

  /**
   * The session the user actually sees: a delegated child's approval prompt
   * surfaces under its top-level ancestor.
   *
   * @param {any} session
   * @returns {any}
   */
  function rootOf(session) {
    if (weirRoot(session)) return session
    const sessions = ctx.get?.('sessions')
    let current = session
    for (let hop = 0; hop < MAX_ANCESTORS && isChildSession(current); hop++) {
      const parentId = current?.header?.parentSession
      const parent = typeof parentId === 'string' ? sessions?.get?.(parentId) : undefined
      if (!parent) break
      current = parent
    }
    return current
  }

  /** The session's title, else its workspace folder name. @param {any} session */
  function labelOf(session) {
    try {
      const title = liveProjection(ctx.get?.('sessionProjections'), session, 'title')
      if (typeof title === 'string' && title.trim().length > 0) return title
    } catch {
      // a title is decoration; fall through to the workspace name
    }
    const cwd = session?.header?.cwd
    return typeof cwd === 'string' && cwd.length > 0 ? basename(cwd) : ''
  }

  /** @param {any} session @param {import('./messages.js').NoteSpec} spec @param {boolean} [uniqueEpisode] */
  function deliver(session, spec, uniqueEpisode = false) {
    const options = resolveOptions(ctx, config)
    if (!options.enabled) return
    const root = rootOf(session)
    if (!uniqueEpisode && !coalescer.accept(`${root?.id ?? session?.id}:${spec.type}`)) return
    try {
      const note = compose(spec, labelOf(root))
      if (channel) {
        // Page first (DSH's own name); the channel falls back to the system command itself.
        channel.send({ ...note, tag: tagFor(root?.id ?? session?.id, spec.type), renotify: RENOTIFY, sound: options.sound, foreground: options.foreground })
      } else {
        notifier.send(note, { sound: options.sound })
      }
    } catch (/** @type {any} */ error) {
      ctx.logger?.warn?.(`notify: delivery failed: ${error?.message ?? error}`)
    }
  }

  function ensureEpisode(session, at) {
    let episode = episodes.get(session.id)
    if (!episode || episode.session !== session) {
      episode = { session, startedAt: at, awaitingChildren: false, subagentIds: new Set(), pendingJobs: new Set() }
      episodes.set(session.id, episode)
    }
    return episode
  }

  function clearSession(id) {
    cancelPending(id)
    episodes.delete(id)
    lastOutcomes.delete(id)
    prompts.delete(id)
  }

  function resumeEpisode(id) {
    cancelPending(id)
    const episode = episodes.get(id)
    if (episode) {
      episode.awaitingChildren = false
      episode.failure = null
      episode.held = false
    }
  }

  function prompt(session, kind, id, opening) {
    const root = rootOf(session)
    if (!weirRoot(root)) return
    const key = id && typeof id === 'object' ? id : `${session.id}:${kind}:${id ?? ''}`
    if (opening) {
      if (!prompts.has(root.id)) prompts.set(root.id, new Map())
      prompts.get(root.id).set(key, session.id)
      const episode = episodes.get(root.id)
      if (episode) episode.interactionAt = now()
    } else {
      prompts.get(root.id)?.delete(key)
      if (!prompts.get(root.id)?.size) prompts.delete(root.id)
      checkChildSettlement(root.id)
    }
  }

  function clearPrompts(session, kind) {
    const id = rootOf(session)?.id
    const open = prompts.get(id)
    if (!open) return
    for (const [key, owner] of open) if (owner === session.id && (!kind || typeof key === 'string' && key.startsWith(`${session.id}:${kind}:`))) open.delete(key)
    if (!open.size) prompts.delete(id)
  }

  function readActive(id, episode) {
    let active = 0
    for (const child of collectChildren(ctx, id)) {
      if (child.active) active++
      if (child.childId) {
        if (child.active || (child.jobId && episode.pendingJobs.has(child.jobId))) episode.subagentIds.add(child.childId)
        if (child.jobId) episode.pendingJobs.delete(child.jobId)
      } else if (child.jobId) episode.pendingJobs.add(child.jobId)
    }
    return active
  }

  // Resolve after all turn listeners, then again only on actual invalidation.
  // Keep the original error through backoff; a new turn retires it.
  function settleEpisode(session, episode, endedAt, fallback) {
    const id = session.id
    const options = resolveOptions(ctx, config)
    const handle = startTimer(() => {
      if (pending.get(id) !== handle || episodes.get(id) !== episode) return
      pending.delete(id)
      const agent = ctx.get?.('agents')?.get?.(id)
      if (agent?.session !== session || agent.status !== 'idle') return
      const target = { sessionId: id, session, agent }
      const task = readStatusProbe('todoDriver', target)
      const current = resolveOptions(ctx, config)
      const state = task?.state
      if (state === 'retrying') {
        episode.held = true
        return
      }
      if (episode.failure) {
        // A scheduled recovery may have been superseded or already delivered.
        if (state === 'paused' || state === 'revoked' || (state === 'stopped' && episode.failure.type === 'failed') ||
            (episode.held && state !== 'failed')) {
          lastOutcomes.delete(id)
          episodes.delete(id)
          return
        }
        episodes.delete(id)
        if (current.onAttention) deliver(session, episode.failure)
        return
      }
      if (state === 'blocked' || state === 'stalled') {
        episodes.delete(id)
        const recentPrompt = episode.interactionAt != null && now() - episode.interactionAt <= current.coalesceMs
        if (current.onAttention && !recentPrompt && !prompts.get(id)?.size) deliver(session, { type: 'stopped' })
        return
      }
      if (state === 'paused' || state === 'revoked' || state === 'stopped' || state === 'failed') {
        episodes.delete(id)
        return
      }
      if (readActive(id, episode) || prompts.get(id)?.size) {
        episode.awaitingChildren = true
        return
      }
      episode.awaitingChildren = false
      if (!task || task.unresolved || !['idle', 'done', 'disabled'].includes(task.state)) {
        episode.held = true
        return
      }
      // A handoff can outlive the quiet window even without a task plan.
      const compaction = readStatusProbe('contextGuard', target)?.compactionState
      if (compaction === 'pending' || compaction === 'blocked') return
      episodes.delete(id)
      const durationMs = Math.max(0, (fallback ? now() : endedAt) - episode.startedAt)
      if (!current.onComplete || durationMs < current.minTurnSeconds * 1000) return
      deliver(session, { type: 'completed', durationMs, subagentCount: episode.subagentIds.size + episode.pendingJobs.size }, true)
    }, fallback ? options.childSettleMs : options.settleMs)
    pending.set(id, handle)
  }

  const offTask = onTaskExecutionChanged(agent => {
    const id = agent?.session?.id
    const episode = episodes.get(id)
    if (!episode?.held || pending.has(id) || agent.session !== episode.session || ctx.get?.('agents')?.get?.(id) !== agent) return
    settleEpisode(agent.session, episode, now(), false)
  })

  function checkChildSettlement(id) {
    const episode = episodes.get(id)
    if (!episode?.awaitingChildren || pending.has(id) || prompts.get(id)?.size) return
    const session = liveSession(id)
    if (!session || ctx.get?.('agents')?.get?.(id)?.status === 'running' || readActive(id, episode)) return
    settleEpisode(session, episode, now(), true)
  }

  function childStatus(agent, status) {
    const session = agent?.session
    if (!session) return
    const id = rootIdOf(ctx, session)
    const episode = episodes.get(id)
    if (!episode) return
    if (status === 'running') {
      episode.subagentIds.add(agent.id)
      if (episode.awaitingChildren) cancelPending(id)
    } else if (status === 'idle') checkChildSettlement(id)
  }
  /** Hold a finished turn briefly: the agent running again retracts it. @param {any} session @param {import('./messages.js').NoteSpec} spec */
  function settle(session, spec) {
    cancelPending(session.id)
    const { settleMs } = resolveOptions(ctx, config)
    pending.set(
      session.id,
      startTimer(() => {
        pending.delete(session.id)
        deliver(session, spec)
      }, settleMs),
    )
  }

  /** @param {any} session @param {any} event */
  function onTurnEnd(session, event) {
    const started = turnStart.get(session.id)
    turnStart.delete(session.id)
    const reason = event.data?.reason
    const outcome = classifyTurnEnd(reason)
    if (weirRoot(session)) {
      if (isUserAbort(reason)) { clearSession(session.id); return }
      if (outcome.kind === 'none') return
      cancelPending(session.id)
      lastOutcomes.set(session.id, outcome.kind)
      const episode = ensureEpisode(session, started ?? event.time ?? now())
      episode.awaitingChildren = false
      episode.held = false
      episode.failure = null
      if (outcome.kind === 'completed') {
        if (readActive(session.id, episode) || prompts.get(session.id)?.size) episode.awaitingChildren = true
        else settleEpisode(session, episode, event.time ?? now(), false)
      } else {
        episode.failure = { type: outcome.kind, detail: outcome.detail }
        settleEpisode(session, episode, event.time ?? now(), false)
      }
      return
    }
    if (outcome.kind === 'none' || isChildSession(session)) return
    const options = resolveOptions(ctx, config)
    if (!options.enabled) return
    if (outcome.kind === 'completed') {
      if (!options.onComplete) return
      const durationMs = started === undefined ? undefined : (event.time ?? now()) - started
      if (durationMs !== undefined && durationMs < options.minTurnSeconds * 1000) return
      settle(session, { type: 'completed', ...(durationMs === undefined ? {} : { durationMs }) })
      return
    }
    if (!options.onAttention) return
    settle(session, { type: outcome.kind, ...(outcome.detail === undefined ? {} : { detail: outcome.detail }) })
  }

  const offEvent = ctx.on('session/event', (/** @type {any} */ session, /** @type {any} */ event) => {
    try {
      if (typeof event?.time === 'number' && now() - event.time > STALE_EVENT_MS) return
      switch (event?.type) {
        case 'user/message':
          if (isGenuineUserMessage(event) && weirRoot(session)) {
            episodes.delete(session.id)
            ensureEpisode(session, event.time ?? now())
            resumeEpisode(session.id)
            lastOutcomes.delete(session.id)
            clearPrompts(session)
          }
          return
        case 'turn/start':
          turnStart.set(session.id, event.time ?? now())
          resumeEpisode(session.id)
          if (weirRoot(session)) {
            ensureEpisode(session, event.time ?? now())
            lastOutcomes.delete(session.id)
          }
          return
        case 'turn/end':
          clearPrompts(session, 'tool')
          clearPrompts(session, 'approval')
          onTurnEnd(session, event)
          if (isChildSession(session)) checkChildSettlement(rootIdOf(ctx, session))
          return
        case 'approval/asked': {
          prompt(session, 'approval', event.data?.id, true)
          if (!resolveOptions(ctx, config).onAttention) return
          deliver(session, { type: 'approval', ...(typeof event.data?.toolName === 'string' ? { toolName: event.data.toolName } : {}) })
          return
        }
        case 'approval/decided':
          prompt(session, 'approval', event.data?.id, false)
          return
        case 'tool/result':
          prompt(session, 'tool', event.data?.callId ?? event.data?.message?.toolCallId, false)
          return
        case 'tool/call': {
          const attention = attentionOfToolCall(String(event.data?.name ?? ''), String(event.data?.arguments ?? ''))
          // A delegated child cannot open a human interaction; only the top-level session asks.
          if (!attention || isChildSession(session) && !weirRoot(session)) return
          prompt(session, 'tool', event.data?.callId, true)
          if (!resolveOptions(ctx, config).onAttention) return
          deliver(session, attention.kind === 'plan' ? { type: 'plan' } : { type: 'question', ...(attention.question === undefined ? {} : { question: attention.question }) })
          return
        }
      }
    } catch (/** @type {any} */ error) {
      // A listener must never throw into the session's event dispatch.
      ctx.logger?.warn?.(`notify: event handling failed: ${error?.message ?? error}`)
    }
  })

  // Auto-continuation (a woken job, a todo steer, a goal round) starts the
  // agent again right after a turn ended: the held "finished" note is stale.
  const offStatus = ctx.on('agent/status', (/** @type {any} */ payload) => {
    const { agent, status } = payload ?? {}
    if (!agent?.id) return
    if (status === 'running') resumeEpisode(agent.id)
    if (isChildSession(agent.session) && rootIdOf(ctx, agent.session) !== agent.id) childStatus(agent, status)
    else if (status === 'idle') checkChildSettlement(agent.id)
  })
  const offAgentDisposed = ctx.on('agent/disposed', ({ agent }) => {
    if (!agent?.session) return
    clearPrompts(agent.session)
    if (episodes.get(agent.id)?.session === agent.session) clearSession(agent.id)
    if (isChildSession(agent.session)) childStatus(agent, 'idle')
  })
  const offSubagentStart = ctx.on('subagent/start', ({ id, parentSessionId }) => {
    const parent = liveSession(parentSessionId)
    const rootId = parent ? rootIdOf(ctx, parent) : parentSessionId
    episodes.get(rootId)?.subagentIds.add(id)
  })
  const offJobs = ctx.get?.('jobs')?.events?.subscribe?.({ owners: 'all' }, event => {
    const job = event.job
    if (job?.kind !== 'subagent' || !job.owner) return
    const episode = episodes.get(job.owner)
    if (!episode) return
    if (event.type === 'registered') {
      episode.pendingJobs.add(job.id)
      if (episode.awaitingChildren) cancelPending(job.owner)
    }
    if (event.type === 'settled') {
      const childId = childIdForJob(ctx, job.owner, job)
      if (childId) { episode.pendingJobs.delete(job.id); episode.subagentIds.add(childId) }
      checkChildSettlement(job.owner)
    }
  })
  const offSupervision = onSupervisionSettled((id, childId) => {
    const episode = episodes.get(id)
    if (episode?.awaitingChildren) episode.subagentIds.add(childId)
    checkChildSettlement(id)
  })
  const offDisposed = ctx.on('session/disposed', (/** @type {any} */ session) => {
    if (!session?.id) return
    clearPrompts(session)
    clearSession(session.id)
    turnStart.delete(session.id)
  })

  // Worktree decision cards bypass the tool layer: the lane service calls the
  // userQuestions service directly, so no whitelisted tool/call event ever
  // fires for them. The worktree plugin side-emits this cordis event instead
  // (merge-approval and abandon-confirmation cards only; the cleanup card is
  // deliberately silent — it follows the approval the user just answered).
  const offWorktreeQuestion = ctx.on('worktree/question', (/** @type {any} */ session, /** @type {any} */ payload) => {
    try {
      prompt(session, 'worktree', payload, true)
      if (!resolveOptions(ctx, config).onAttention) return
      deliver(session, { type: 'question', ...(typeof payload?.question === 'string' && payload.question.trim() ? { question: payload.question.trim() } : {}) })
    } catch (/** @type {any} */ error) {
      // Same discipline as the session/event listener: never throw into the
      // event dispatch.
      ctx.logger?.warn?.(`notify: worktree question handling failed: ${error?.message ?? error}`)
    }
  })

  const offWorktreeSettled = onWorktreeQuestionSettled((id, payload) => {
    const session = liveSession(id)
    if (session) prompt(session, 'worktree', payload, false)
  })
  return Object.assign(() => {
    for (const off of [offEvent, offStatus, offDisposed, offWorktreeQuestion, offWorktreeSettled, offAgentDisposed, offSubagentStart, offJobs, offSupervision, offTask]) if (typeof off === 'function') off()
    for (const handle of pending.values()) stopTimer(handle)
    pending.clear()
    turnStart.clear()
    episodes.clear()
    lastOutcomes.clear()
    prompts.clear()
    coalescer.clear()
  }, { getNotifyState })
}

/**
 * @param {any} ctx
 * @param {object} [config]
 * @param {{ platform?: string }} [options] - test seam; cordis calls (ctx, config) only
 */
const apply = (ctx, config = {}, { platform = process.platform } = {}) => {
  const notifier = createNotifier({ platform, logger: ctx.logger })
  if (!notifier.supported) ctx.logger?.warn?.(`notify: system notifications are not supported on platform "${platform}"`)
  // The page delivers (as DeepSeek Harness) where it can also confirm; on the
  // other platforms the system command is the only leg (PAGE_DELIVERY_PLATFORMS).
  const channel = usesPageDelivery(platform)
    ? createWebChannel({ fallback: (note, options) => notifier.send(note, options), logger: ctx.logger })
    : undefined
  const offWire = wire(ctx, config, { notifier, channel })
  const offStatusEndpoints = wireStatusEndpoints(ctx, { notifyState: offWire.getNotifyState })
  // Page endpoints (pull/ack) and the macOS permission panel's endpoints. They
  // register from this row, whose `./notify` subpath already exists, so no new
  // package subpath is needed (S19); services come through ctx.inject (S20).
  const offEndpoints = wireNotifyPermissions(ctx, {
    platform,
    channel,
    // The permission panel's test goes through whichever path the platform
    // uses, and shows even with the window in front (the user is looking at
    // the settings page).
    sendTest: () =>
      channel
        ? channel.send({ ...TEST_NOTE, tag: tagFor('test', 'test'), renotify: RENOTIFY, sound: true, foreground: 'always' })
        : notifier.send(TEST_NOTE, { sound: true }),
  })
  return () => {
    const drained = notifier.drainAndClose()
    channel?.close()
    offWire()
    offEndpoints()
    offStatusEndpoints()
    return drained
  }
}

export { name, inject, apply }
