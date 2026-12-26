// Weir session blackboard composition: the five model tools, the
// weirBlackboard service surface, the settings-driven write-token TTL, the
// agent contracts (orchestrator retrieval section and the child write
// contract, both registered here), subscription delivery, the remote-service
// bridge feed, and the lifecycle hooks — an agent's
// termination releases volatile authority; durable entries live beside the
// root Session log. Never append custom Session events (S13).
//
// The kernel instance is shared module-level (the capability-bridge pattern):
// a preset switch remounts the row but must not lose a conversation's board.
// Release events are emitted as cordis events (audit-channel shape, NO disk
// mirror) and delivered to the subscribed agents through the safe in-session
// push in ./notify.js.
//
// The module-level remote bridge (./remote.js) is fed with this mount's
// kernel + board resolution + TTL so the host-layer typert remote row can
// serve the future side panel against the same arbitration kernel.

import { runtimeBlackboard, createRuntimeMount, installForkProvenance } from './durable.js'
import { ENTRY_TYPES, KEY_PATTERN, KEY_RULE, PROMOTION_DESTINATIONS, SUMMARY_RULE } from './kernel.js'
import { BLACKBOARD_READONLY_CONTRACT, BLACKBOARD_RETRIEVAL_SECTION, BLACKBOARD_SECTION_NAME, BLACKBOARD_SECTION_ORDER_OFFSET, BLACKBOARD_VARIABLE_NAME, BLACKBOARD_WORKER_SECTION_NAME, BLACKBOARD_WORKER_SECTION_ORDER, BLACKBOARD_WORKER_VARIABLE_NAME, BLACKBOARD_WRITE_CONTRACT } from './contracts.js'
import { createReleaseNotifier } from './notify.js'
import { createPromotionRequester } from './promote.js'
import { feedBlackboardRemoteBridge } from './remote.js'
import { DOCTRINE_SECTION_ORDER } from '../core/doctrine.js'
import { AUDIT_TYPES } from '../shared/audit.js'
import { isDelegatedChild } from '../shared/child-scope.js'
import { includeConditionalTools } from '../shared/conditional-tools.js'
import { isRecord } from '../shared/tool-arguments.js'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { trusted, decodeRecord } from './storage.js'
import { registerStatusProbe } from '../status/bridge.js'

const name = 'weir-blackboard'
const inject = ['tools', 'systemPrompt']

/** Product default of the write-token TTL, mirrored by the settings tree. */
export const DEFAULT_WRITE_TOKEN_TTL_MINUTES = 60

/** Longest parent chain walked to find the conversation's root session. */
const MAX_ANCESTORS = 8

/**
 * Resolve the write-token TTL from the `blackboard` settings section. Unset
 * falls back to the product default; a present but unusable value throws
 * with the flat settings key named (never silently clamped — the TTL is how
 * long other agents stay blocked from a key).
 * @param {unknown} section
 * @returns {number} TTL in minutes
 */
export function resolveWriteTokenTtlMinutes(section) {
  const value = section && typeof section === 'object' ? /** @type {{ writeTokenTtlMinutes?: unknown }} */ (section).writeTokenTtlMinutes : undefined
  if (value === undefined) return DEFAULT_WRITE_TOKEN_TTL_MINUTES
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  throw new Error('weir-settings: blackboardWriteTokenTtlMinutes must be a positive number')
}

/**
 * The six entryType discriminators, one disjoint line each (D4). Written once
 * so the tool descriptions cannot drift apart.
 */
const ENTRY_TYPE_LINES = Object.freeze([
  'map = where something lives (module/package → responsibility, layout rationale, entry points)',
  'contract = what holds (verified hard constraints and invariants, with version stamps and evidence)',
  'deadend = what does not work (rejected plausible approaches — the costliest class to rediscover)',
  'wiring = hidden cross-file coupling (changing A requires touching B)',
  'recipe = how to do something (expensive multi-step procedures)',
  'why = why it was built this way (rationale not recoverable from code)',
])
const DISCRIMINATORS = ENTRY_TYPE_LINES.join('; ')

const SEARCH_BEFORE_CREATE = 'Search before create: run blackboard_list first and reuse or extend a nearby existing key instead of minting a duplicate; similar existing keys are reported as a hint.'

/** The one-shot token contract, shared by apply/write/delete descriptions. */
const ONE_SHOT = 'The authority is one-shot: every successful blackboard_write or blackboard_delete consumes the token, so re-apply before each mutation.'

/** @param {any} agent */
function isRootPromotionTarget(agent) {
  return typeof agent?.id === 'string' && agent.id.length > 0
    && !isDelegatedChild({ agent }) && agent.session?.header?.origin !== 'subagent'
}

/**
 * @param {any} ctx
 * @param {any} service
 * @param {Set<string>} promotionArmed
 * @returns {unknown[]} the registration results (kept for the mount's lifetime)
 */
function registerTools(ctx, service, promotionArmed) {
  const text = (/** @type {string} */ value) => ({ schema: { type: 'object' }, render: (/** @type {any} */ _args, /** @type {any} */ result) => [{ type: 'text', text: result[value] }] })
  const keySchema = { type: 'string', pattern: KEY_PATTERN.source, description: KEY_RULE }
  const enumSchema = { type: 'string', enum: [...ENTRY_TYPES] }
  function checkArgs(verb, args) {
    const issues = []
    if (!isRecord(args)) {
      issues.push('arguments: supply a JSON object.')
    } else if (verb === 'LIST') {
      if (args.query !== undefined && typeof args.query !== 'string') issues.push('query: supply a string or omit it.')
      if (args.entryType !== undefined && !ENTRY_TYPES.includes(args.entryType)) issues.push(`entryType must be one of: ${ENTRY_TYPES.join(', ')}.`)
    } else if (verb !== 'READ' && verb !== 'WRITE') {
      if (typeof args.key !== 'string' || !KEY_PATTERN.test(args.key)) issues.push(`key: ${KEY_RULE}`)
      if (verb === 'MARK_PROMOTED' && !PROMOTION_DESTINATIONS.includes(args.destination)) issues.push(`destination must be one of: ${PROMOTION_DESTINATIONS.join(', ')}.`)
    }
    if (issues.length) throw new Error(`BLACKBOARD_${verb}_INVALID_ARGUMENTS: ${issues.join(' ')} No board changes, reads or token operations.`)
  }
  return [
    ctx.tools.register({
      name: 'blackboard_list',
      description: `List this conversation's blackboard entries as key + entryType + summary aggregates with read/subscribe usage counts. List NEVER returns entry content — list first to narrow the scope, then blackboard_read the full content by key. entryType discriminators (closed set): ${DISCRIMINATORS}.`,
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional whitespace-separated terms; empty means no keyword filter. Every term must match somewhere in the key or summary, ignoring case.' },
          entryType: { ...enumSchema, description: 'Optional exact type filter from the closed entryType set.' },
        },
        required: [],
      },
      output: text('message'),
      async execute(/** @type {any} */ args, /** @type {any} */ exec) {
        checkArgs('LIST', args)
        const query = args.query?.trim() ?? ''
        const entryType = args?.entryType
        const { entries, total } = await service.list(exec, { query, entryType })
        if (total === 0) return { entries, message: 'The board is empty.' }
        if (entries.length === 0) {
          const filters = [query && `query=${JSON.stringify(query)}`, entryType && `entryType=${JSON.stringify(entryType)}`].filter(Boolean).join(', ')
          return { entries, message: `No blackboard entries matched (${filters}); the board has ${total} ${total === 1 ? 'entry' : 'entries'}. Try a broader query or call blackboard_list without filters.` }
        }
        const lines = entries.map((/** @type {any} */ row) => {
          const promoted = row.promoted ? ` [promoted -> ${row.promoted.destination}]` : ''
          const supersededBy = row.supersededBy?.length ? ` [superseded by: ${row.supersededBy.join(', ')}]` : ''
          const supersedes = row.supersedes?.length ? ` [supersedes: ${row.supersedes.join(', ')}]` : ''
          return `- ${row.key} (${row.entryType}) reads=${row.readCount} subs=${row.subscribeCount}${promoted}${supersededBy}${supersedes} | ${row.summary}`
        })
        if ((query || entryType) && entries.length < total) lines.push(`Showing ${entries.length} of ${total} entries.`)
        return { entries, message: lines.join('\n') }
      },
    }),
    ctx.tools.register({
      name: 'blackboard_read',
      description: 'Read the full content of blackboard entries by key, in one batch. Each existing entry increments its read count. Unknown keys are reported as missing. Content is only obtainable here — blackboard_list never carries it.',
      parameters: {
        type: 'object',
        properties: {
          keys: { type: 'array', minItems: 1, items: keySchema, description: 'One or more keys to read; full content is returned per existing key.' },
        },
        required: ['keys'],
      },
      output: text('message'),
      async execute(/** @type {any} */ args, /** @type {any} */ exec) {
        checkArgs('READ', args)
        const result = await service.read(exec, args?.keys)
        const blocks = result.found.map((/** @type {any} */ entry) => {
          const promoted = entry.promoted ? `\nPromoted: ${entry.promoted.destination}` : ''
          const supersededBy = entry.supersededBy?.length ? `\nNote: superseded by ${entry.supersededBy.join(', ')}.` : ''
          const supersedes = entry.supersedes?.length ? `\nSupersedes: ${entry.supersedes.join(', ')}` : ''
          return `## ${entry.key} [${entry.entryType}]${promoted}\nSummary: ${entry.summary}${supersededBy}${supersedes}\n\nContent:\n${entry.content}`
        })
        if (result.missing.length > 0) blocks.push(`Missing keys (not on the board): ${result.missing.join(', ')}`)
        return { ...result, message: blocks.length ? blocks.join('\n\n') : 'The board is empty.' }
      },
    }),
    ctx.tools.register({
      name: 'blackboard_apply',
      description: `Acquire the one-shot write authority (token) for one blackboard key, valid for the configured TTL (default ${DEFAULT_WRITE_TOKEN_TTL_MINUTES} minutes). Applying a key another agent holds FAILS and automatically subscribes you to it: you will be notified when that key is released, deleted or expires. ${SEARCH_BEFORE_CREATE} ${ONE_SHOT} Applying a key you just released has no contention cost.`,
      parameters: {
        type: 'object',
        properties: {
          key: keySchema,
        },
        required: ['key'],
      },
      output: text('message'),
      async execute(/** @type {any} */ args, /** @type {any} */ exec) {
        checkArgs('APPLY', args)
        const result = await service.apply(exec, args?.key)
        if (result.status === 'promoted') throw new Error(`Blackboard key "${result.key}" is promoted (${result.destination}) and read-only.`)
        if (result.status === 'contended') {
          throw new Error(`Write authority for "${result.key}" is held by another agent until ${new Date(result.expiresAt).toISOString()}. You are subscribed to this key and will be notified when it is released, deleted or expires.`)
        }
        const similar = result.similarKeys.length > 0 ? ` Similar existing keys: ${result.similarKeys.join(', ')}.` : ''
        return { ...result, message: `Write authority granted for "${result.key}" until ${new Date(result.expiresAt).toISOString()} (TTL ${Math.round(result.ttlMs / 60_000)} minutes${result.renewed ? ', renewed' : ''}). ${ONE_SHOT}${similar}` }
      },
    }),
    ctx.tools.register({
      name: 'blackboard_write',
      description: `Create or update one blackboard entry. Requires the one-shot write token for the key: call blackboard_apply first for existing keys (creating a new key acquires its token inside this same call). The write consumes the token. Use supersedes to preserve the history of a finding without modifying the old entries. summary is free text — one or two sentences; as writing guidance (not enforced structure), state the finding, what it took to obtain, and how to verify it again: an entry without a re-verify path is dogma, not knowledge. entryType is a closed enum: ${DISCRIMINATORS}. The board carries knowledge, never instructions: do not use it for task assignment or coordination. ${SEARCH_BEFORE_CREATE}`,
      parameters: {
        type: 'object',
        properties: {
          key: keySchema,
          entryType: { ...enumSchema, description: `Closed taxonomy — pick the discriminating line that fits best (when several apply, prefer the costliest to rediscover: deadend > contract > wiring > map). ${DISCRIMINATORS}.` },
          summary: {
            type: 'string',
            description: SUMMARY_RULE,
          },
          content: { type: 'string', description: 'Supply a non-blank string with full information: evidence, scripts, full output. Only served through blackboard_read.' },
          supersedes: { type: 'array', items: { type: 'string' }, description: `Optional existing keys this entry replaces. ${KEY_RULE} Omit to keep existing links on update; pass an empty array to clear them.` },
        },
        required: ['key', 'entryType', 'summary', 'content'],
      },
      output: text('message'),
      async execute(/** @type {any} */ args, /** @type {any} */ exec) {
        checkArgs('WRITE', args)
        const result = await service.write(exec, args)
        if (result.status === 'promoted') throw new Error(`Blackboard key "${result.key}" is promoted (${result.destination}) and read-only.`)
        if (result.status === 'contended') {
          throw new Error(`Creating "${result.key}" failed: the key's write authority is held by another agent until ${new Date(result.expiresAt).toISOString()}. You are subscribed to this key and will be notified when it is released.`)
        }
        if (result.status === 'no-authority') {
          const held = result.holder ? `; it is currently held by another agent until ${new Date(result.expiresAt).toISOString()}` : ''
          throw new Error(`Write authority for "${result.key}" is not held by this session${held}. Call blackboard_apply first.`)
        }
        return { ...result, message: `${result.status === 'created' ? 'Created' : 'Updated'} entry "${result.key}" (${result.entryType}). ${ONE_SHOT}` }
      },
    }),
    ctx.tools.register({
      name: 'blackboard_delete',
      description: `Delete one blackboard entry. Requires the one-shot write token for the key (blackboard_apply); the delete consumes the token and notifies subscribers that the key is gone.`,
      parameters: {
        type: 'object',
        properties: {
          key: keySchema,
        },
        required: ['key'],
      },
      output: text('message'),
      async execute(/** @type {any} */ args, /** @type {any} */ exec) {
        checkArgs('DELETE', args)
        const result = await service.deleteKey(exec, args?.key)
        if (result.status === 'promoted') throw new Error(`Blackboard key "${result.key}" is promoted (${result.destination}) and read-only.`)
        if (result.status === 'missing') throw new Error(`Blackboard key "${result.key}" does not exist.`)
        if (result.status === 'no-authority') {
          const held = result.holder ? `; it is currently held by another agent until ${new Date(result.expiresAt).toISOString()}` : ''
          throw new Error(`Write authority for "${result.key}" is not held by this session${held}. Call blackboard_apply first.`)
        }
        return { ...result, message: `Deleted entry "${result.key}". ${ONE_SHOT}` }
      },
    }),

    includeConditionalTools(ctx, [{
      name: 'blackboard_mark_promoted',
      description: `Mark one blackboard entry as promoted to a durable document after the user adjudicated its promotion. The entry becomes read-only: blackboard_apply, blackboard_write and blackboard_delete refuse it with an explicit promoted error, while its content and read/subscribe counts keep serving the session. destination is a closed enum: docs/spikes.md = verified runtime hard contracts; runtime-map = where-things-live layout knowledge; agents-pointer = a one-line pointer into AGENTS.md's knowledge map. Discarded entries are NOT marked. Only the conversation's main agent may mark (promotion decisions are adjudicated by the user, never by delegated children).`,
      parameters: {
        type: 'object',
        properties: {
          key: keySchema,
          destination: { type: 'string', enum: [...PROMOTION_DESTINATIONS], description: 'The durable document the entry landed in, from the closed destination set.' },
        },
        required: ['key', 'destination'],
      },
      output: text('message'),
      async execute(/** @type {any} */ args, /** @type {any} */ exec) {
        if (!isRootPromotionTarget(exec?.agent)) throw new Error('blackboard_mark_promoted is reserved for the conversation main agent: promotion is adjudicated by the user, not by delegated children')
        if (!promotionArmed.has(exec.agent.id)) throw new Error('blackboard_mark_promoted requires the user to request a promotion evaluation for this session')
        checkArgs('MARK_PROMOTED', args)
        const result = await service.markPromoted(exec, { key: args?.key, destination: args?.destination })
        if (result.status === 'missing') throw new Error(`Blackboard key "${result.key}" does not exist.`)
        if (result.status === 'already-promoted') {
          return { ...result, message: `Entry "${result.key}" was already promoted to ${result.destination} (marked at ${new Date(result.promotedAt).toISOString()}).` }
        }
        return { ...result, message: `Marked entry "${result.key}" promoted to ${result.destination}. The entry is now read-only on the board.` }
      },
    }], (agent) => isRootPromotionTarget(agent) && promotionArmed.has(agent.id)).dispose,
  ]
}

/** Composition dependencies, not persisted settings. @param {{ kernel?: () => any, resolveTtl?: typeof resolveWriteTokenTtlMinutes }} [dependencies] */
export function createBlackboardPlugin({ kernel, resolveTtl = resolveWriteTokenTtlMinutes } = {}) {
  return (ctx, _config = {}) => {
    const runtime = kernel ? null : runtimeBlackboard(ctx)
    const kernelInstance = kernel ? kernel() : runtime.kernel
    const promotionArmed = runtime?.promotionArmed ?? new Set()
    const lifecycle = runtime ? createRuntimeMount(ctx, runtime) : null
    // Fork provenance capture: the host records no source on an ordinary fork,
    // so the fork call itself is intercepted (see installForkProvenance). A
    // composition without the Session Controller installs nothing.
    const disposeForkProvenance = runtime ? installForkProvenance(ctx, runtime) : () => {}

    // Release delivery (design D3): every release with waiters becomes (a) a
    // cordis event in the audit-channel shape (no disk mirror, no session
    // write) and (b) an in-session push to each subscriber — timer-deferred,
    // steer while busy, followup when idle, producer-tagged, bounded retry
    // (./notify.js). A delivery failure must never break arbitration.
    // A subscribed child between turns has no live agent AND no live session
    // registry entry (the runtime drops both at the turn boundary), so the
    // parent lookup falls back to the durable session header via sessionQuery
    // (the same seam the supervision rebuild uses).
    const parentOf = async (childId) => {
      try {
        const live = ctx.get?.('sessions')?.get?.(childId)
        if (typeof live?.header?.parentSession === 'string' && live.header.parentSession.length > 0) return live.header.parentSession
      } catch { /* fall through to the durable lookup */ }
      try {
        // readSession returns { session, events } — the session record IS the
        // durable header (id, parentSession, delegationDepth, ...).
        const read = await ctx.get?.('sessionQuery')?.readSession?.(childId)
        if (typeof read?.session?.parentSession === 'string' && read.session.parentSession.length > 0) return read.session.parentSession
      } catch { /* an unreadable child log yields no parent */ }
      return undefined
    }
    const notifyRelease = createReleaseNotifier({
      agents: () => ctx.get?.('agents'),
      parentOf,
      subagents: () => ctx.get?.('subagents'),
      logger: ctx.logger,
    })
    const offRelease = kernelInstance.onRelease(event => {
      try {
        ctx.emit(`weir/${AUDIT_TYPES.blackboard}/released`, {
          time: Date.now(),
          session: event.boardId,
          type: 'weir/blackboard/released',
          data: { key: event.key, holder: event.holder, reason: event.reason, subscriberIds: event.subscriberIds },
        })
      } catch { /* emission must never break arbitration */ }
      try {
        notifyRelease(event)
      } catch { /* delivery must never break arbitration */ }
    })
    try { ctx.effect?.(() => offRelease, 'weir-blackboard-release') } catch { /* best-effort lifecycle tie */ }

    // Agent contracts (design D7): the orchestrator retrieval section renders
    // for main agents only; the child write contract renders as its own
    // worker section for delegated children whose effective tool catalog
    // actually keeps the blackboard tools. Static bare variable references —
    // the audience decision rides the variable providers DSH calls at every
    // prompt assembly (the doctrine pattern).
    const disposeRetrievalSection = ctx.systemPrompt.section({
      name: BLACKBOARD_SECTION_NAME,
      order: DOCTRINE_SECTION_ORDER + BLACKBOARD_SECTION_ORDER_OFFSET,
      text: `{{${BLACKBOARD_VARIABLE_NAME}}}`,
    })
    const disposeRetrievalVariable = ctx.systemPrompt.variable(BLACKBOARD_VARIABLE_NAME, (context) =>
      isDelegatedChild(context) ? '' : BLACKBOARD_RETRIEVAL_SECTION,
    )
    const disposeWorkerSection = ctx.systemPrompt.section({
      name: BLACKBOARD_WORKER_SECTION_NAME,
      order: BLACKBOARD_WORKER_SECTION_ORDER,
      text: `{{${BLACKBOARD_WORKER_VARIABLE_NAME}}}`,
    })
    // Only describe capabilities the delegated child's tool view admits.
    const disposeWorkerVariable = ctx.systemPrompt.variable(BLACKBOARD_WORKER_VARIABLE_NAME, (context) => {
      if (!isDelegatedChild(context)) return ''
      const tools = ctx.tools
      const hasTool = name => tools?.get
        ? tools.get(name, context.agent)
        : tools?.view?.(context.agent)?.visible?.has?.(name)
      if (hasTool('blackboard_write')) return BLACKBOARD_WRITE_CONTRACT
      if (hasTool('blackboard_read')) return BLACKBOARD_READONLY_CONTRACT
      return ''
    })

    // The TTL is read live per apply: a volatile settings commit takes effect
    // on the next acquisition, no remount. A bad saved value warns once and
    // falls back to the default (never silently blocks or shortens authority).
    let warnedTtl = ''
    const ttlMs = () => {
      let minutes
      try {
        minutes = resolveTtl(ctx.get?.('weirSettings')?.get('blackboard'))
      } catch (error) {
        const message = String(/** @type {any} */ (error)?.message ?? error)
        if (warnedTtl !== message) {
          warnedTtl = message
          ctx.logger?.warn?.(`blackboard settings ignored, using the default TTL: ${message}`)
        }
        minutes = DEFAULT_WRITE_TOKEN_TTL_MINUTES
      }
      return minutes * 60_000
    }

    /**
     * The board a call acts on: the conversation's ROOT session. The main
     * agent (delegationDepth 0) is its own root; a delegated child walks its
     * parentSession chain through the live sessions registry (the notify
     * rootOf pattern). A walk that breaks early degrades to the deepest known
     * ancestor so boards never silently cross-contaminate conversations.
     * @param {any} agent
     * @returns {string | undefined | Promise<string | undefined>}
     */
    const boardOf = agent => {
      if (lifecycle) return lifecycle.run(agent, root => root)
      const session = agent?.session
      const header = session?.header
      const ownId = typeof agent?.id === 'string' && agent.id.length > 0 ? agent.id : undefined
      if ((header?.delegationDepth ?? 0) === 0) return ownId
      const parentId = header?.parentSession
      if (typeof parentId !== 'string' || parentId.length === 0) return ownId
      let sessions
      try { sessions = ctx.get?.('sessions') } catch { sessions = undefined }
      const parent = sessions?.get?.(parentId)
      if (!parent) return parentId
      let current = parent
      let id = parentId
      for (let hop = 0; hop < MAX_ANCESTORS && (current?.header?.delegationDepth ?? 0) > 0; hop++) {
        const nextId = current?.header?.parentSession
        if (typeof nextId !== 'string' || nextId.length === 0) break
        const next = sessions?.get?.(nextId)
        if (!next) break
        current = next
        id = nextId
      }
      return id
    }

    /**
     * The conversation root for a BARE session id (the remote bridge's
     * resolve face — the side panel asks for the board it should bind
     * before any lookup-gated verb runs). Same root semantics as boardOf
     * and resolveDurableRoot: a depth-0 session (including a fork that
     * still carries a parentSession) is its own root; a delegated child
     * ascends the parentSession chain. Each hop reads the live sessions
     * registry first, then the durable header through
     * sessionQuery.readSession (the parentOf seam — a child between
     * turns has no live registry entry). A hop that yields no header, a
     * missing parent, a cycle, or the hop cap degrades to the deepest
     * known ancestor: boards never silently cross-contaminate
     * conversations.
     * @param {string} sessionId
     * @returns {Promise<string>}
     */
    const rootOf = async (sessionId) => {
      const headerOf = async (/** @type {string} */ id) => {
        try {
          const live = ctx.get?.('sessions')?.get?.(id)
          if (live?.header && typeof live.header === 'object') return live.header
        } catch { /* fall through to the durable lookup */ }
        try {
          // readSession returns { session, events } — the session record IS
          // the durable header (id, parentSession, delegationDepth, ...).
          const read = await ctx.get?.('sessionQuery')?.readSession?.(id)
          if (read?.session && typeof read.session === 'object') return read.session
        } catch { /* an unreadable log yields no header */ }
        return undefined
      }
      let id = sessionId
      const seen = new Set([id])
      for (let hop = 0; hop < MAX_ANCESTORS; hop++) {
        const header = await headerOf(id)
        if (!header) break
        if ((header.delegationDepth ?? 0) === 0) return id
        const parentId = header.parentSession
        if (typeof parentId !== 'string' || parentId.length === 0 || seen.has(parentId)) break
        seen.add(parentId)
        id = parentId
      }
      return id
    }

    const call = (exec, action) => {
      if (lifecycle) return lifecycle.run(exec?.agent, root => { exec?.signal?.throwIfAborted?.(); return action(root) })
      const id = boardOf(exec?.agent)
      const run = root => { exec?.signal?.throwIfAborted?.(); return action(root) }
      return id instanceof Promise ? id.then(run) : run(id)
    }
    const service = Object.freeze({
      list: (/** @type {any} */ exec, /** @type {any} */ filter) => call(exec, id => kernelInstance.list(id, filter ?? {})),
      read: (/** @type {any} */ exec, /** @type {any} */ keys) => call(exec, id => kernelInstance.read(id, keys)),
      apply: (/** @type {any} */ exec, /** @type {any} */ key) => call(exec, id => kernelInstance.apply(id, { holderId: exec?.agent?.id, key, ttlMs: ttlMs() })),
      write: (/** @type {any} */ exec, /** @type {any} */ payload) => call(exec, id => kernelInstance.write(id, { holderId: exec?.agent?.id, key: payload.key, entryType: payload.entryType, summary: payload.summary, content: payload.content, supersedes: payload.supersedes, ttlMs: ttlMs() })),
      deleteKey: (/** @type {any} */ exec, /** @type {any} */ key) => call(exec, id => kernelInstance.deleteKey(id, { holderId: exec?.agent?.id, key })),
      markPromoted: (/** @type {any} */ exec, /** @type {any} */ payload) => call(exec, id => kernelInstance.markPromoted(id, { key: payload.key, destination: payload.destination })),
      boardOf,
      entriesOf: (/** @type {string} */ boardId) => kernelInstance.entriesOf(boardId),
      tokensOf: (/** @type {string} */ boardId) => kernelInstance.tokensOf(boardId),
      subscriptionsOf: (/** @type {string} */ boardId) => kernelInstance.subscriptionsOf(boardId),
      releaseHolder: (/** @type {string} */ holderId) => kernelInstance.releaseHolder(holderId),
      dropBoard: (/** @type {string} */ boardId) => runtime ? kernelInstance.clearRuntime(boardId) : kernelInstance.dropBoard(boardId),
    })
    ctx.reflect.provide('weirBlackboard', service)

    registerTools(ctx, service, promotionArmed)

    // The remote bridge (./remote.js): this mount's kernel + board resolution
    // + live TTL + the promotion requester, read at call time by the host-
    // layer typert remote row.
    // Promotion delivery (design D6, slice 3): the panel button's request
    // resolves the conversation's MAIN agent — the acting agent itself when
    // it is the root (the usual panel case), else the root from the live
    // agents registry via the same boardOf walk — and defers the brief
    // delivery (./promote.js, timer-deferred, steer/followup, bounded retry).
    const promotionRequester = createPromotionRequester({
      resolveMainAgent: agent => agent,
      logger: ctx.logger,
    })
    const requestPromotion = async (/** @type {any} */ agent) => {
      const requestForRoot = root => {
        const agents = ctx.get?.('agents')
        const main = agents ? agents.get(root) : root === agent.id ? agent : undefined
        if (!isRootPromotionTarget(main) || main.id !== root) throw new Error('blackboard: root Agent is not live for promotion')
        // The requester checks liveness and schedules delivery synchronously.
        // Arm only accepted requests, before the deferred brief can run.
        const result = promotionRequester(main)
        promotionArmed.add(root)
        return result
      }
      return lifecycle ? lifecycle.run(agent, requestForRoot) : requestForRoot(await boardOf(agent))
    }
    const offBridge = feedBlackboardRemoteBridge({ kernel: kernelInstance, boardOf, rootOf, run: lifecycle?.run, ttlMs, requestPromotion })

    // Terminate path (design D3): the supervision terminate fact names the
    // child, and its tokens die with it. TTL stays the backstop for abnormal
    // deaths. The record rides the audit-channel shape (time/session/type/data).
    const offTerminate = ctx.on('weir/supervision/terminate', (/** @type {any} */ record) => {
      const childId = record?.data?.childId
      if (typeof childId === 'string' && childId.length > 0) {
        void Promise.resolve(service.releaseHolder(childId)).catch(error => ctx.logger?.warn?.(String(error)))
        void Promise.resolve(kernelInstance.unsubscribeHolder(childId)).catch(error => ctx.logger?.warn?.(String(error)))
      }
    })
    // An agent that is gone can never write again: release its tokens. The
    // durable board outlives the Agent; no lifecycle callback deletes it.
    const offDisposed = ctx.on('agent/disposed', (/** @type {any} */ { agent }) => {
      const id = agent?.id
      if (typeof id !== 'string' || id.length === 0) return
      const depth = agent?.session?.header?.delegationDepth ?? 0
      if (depth === 0) promotionArmed.delete(id)
      if (lifecycle) return lifecycle.disposed(agent).catch(error => ctx.logger?.warn?.(String(error)))
      void Promise.resolve(service.releaseHolder(id)).catch(error => ctx.logger?.warn?.(String(error)))
      // Dispose releases authority, never durable entries.
      // A child is evicted between turns, not terminated: keep its subscription
      // for parent-forwarded delivery. A root close or explicit termination
      // releases that holder's subscriptions, never another child's tokens.
      if (depth === 0) void Promise.resolve(kernelInstance.unsubscribeHolder(id)).catch(error => ctx.logger?.warn?.(String(error)))
    })
    const preparing = new WeakSet()
    const ensureRoot = ({ agent }) => {
      if (!runtime || (agent?.session?.header?.delegationDepth ?? 0) !== 0) return
      if (!agent || preparing.has(agent)) return
      preparing.add(agent)
      void Promise.resolve(boardOf(agent)).finally(() => preparing.delete(agent)).catch(() => {
        ctx.logger?.warn?.('blackboard initialization failed')
      })
    }
    const offCreated = ctx.on('agent/created', ensureRoot)
    if (runtime) for (const agent of ctx.get?.('agents')?.list?.() ?? []) void ensureRoot({ agent })
    const offStatusProbe = registerStatusProbe('blackboard', async ({ agent, session, sessionId }) => {
      if (!session || isDelegatedChild({ agent: agent ?? { session } })) return null
      if (!runtime) return { entryCount: (await kernelInstance.entriesOf(sessionId)).length }
      if (runtime.members.get(sessionId)?.agent !== agent || !agent) return null
      // Durable kernel reads are writer transactions. Read the existing
      // sidecar directly without ensure, migration, or a writer claim.
      const { file } = await runtime.storage.locate(sessionId, session.header?.cwd)
      if (!await trusted(file, 'file', true)) return { entryCount: 0 }
      const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      try {
        if (!(await handle.stat()).isFile()) return null
        return { entryCount: decodeRecord(await handle.readFile('utf8'), sessionId).entries.length }
      } finally { await handle.close() }
    })
    return () => {
      offStatusProbe()
      // Fence pending calls before removing the only disposal observer.
      const closed = lifecycle?.close()
      offCreated?.(); offTerminate?.(); offDisposed?.(); offRelease(); offBridge(); disposeRetrievalSection?.(); disposeRetrievalVariable?.(); disposeWorkerSection?.(); disposeWorkerVariable?.(); disposeForkProvenance()
      return closed?.catch(error => ctx.logger?.warn?.(String(error)))
    }
  }
}

const apply = createBlackboardPlugin()

export { name, inject, apply, ENTRY_TYPE_LINES }
