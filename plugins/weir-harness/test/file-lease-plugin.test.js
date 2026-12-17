import assert from 'node:assert/strict'
import { describe, expect, it } from './helpers.js'
import { createFileLeasePlugin, apply as defaultApply, inject as defaultInject, name as defaultName } from '../src/file-lease/plugin.js'
import { createLeaseClient } from '../src/file-lease/client.js'

// Unit tests for the file-lease plugin row (design D4 wake delivery, D10 release
// table, D11 mount lifetime), driven by a fake client and a fake cordis ctx: no
// socket, no daemon, no real host.
//
// The contracts pinned here are the ones a regression would hide until a real
// two-session contention:
//
//  - the static tool surface is exactly the five always-on tools, and the reply
//    tool appears only while a request is pending and never outlives a turn;
//  - `turn/end` releases for ANY reason and `agent/disposed` releases retention
//    too — both best-effort, so a failing client must not throw into the event;
//  - a request wakes an idle holder exactly once (followup) and merely steers a
//    running one; a holder that is not live in this process is dropped silently;
//  - `settled` reaches the requester by its request id or — once a turn boundary
//    has cleared that route — by the session the event itself names, exactly once
//    however many mounts hear it, and applying twice to one ctx (two preset
//    mounts) neither throws nor duplicates a tool.

const CWD = '/work/project'
const OWNER = Object.freeze({ id: 'lineage-a', session: 'sess-a', label: 'orchestrator' })
const OTHER = Object.freeze({ id: 'lineage-b', session: 'sess-b', label: 'reviewer' })

/** @param {number} [ms] */
function delay(ms = 0) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/** Let queued microtasks and the one detached event chain settle. */
async function flush() {
  await delay(0)
  await delay(0)
}

/**
 * Poll until a condition holds. Used only where the production code waits on a
 * real asynchronous boundary (a dial) that no seam lets the test resolve.
 * @param {() => boolean} predicate @param {string} label @param {number} [ms]
 */
async function waitFor(predicate, label, ms = 2_000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

/**
 * One in-process socket for a real lease client: enough surface for `establish`
 * to install it, and a record of every frame it was asked to write.
 */
function createSocket() {
  /** @type {any} */
  const socket = {
    closed: false,
    /** @type {any[]} */
    frames: [],
    /** @type {((chunk: string) => void)[]} */
    dataHandlers: [],
    /** @type {(() => void)[]} */
    closeHandlers: [],
    /** @param {string} text */
    write(text) {
      if (socket.closed) throw new Error('write on a closed socket')
      for (const line of text.split('\n')) {
        if (line.trim() === '') continue
        socket.frames.push(JSON.parse(line))
      }
    },
    /** @param {(chunk: string) => void} handler */
    onData(handler) {
      socket.dataHandlers.push(handler)
    },
    /** @param {() => void} handler */
    onClose(handler) {
      socket.closeHandlers.push(handler)
    },
    close() {
      if (socket.closed) return
      socket.closed = true
      for (const handler of socket.closeHandlers.splice(0)) handler()
    },
    /** @param {any} frame */
    push(frame) {
      if (socket.closed) return
      const text = `${JSON.stringify(frame)}\n`
      for (const handler of [...socket.dataHandlers]) handler(text)
    },
  }
  return socket
}

/**
 * A fake tool registry shared by one ctx scope (mount) or one agent scope.
 */
function createRegistry() {
  /** @type {{ name: string, definition: any, disposed: boolean }[]} */
  const entries = []
  return {
    entries,
    get(/** @type {string} */ name) {
      return entries.find((entry) => entry.name === name && !entry.disposed)?.definition
    },
    register(/** @type {any} */ definition) {
      if (entries.some((entry) => entry.name === definition.name && !entry.disposed)) {
        throw new Error(`tool "${definition.name}" is already registered in this scope`)
      }
      const entry = { name: definition.name, definition, disposed: false }
      entries.push(entry)
      return () => {
        entry.disposed = true
      }
    },
    /** @returns {string[]} the names currently visible in this scope */
    names() {
      return entries.filter((entry) => !entry.disposed).map((entry) => entry.name)
    },
  }
}

/**
 * A fake cordis ctx: handler table, tool registry, logger.
 * @param {Map<string, any>} agents
 */
function createCtx(agents = new Map()) {
  /** @type {Map<string, Function[]>} */
  const handlers = new Map()
  const tools = createRegistry()
  /** @type {string[]} */
  const warnings = []
  return {
    tools,
    warnings,
    get(/** @type {string} */ key) {
      if (key === 'agents') return { get: (/** @type {string} */ id) => agents.get(id) }
      return undefined
    },
    on(/** @type {string} */ event, /** @type {Function} */ handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {
        const current = handlers.get(event) ?? []
        const index = current.indexOf(handler)
        if (index >= 0) current.splice(index, 1)
      }
    },
    /** @param {string} event @param {...any} payload */
    emit(event, ...payload) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(...payload)
    },
    listenerCount(/** @type {string} */ event) {
      return (handlers.get(event) ?? []).length
    },
    logger: {
      warn(/** @type {string} */ message) {
        warnings.push(message)
      },
    },
  }
}

/**
 * One fake agent with its own scope layer, message channels and status.
 * @param {string} id
 * @param {{ status?: string, cwd?: string, throwOnSend?: boolean }} [options]
 */
function createAgent(id, { status = 'idle', cwd = CWD, throwOnSend = false } = {}) {
  /** @type {{ channel: string, message: any }[]} */
  const sent = []
  const tools = createRegistry()
  const agent = {
    id,
    status,
    session: { id, header: { id, cwd, delegationDepth: 0 } },
    sent,
    ctx: { tools },
    /** @param {any} message */
    followup(message) {
      if (throwOnSend) throw new Error('followup refused')
      sent.push({ channel: 'followup', message })
      return Promise.resolve()
    },
    /** @param {any} message */
    steer(message) {
      if (throwOnSend) throw new Error('steer refused')
      sent.push({ channel: 'steer', message })
    },
  }
  return agent
}

/** The text of the last message an agent received. @param {any} agent */
function lastText(agent) {
  const last = agent.sent[agent.sent.length - 1]
  return last === undefined ? '' : String(last.message?.content?.[0]?.text ?? '')
}

/**
 * A fake lease client: records releases, holds the event subscription table and
 * answers the handful of protocol calls the tools make.
 * @param {{ status?: (filter: any) => any, releaseSession?: (session: string) => any, requestTransfer?: (path: string, from: any) => any, reply?: (input: any) => any, acquire?: (owner: any, paths: string[], scope: string) => any, hold?: (paths: string[], minutes: number, owner: any) => any, request?: (op: string, payload: any) => any }} [answers]
 */
function createFakeClient(answers = {}) {
  /** @type {{ ok: boolean, released: string[], notOwned: string[] }[]} */
  const releases = []
  /** @type {string[]} */
  const releasedAll = []
  /** @type {Set<(event: any) => void>} */
  const handlers = new Set()
  /** @type {Set<() => void>} */
  const resetHandlers = new Set()
  /** @type {any[]} */
  const calls = []
  const client = {
    releases,
    releasedAll,
    calls,
    /** @returns {number} */
    subscriberCount() {
      return handlers.size
    },
    onEvent(/** @type {(event: any) => void} */ handler) {
      handlers.add(handler)
      return () => {
        handlers.delete(handler)
      }
    },
    onReset(/** @type {() => void} */ handler) {
      resetHandlers.add(handler)
      return () => {
        resetHandlers.delete(handler)
      }
    },
    /** Simulate the transport dropping the current connection. */
    pushReset() {
      for (const handler of [...resetHandlers]) handler()
    },
    resetSubscriberCount() {
      return resetHandlers.size
    },
    supportsEvent(/** @type {string} */ name) {
      if (typeof answers.supportsEvent === 'function') return answers.supportsEvent(name)
      return name === 'request' || name === 'settled' || name === 'released'
    },
    /** @param {any} event */
    push(event) {
      for (const handler of [...handlers]) handler(event)
    },
    async releaseSession(/** @type {string} */ session) {
      releases.push({ ok: true, released: [session], notOwned: [] })
      if (typeof answers.releaseSession === 'function') return await answers.releaseSession(session)
      return { released: [] }
    },
    async releaseAll(/** @type {string} */ session) {
      releasedAll.push(session)
      return { released: [] }
    },
    async acquire(/** @type {any} */ owner, /** @type {any} */ paths, /** @type {any} */ scope) {
      calls.push({ op: 'acquire', owner, paths, scope })
      if (typeof answers.acquire === 'function') return await answers.acquire(owner, paths, scope)
      return { ok: true, granted: paths.map((/** @type {string} */ path) => ({ path })) }
    },
    async hold(/** @type {any} */ paths, /** @type {any} */ minutes, /** @type {any} */ owner) {
      calls.push({ op: 'hold', paths, minutes, owner })
      if (typeof answers.hold === 'function') return await answers.hold(paths, minutes, owner)
      return { ok: true, held: [] }
    },
    async status(/** @type {any} */ filter) {
      calls.push({ op: 'status', filter })
      if (typeof answers.status === 'function') return await answers.status(filter)
      return { ok: true, leases: [] }
    },
    async requestTransfer(/** @type {any} */ path, /** @type {any} */ from) {
      calls.push({ op: 'requestTransfer', path, from })
      if (typeof answers.requestTransfer === 'function') return await answers.requestTransfer(path, from)
      return { ok: true, state: 'pending', requestId: 'r-default', holder: { ...OTHER }, expiresAt: Date.now() + 120_000 }
    },
    async request(/** @type {any} */ op, /** @type {any} */ payload) {
      calls.push({ op: 'request', name: op, payload })
      if (typeof answers.request === 'function') return await answers.request(op, payload)
      return { ok: true, released: [], notOwned: [] }
    },
    async reply(/** @type {any} */ input) {
      calls.push({ op: 'reply', input })
      if (typeof answers.reply === 'function') return await answers.reply(input)
      return { ok: true, state: input?.decision === 'release' ? 'transferred' : 'declined' }
    },
  }
  return client
}

/** The tools this mount registered. @param {any} ctx */
function registeredNames(ctx) {
  return ctx.tools.names()
}

/** @param {any} definition @param {any} args @param {any} exec */
async function execute(definition, args, exec) {
  return await definition.execute(args, exec)
}

/** The `request` event the arbiter pushes to the holder's connection. */
function requestEvent(overrides = {}) {
  return { event: 'request', requestId: 'r-1', path: `${CWD}/src/a.js`, from: { ...OTHER }, expiresAt: Date.now() + 120_000, ...overrides }
}

describe('file-lease plugin row', () => {
  it('exports the default instance in the same shape as every other row', () => {
    expect(defaultName).toBe('weir-file-lease')
    expect(defaultInject).toEqual(['tools', 'agents'])
    expect(typeof defaultApply).toBe('function')
    const instance = createFileLeasePlugin({ client: createFakeClient() })
    expect(instance.name).toBe('weir-file-lease')
    expect(instance.inject).toEqual(['tools', 'agents'])
    expect(typeof instance.apply).toBe('function')
  })

  it('registers the six always-on tools and not the conditional reply tool', () => {
    const ctx = createCtx()
    const plugin = createFileLeasePlugin({ client: createFakeClient(), deliver: () => true })
    const dispose = plugin.apply(ctx)
    expect(registeredNames(ctx).sort()).toEqual([
      'edit_lock_acquire',
      'edit_lock_hold',
      'edit_lock_release',
      'edit_lock_status',
      'edit_lock_try_steal',
      'edit_lock_watch',
    ])
    expect(ctx.listenerCount('turn/end')).toBe(1)
    expect(ctx.listenerCount('agent/disposed')).toBe(1)
    dispose()
  })

  it('apply(ctx, { enabled: false }) is a composition seam that mounts nothing', () => {
    // Seam contract (edit-lock-rebuild 3.8): a test composition can carry the row
    // switched off. "Off" means absent: no tool, no listener, no client
    // subscription, and no disposer to hand back.
    const ctx = createCtx()
    const client = createFakeClient()
    const plugin = createFileLeasePlugin({ client, deliver: () => true })
    const dispose = plugin.apply(ctx, { enabled: false })
    expect(dispose).toBeUndefined()
    expect(registeredNames(ctx)).toEqual([])
    expect(ctx.listenerCount('turn/end')).toBe(0)
    expect(ctx.listenerCount('session/event')).toBe(0)
    expect(ctx.listenerCount('agent/disposed')).toBe(0)
    expect(client.subscriberCount()).toBe(0)

    // The default is enabled: an omitted or empty config changes nothing, so the
    // production presets (which never write the key) keep the full surface.
    plugin.apply(ctx, {})
    expect(registeredNames(ctx)).toHaveLength(6)
  })
})

describe('turn lifecycle release (D10)', () => {
  it('releases on every turn end, whatever the reason', () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    const client = createFakeClient()
    const plugin = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: () => true })
    const agent = createAgent(OWNER.session)
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)

    for (const reason of [{ kind: 'completed' }, { kind: 'aborted', reason: { kind: 'user' } }, { kind: 'error', error: { message: 'boom', code: 'llm' } }]) {
      ctx.emit('turn/end', { agent, reason })
    }
    expect(client.releases).toHaveLength(3)
    dispose()
  })

  it('releases through the durable turn/end session event this runtime publishes', () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    const client = createFakeClient()
    const plugin = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: () => true })
    const agent = createAgent(OWNER.session)
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)

    ctx.emit('session/event', { id: OWNER.session }, { type: 'turn/start', data: { turn: 2 } })
    expect(client.releases).toHaveLength(0)
    ctx.emit('session/event', { id: OWNER.session }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
    expect(client.releases).toHaveLength(1)
    // An unknown session cannot name an agent, so nothing is released for it.
    ctx.emit('session/event', { id: 'ghost' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    expect(client.releases).toHaveLength(1)
    dispose()
  })

  it('releases retention too when an agent is disposed', () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    const client = createFakeClient()
    const plugin = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: () => true })
    const agent = createAgent(OWNER.session)
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)

    ctx.emit('agent/disposed', { agent })
    expect(client.releasedAll).toEqual([OWNER.session])
    expect(client.releases).toHaveLength(0)
    dispose()
  })

  it('never throws when the client fails the release', async () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    const client = createFakeClient({
      releaseSession: () => {
        throw new Error('broker gone')
      },
    })
    const plugin = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: () => true })
    const agent = createAgent(OWNER.session)
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)

    ctx.emit('turn/end', { agent, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    await flush()
    expect(ctx.warnings).toEqual([])
    dispose()
  })
})

describe('negotiation delivery (D4)', () => {
  it('wakes an idle holder in one turn and names the requester and the reply tool', async () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    /** @type {any[]} */
    const delivered = []
    const client = createFakeClient({ status: () => ({ ok: true, leases: [{ path: `${CWD}/src/a.js`, owner: { ...OWNER } }] }) })
    const plugin = createFileLeasePlugin({
      client,
      ownerOf: () => OWNER,
      deliver: (agent, text, wake) => {
        delivered.push({ agent, text, wake })
        return true
      },
    })
    const agent = createAgent(OWNER.session, { status: 'idle' })
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)

    client.push(requestEvent())
    await flush()

    expect(delivered).toHaveLength(1)
    expect(delivered[0].agent).toBe(agent)
    expect(delivered[0].wake).toBe(true)
    const text = delivered[0].text
    expect(text).toContain('reviewer')
    expect(text).toContain('sess-b')
    expect(text).toContain('src/a.js')
    expect(text).toContain('r-1')
    expect(text).toContain('edit_lock_reply')
    expect(text).toContain('release')
    expect(text).toContain('keep')
    expect(text).toContain('ownership stays yours')
    expect(text).not.toContain(CWD)
    for (const forbidden of ['/edit-lock', 'panel', 'settings', 'admin', 'maintenance']) {
      expect(text).not.toContain(forbidden)
    }
    dispose()
  })

  it('does not wake a holder that is mid-turn, and lands the request in that turn', async () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    /** @type {any[]} */
    const delivered = []
    const client = createFakeClient({ status: () => ({ ok: true, leases: [{ path: `${CWD}/src/a.js`, owner: { ...OWNER } }] }) })
    const plugin = createFileLeasePlugin({
      client,
      ownerOf: () => OWNER,
      deliver: (agent, text, wake) => {
        delivered.push({ agent, text, wake })
        return true
      },
    })
    const agent = createAgent(OWNER.session, { status: 'running' })
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)

    client.push(requestEvent())
    await flush()

    expect(delivered).toHaveLength(1)
    expect(delivered[0].wake).toBe(false)
    dispose()
  })

  it('uses followup to wake an idle agent and steer for a running one', async () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    const client = createFakeClient({ status: () => ({ ok: true, leases: [{ path: `${CWD}/src/a.js`, owner: { ...OWNER } }] }) })
    const plugin = createFileLeasePlugin({ client, ownerOf: () => OWNER })
    const agent = createAgent(OWNER.session, { status: 'idle' })
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)

    client.push(requestEvent({ requestId: 'r-idle' }))
    await flush()
    expect(agent.sent.map((entry) => entry.channel)).toEqual(['followup'])
    expect(lastText(agent)).toContain('edit_lock_reply')

    agent.status = 'running'
    client.push(requestEvent({ requestId: 'r-running' }))
    await flush()
    expect(agent.sent.map((entry) => entry.channel)).toEqual(['followup', 'steer'])
    dispose()
  })

  it('drops a request addressed to a session that is not live here, without throwing', async () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    let delivered = 0
    const client = createFakeClient({
      status: () => ({ ok: true, leases: [{ path: `${CWD}/src/a.js`, owner: { ...OTHER, session: 'sess-elsewhere' } }] }),
    })
    const plugin = createFileLeasePlugin({
      client,
      ownerOf: () => OWNER,
      deliver: () => {
        delivered += 1
        return true
      },
    })
    const dispose = plugin.apply(ctx)

    client.push(requestEvent())
    await flush()
    expect(delivered).toBe(0)
    expect(ctx.warnings).toEqual([])
    dispose()
  })

  it('stays silent when both message channels refuse', async () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    const client = createFakeClient({ status: () => ({ ok: true, leases: [{ path: `${CWD}/src/a.js`, owner: { ...OWNER } }] }) })
    const plugin = createFileLeasePlugin({ client, ownerOf: () => OWNER })
    const agent = createAgent(OWNER.session, { throwOnSend: true })
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)

    client.push(requestEvent())
    await flush()
    expect(agent.sent).toEqual([])
    expect(ctx.warnings).toEqual([])
    dispose()
  })

  it('reports the settled outcome to the requester that asked for it', async () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    const client = createFakeClient()
    /** @type {any[]} */
    const delivered = []
    const plugin = createFileLeasePlugin({
      client,
      ownerOf: () => OWNER,
      deliver: (agent, text, wake) => {
        delivered.push({ agent, text, wake })
        return true
      },
    })
    const agent = createAgent(OWNER.session, { status: 'idle' })
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)

    const steal = ctx.tools.get('edit_lock_try_steal')
    const result = await execute(steal, { file_path: 'src/a.js' }, { agent })
    expect(result.state).toBe('pending')
    const requestId = result.request_id
    expect(requestId).toBe('r-default')

    client.push({ event: 'settled', requestId, path: `${CWD}/src/a.js`, state: 'transferred' })
    await flush()
    expect(delivered).toHaveLength(1)
    expect(delivered[0].text).toContain('transferred')
    expect(delivered[0].text).toContain('src/a.js')
    expect(delivered[0].wake).toBe(true)

    // A second event for the same request is nobody's: the outcome was consumed.
    client.push({ event: 'settled', requestId, path: `${CWD}/src/a.js`, state: 'transferred' })
    await flush()
    expect(delivered).toHaveLength(1)
    dispose()
  })

  it('tells the requester when the holder declined or let the request expire', async () => {
    for (const state of ['declined', 'expired']) {
      const agents = new Map()
      const ctx = createCtx(agents)
      const client = createFakeClient()
      /** @type {string[]} */
      const texts = []
      const plugin = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: (_agent, text) => texts.push(text) })
      const agent = createAgent(OWNER.session)
      agents.set(OWNER.session, agent)
      const dispose = plugin.apply(ctx)

      const steal = ctx.tools.get('edit_lock_try_steal')
      await execute(steal, { file_path: 'src/a.js' }, { agent })
      client.push({ event: 'settled', requestId: 'r-default', path: `${CWD}/src/a.js`, state })
      await flush()
      expect(texts).toHaveLength(1)
      expect(texts[0]).toContain(state === 'declined' ? 'kept' : 'expired')
      expect(texts[0]).toMatch(/ownership is unchanged/iu)
      dispose()
    }
  })

  it('ignores a settled event with no session and no issued route', async () => {
    const ctx = createCtx()
    const client = createFakeClient()
    let delivered = 0
    const plugin = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: () => { delivered += 1; return true } })
    const dispose = plugin.apply(ctx)

    // Nothing addresses this outcome: the event names no session and this mount
    // never issued the request, so it belongs to the process that did.
    client.push({ event: 'settled', requestId: 'not-ours', path: `${CWD}/src/a.js`, state: 'expired' })
    await flush()
    expect(delivered).toBe(0)
    dispose()
  })

  it('delivers the declined outcome after a turn boundary cleared the request route', async () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    const client = createFakeClient()
    /** @type {string[]} */
    const texts = []
    const plugin = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: (_agent, text) => { texts.push(text); return true } })
    const agent = createAgent(OWNER.session)
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)

    const steal = ctx.tools.get('edit_lock_try_steal')
    await execute(steal, { file_path: 'src/a.js' }, { agent })
    // The request outlives the turn that made it: the boundary drops this mount's
    // request-id route, and the session the event names is all that is left.
    ctx.emit('turn/end', { agent, reason: { kind: 'completed' } })
    client.push({ event: 'settled', requestId: 'r-default', path: `${CWD}/src/a.js`, session: OWNER.session, state: 'declined' })
    await flush()

    expect(texts).toHaveLength(1)
    expect(texts[0]).toContain('kept')
    expect(texts[0]).toMatch(/ownership is unchanged/iu)

    // Repeated observation of the same outcome is nobody's, route or no route.
    client.push({ event: 'settled', requestId: 'r-default', path: `${CWD}/src/a.js`, session: OWNER.session, state: 'declined' })
    await flush()
    expect(texts).toHaveLength(1)
    dispose()
  })

  it('delivers one outcome when two mounts hear the same settled event', async () => {
    const agents = new Map()
    const ctxA = createCtx(agents)
    const ctxB = createCtx(agents)
    const client = createFakeClient()
    /** @type {{ mount: string, text: string }[]} */
    const delivered = []
    const mountA = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: (_agent, text) => { delivered.push({ mount: 'a', text }); return true } })
    const mountB = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: (_agent, text) => { delivered.push({ mount: 'b', text }); return true } })
    const agent = createAgent(OWNER.session)
    agents.set(OWNER.session, agent)
    const disposeA = mountA.apply(ctxA)
    const disposeB = mountB.apply(ctxB)

    const steal = ctxA.tools.get('edit_lock_try_steal')
    await execute(steal, { file_path: 'src/a.js' }, { agent })
    // Both mounts see the host's turn boundary and drop the request route, so the
    // event's session is the only address either of them can use.
    for (const ctx of [ctxA, ctxB]) ctx.emit('turn/end', { agent, reason: { kind: 'completed' } })
    client.push({ event: 'settled', requestId: 'r-default', path: `${CWD}/src/a.js`, session: OWNER.session, state: 'expired' })
    await flush()

    expect(delivered).toHaveLength(1)
    expect(delivered[0].text).toContain('expired')
    disposeA()
    disposeB()
  })

  it('takes a request id from a new broker incarnation as a new request', async () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    const client = createFakeClient()
    /** @type {string[]} */
    const texts = []
    const plugin = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: (_agent, text) => { texts.push(text); return true } })
    const agent = createAgent(OWNER.session)
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)

    // The daemon counts request ids from its own zero, so a restarted broker hands
    // `req-1` out again: that is a different request, not a repeat of the old one.
    client.push({ event: 'settled', requestId: 'req-1', path: `${CWD}/src/a.js`, session: OWNER.session, state: 'declined' })
    await flush()
    expect(texts).toHaveLength(1)
    client.pushReset()
    client.push({ event: 'settled', requestId: 'req-1', path: `${CWD}/src/a.js`, session: OWNER.session, state: 'expired' })
    await flush()
    expect(texts).toHaveLength(2)
    expect(texts[1]).toContain('expired')
    dispose()
  })
})

describe('dynamic edit_lock_reply registration', () => {
  /** @param {any} ctx @param {any} client @param {any} agent */
  async function pendingRequest(ctx, client, agent, requestId = 'r-1') {
    client.push(requestEvent({ requestId }))
    await flush()
    return agent.ctx.tools.get('edit_lock_reply')
  }

  it('appears only while a request is pending', async () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    const client = createFakeClient({
      status: () => ({ ok: true, leases: [{ path: `${CWD}/src/a.js`, owner: { ...OWNER } }] }),
    })
    const plugin = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: () => true })
    const agent = createAgent(OWNER.session)
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)

    expect(agent.ctx.tools.get('edit_lock_reply')).toBeUndefined()
    const replyTool = await pendingRequest(ctx, client, agent)
    expect(replyTool?.name).toBe('edit_lock_reply')
    // It lives on the agent's own scope, not on the mount's.
    expect(ctx.tools.get('edit_lock_reply')).toBeUndefined()
    dispose()
  })

  it('disappears when the pending set empties and survives while one is left', async () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    const client = createFakeClient({
      status: () => ({ ok: true, leases: [{ path: `${CWD}/src/a.js`, owner: { ...OWNER } }] }),
    })
    const plugin = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: () => true })
    const agent = createAgent(OWNER.session)
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)

    await pendingRequest(ctx, client, agent, 'r-1')
    await pendingRequest(ctx, client, agent, 'r-2')
    const replyTool = agent.ctx.tools.get('edit_lock_reply')
    expect(replyTool).toBeTruthy()

    const first = await execute(replyTool, { request_id: 'r-1', decision: 'keep' }, { agent })
    expect(first.state).toBe('declined')
    expect(agent.ctx.tools.get('edit_lock_reply')).toBeTruthy()

    await execute(agent.ctx.tools.get('edit_lock_reply'), { request_id: 'r-2', decision: 'release' }, { agent })
    expect(agent.ctx.tools.get('edit_lock_reply')).toBeUndefined()
    dispose()
  })

  it('is retired at the turn boundary whether or not the holder answered', async () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    const client = createFakeClient({
      status: () => ({ ok: true, leases: [{ path: `${CWD}/src/a.js`, owner: { ...OWNER } }] }),
    })
    const plugin = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: () => true })
    const agent = createAgent(OWNER.session)
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)

    await pendingRequest(ctx, client, agent)
    expect(agent.ctx.tools.get('edit_lock_reply')).toBeTruthy()
    ctx.emit('turn/end', { agent, reason: { kind: 'completed' } })
    expect(agent.ctx.tools.get('edit_lock_reply')).toBeUndefined()
    dispose()
  })

  it('retires an unanswered window independently on disposal and unmount', async () => {
    for (const exit of ['disposal', 'unmount']) {
      const agents = new Map()
      const ctx = createCtx(agents)
      const client = createFakeClient({
        status: () => ({ ok: true, leases: [{ path: `${CWD}/src/a.js`, owner: { ...OWNER } }] }),
      })
      const plugin = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: () => true })
      const agent = createAgent(OWNER.session)
      agents.set(OWNER.session, agent)
      const dispose = plugin.apply(ctx)

      await pendingRequest(ctx, client, agent, `r-${exit}`)
      expect(agent.ctx.tools.get('edit_lock_reply')).toBeTruthy()
      if (exit === 'disposal') ctx.emit('agent/disposed', { agent })
      else dispose()
      expect(agent.ctx.tools.get('edit_lock_reply')).toBeUndefined()
      dispose()
    }
  })

  it('registers idempotently: a second request does not throw', async () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    const client = createFakeClient({
      status: () => ({ ok: true, leases: [{ path: `${CWD}/src/a.js`, owner: { ...OWNER } }] }),
    })
    const plugin = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: () => true })
    const agent = createAgent(OWNER.session)
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)

    await pendingRequest(ctx, client, agent, 'r-1')
    await pendingRequest(ctx, client, agent, 'r-2')
    expect(agent.ctx.tools.names().filter((name) => name === 'edit_lock_reply')).toEqual(['edit_lock_reply'])
    expect(ctx.warnings).toEqual([])
    dispose()
  })
  it('reply outcome matrix: transport keeps pending and permits an idempotent retry', async () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    let attempts = 0
    const client = createFakeClient({
      status: () => ({ ok: true, leases: [{ path: `${CWD}/src/a.js`, owner: { ...OWNER } }] }),
      reply: (input) => {
        attempts += 1
        if (attempts === 1) throw Object.assign(new Error('reply transport failed'), { code: 'transport' })
        return { ok: true, state: input.decision === 'release' ? 'transferred' : 'declined' }
      },
    })
    const plugin = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: () => true })
    const agent = createAgent(OWNER.session)
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)

    await pendingRequest(ctx, client, agent, 'r-1')
    await pendingRequest(ctx, client, agent, 'r-2')
    const replyTool = agent.ctx.tools.get('edit_lock_reply')
    expect(replyTool).toBeTruthy()

    const failed = await execute(replyTool, { request_id: 'r-1', decision: 'keep' }, { agent })
    expect(failed.degraded).toBe(true)
    expect(failed.code).toBe('transport')
    expect(failed.message).toContain('unclear whether the answer was delivered')
    expect(failed.message).toContain('only if still pending and authorized')
    expect(agent.ctx.tools.get('edit_lock_reply')).toBeTruthy()

    await execute(agent.ctx.tools.get('edit_lock_reply'), { request_id: 'r-2', decision: 'release' }, { agent })
    expect(agent.ctx.tools.get('edit_lock_reply')).toBeTruthy()

    const retried = await execute(agent.ctx.tools.get('edit_lock_reply'), { request_id: 'r-1', decision: 'keep' }, { agent })
    expect(retried.state).toBe('declined')
    expect(agent.ctx.tools.get('edit_lock_reply')).toBeUndefined()
    expect(attempts).toBe(3)
    dispose()
  })

  it('reply outcome matrix: expired, stale and not-holder close only the local window', async () => {
    for (const code of ['expired', 'stale', 'not-holder']) {
      const agents = new Map()
      const ctx = createCtx(agents)
      const client = createFakeClient({
        status: () => ({ ok: true, leases: [{ path: `${CWD}/src/a.js`, owner: { ...OWNER } }] }),
        reply: () => { throw Object.assign(new Error(`broker says ${code}`), { code }) },
      })
      const plugin = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: () => true })
      const agent = createAgent(OWNER.session)
      agents.set(OWNER.session, agent)
      const dispose = plugin.apply(ctx)

      await pendingRequest(ctx, client, agent, 'r-domain')
      /** @type {any} */
      let caught = null
      try {
        await execute(agent.ctx.tools.get('edit_lock_reply'), { request_id: 'r-domain', decision: 'keep' }, { agent })
      } catch (error) {
        caught = error
      }
      expect(caught?.message).toContain({ expired: 'has expired', stale: 'is stale', 'not-holder': 'not addressed to this session' }[code])
      expect(agent.ctx.tools.get('edit_lock_reply')).toBeUndefined()
      dispose()
    }
    // lease-broker-state.test.js proves not-holder does NOT consume the broker
    // request: the real holder can still answer afterwards.
  })
})

describe('mount lifetime (D11)', () => {
  it('applies twice on the same ctx without throwing or duplicating a tool', () => {
    const ctx = createCtx()
    const client = createFakeClient()
    const first = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: () => true })
    const second = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: () => true })
    const disposeFirst = first.apply(ctx)
    const disposeSecond = second.apply(ctx)

    expect(registeredNames(ctx).sort()).toEqual([
      'edit_lock_acquire',
      'edit_lock_hold',
      'edit_lock_release',
      'edit_lock_status',
      'edit_lock_try_steal',
      'edit_lock_watch',
    ])
    disposeSecond()
    expect(registeredNames(ctx)).toHaveLength(6)
    disposeFirst()
    expect(registeredNames(ctx)).toHaveLength(0)
  })

  it('gives Cordis RC12 a non-constructible apply whose disposer tears down the entire mount', async () => {
    assert.equal(defaultApply.prototype, undefined)
    const agents = new Map()
    const ctx = createCtx(agents)
    const client = createFakeClient({
      status: () => ({ ok: true, leases: [{ path: `${CWD}/src/a.js`, owner: { ...OWNER } }] }),
    })
    let delivered = 0
    const plugin = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: () => { delivered += 1; return true } })
    const agent = createAgent(OWNER.session)
    agents.set(OWNER.session, agent)
    const { apply } = plugin
    assert.equal(apply.prototype, undefined)
    const dispose = apply(ctx)
    assert.equal(typeof dispose, 'function')
    assert.equal(registeredNames(ctx).length, 6)
    assert.ok(client.resetSubscriberCount() > 0)
    expect(client.subscriberCount()).toBe(1)

    dispose()
    expect(registeredNames(ctx)).toEqual([])
    expect(ctx.listenerCount('turn/end')).toBe(0)
    expect(ctx.listenerCount('session/event')).toBe(0)
    expect(ctx.listenerCount('agent/disposed')).toBe(0)
    expect(client.subscriberCount()).toBe(0)
    assert.equal(client.resetSubscriberCount(), 0)

    // A late request must not resume any registration after unmount.
    client.push(requestEvent())
    await flush()
    expect(delivered).toBe(0)
    expect(agent.ctx.tools.names()).toEqual([])
    expect(registeredNames(ctx)).toEqual([])
  })

  it('is idempotent: a second dispose call does nothing', () => {
    const ctx = createCtx()
    const plugin = createFileLeasePlugin({ client: createFakeClient(), ownerOf: () => OWNER, deliver: () => true })
    const dispose = plugin.apply(ctx)
    dispose()
    dispose()
    expect(registeredNames(ctx)).toEqual([])
  })
})

describe('owner identity defaults to the lineage rule (D9)', () => {
  it('derives the owner from the calling agent: lineage, session and label', async () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    const client = createFakeClient()
    const plugin = createFileLeasePlugin({ client, deliver: () => true })
    const agent = createAgent('sess-root')
    agent.session.header.title = 'Orchestrator'
    agents.set('sess-root', agent)
    const dispose = plugin.apply(ctx)

    await execute(ctx.tools.get('edit_lock_acquire'), { paths: ['src/a.js'] }, { agent })
    const call = client.calls.find((entry) => entry.op === 'acquire')
    expect(call.owner).toEqual({ id: 'sess-root', session: 'sess-root', label: 'Orchestrator' })
    dispose()
  })

  it('gives a delegated child its spawner lineage, so a child never conflicts with its parent', async () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    const client = createFakeClient()
    const plugin = createFileLeasePlugin({ client, deliver: () => true })
    const parent = createAgent('sess-parent')
    const child = createAgent('sess-child')
    child.session.header.delegationDepth = 1
    child.session.header.parentSession = 'sess-parent'
    agents.set('sess-parent', parent)
    agents.set('sess-child', child)
    const dispose = plugin.apply(ctx)

    await execute(ctx.tools.get('edit_lock_acquire'), { paths: ['src/a.js'] }, { agent: child })
    const call = client.calls.find((entry) => entry.op === 'acquire')
    // Sibling/parent claims are the same owner id, so no conflict is possible; the
    // session stays the child's own so its turn end releases what IT acquired.
    expect(call.owner.id).toBe('sess-parent')
    expect(call.owner.session).toBe('sess-child')
    dispose()
  })
})

describe('two preset mounts share one client (D11)', () => {
  it('wakes a holder once per request, not once per mount', async () => {
    const agents = new Map()
    const ctxA = createCtx(agents)
    const ctxB = createCtx(agents)
    const client = createFakeClient({ status: () => ({ ok: true, leases: [{ path: `${CWD}/src/a.js`, owner: { ...OWNER } }] }) })
    let delivered = 0
    const mountA = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: () => { delivered += 1; return true } })
    const mountB = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: () => { delivered += 1; return true } })
    const agent = createAgent(OWNER.session)
    agents.set(OWNER.session, agent)
    const disposeA = mountA.apply(ctxA)
    const disposeB = mountB.apply(ctxB)

    // Each mount scopes its own tool surface...
    expect(registeredNames(ctxA)).toHaveLength(6)
    expect(registeredNames(ctxB)).toHaveLength(6)

    // ...but the request event reaches both through the shared client, and the
    // holder must be woken exactly once (spec: "Idle holder is woken once").
    client.push(requestEvent())
    await flush()
    expect(delivered).toBe(1)
    expect(agent.ctx.tools.names()).toEqual(['edit_lock_reply'])

    // The mount that opened the deduped local window also settles it; the
    // sibling's mount-scoped negotiation state neither blocks nor duplicates it.
    const reply = await execute(agent.ctx.tools.get('edit_lock_reply'), { request_id: 'r-1', decision: 'keep' }, { agent })
    expect(reply.state).toBe('declined')
    expect(agent.ctx.tools.get('edit_lock_reply')).toBeUndefined()
    expect(delivered).toBe(1)

    disposeA()
    disposeB()
  })
})

// Design D7 requires the degradation itself to be auditable: the client's own
// rate-limited record (one per process window) is the only material a silent
// loss of mutual exclusion leaves behind, so the mount must hand it a sink that
// lands in the shared audit channel under `AUDIT_TYPES.fileLease`.
describe('degraded-write audit wiring (D7)', () => {
  /**
   * Mount one instance over an injected shared-client factory and capture both
   * the attributes the plugin passes to the process-wide client and every
   * audit record `createAudit` emits (the fake ctx's `on` is a plain table).
   * @param {Map<string, any>} agents
   */
  function mount(agents = new Map()) {
    const ctx = createCtx(agents)
    /** @type {any[]} */
    const created = []
    /** @type {any[]} */
    const records = []
    ctx.on('weir/file-lease', (/** @type {any} */ record) => records.push(record))
    const client = createFakeClient()
    const plugin = createFileLeasePlugin({
      sharedClient: (/** @type {any} */ options) => {
        created.push(options)
        return client
      },
      ownerOf: () => OWNER,
      deliver: () => true,
    })
    const dispose = plugin.apply(ctx)
    return { ctx, client, created, records, dispose }
  }

  it('gives the process-wide client a sink that records one owner-bearing event', () => {
    const agents = new Map()
    const agent = createAgent(OWNER.session)
    // The in-process record is what this test pins; the JSONL mirror is the
    // integration scenario's contract (it needs a real session workspace).
    agent.session.header.cwd = undefined
    agents.set(OWNER.session, agent)
    const { created, records, dispose } = mount(agents)

    expect(created).toHaveLength(1)
    expect(typeof created[0].audit).toBe('function')
    // The client's signature, called the way `auditDegraded` calls it.
    created[0].audit('degraded', {
      code: 'transport',
      session: OWNER.session,
      lineage: OWNER.id,
      scope: CWD,
      paths: 2,
      at: 1_700_000_000_000,
    })

    expect(records).toHaveLength(1)
    expect(records[0].type).toBe('weir/file-lease')
    expect(records[0].session).toBe(OWNER.session)
    expect(records[0].data.kind).toBe('degraded')
    expect(records[0].data.code).toBe('transport')
    // A count, never path content.
    expect(records[0].data.paths).toBe(2)
    expect(records[0].data.owner).toEqual({ session: OWNER.session, lineage: OWNER.id })
    dispose()
  })

  it('still emits with session null when the session cannot be resolved, and never throws', () => {
    const { created, records, dispose } = mount(new Map())
    // A disposed or foreign session is not an error: ownership facts survive,
    // the live session object does not.
    created[0].audit('degraded', { code: 'transport', session: 'sess-gone', lineage: 'lineage-gone', paths: 1 })

    expect(records).toHaveLength(1)
    expect(records[0].session).toBeNull()
    expect(records[0].data.owner.session).toBe('sess-gone')
    expect(records[0].data.kind).toBe('degraded')
    dispose()
  })

  it('leaves an injected client on its own sink and never creates the shared one', () => {
    let sharedCalls = 0
    const plugin = createFileLeasePlugin({
      client: createFakeClient(),
      sharedClient: () => {
        sharedCalls += 1
        return createFakeClient()
      },
      ownerOf: () => OWNER,
      deliver: () => true,
    })
    const dispose = plugin.apply(createCtx())
    expect(sharedCalls).toBe(0)
    dispose()
  })
})

describe('release subscriptions (D2, D4, D5)', () => {
  const TARGET = `${CWD}/src/a.js`

  /** An authoritative read that says another session holds the target. */
  function heldByOther() {
    return { ok: true, leases: [{ path: TARGET, owner: { ...OTHER }, scope: CWD, acquiredAt: 1, expiresAt: Date.now() + 60_000, holdUntil: null }] }
  }

  /** The release fact the broker broadcasts. */
  function releasedEvent(overrides = {}) {
    return { event: 'released', path: TARGET, reason: 'released', ...overrides }
  }

  /** @param {any} ctx @param {any} agent @param {string} [filePath] */
  async function subscribe(ctx, agent, filePath = 'src/a.js') {
    return await execute(ctx.tools.get('edit_lock_watch'), { file_path: filePath }, { agent })
  }

  /**
   * One mounted plugin with an idle agent and a recording delivery channel.
   * @param {Record<string, any>} [answers]
   */
  function mount(answers = {}) {
    const agents = new Map()
    const ctx = createCtx(agents)
    /** @type {{ agent: any, text: string, wake: boolean }[]} */
    const delivered = []
    const client = createFakeClient({ status: heldByOther, ...answers })
    const plugin = createFileLeasePlugin({
      client,
      ownerOf: () => OWNER,
      deliver: (agent, text, wake) => {
        delivered.push({ agent, text, wake })
        return true
      },
    })
    const agent = createAgent(OWNER.session, { status: 'running' })
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)
    return { ctx, client, agent, agents, delivered, dispose }
  }

  it('delivers one deferred notice for a release and consumes the subscription', async () => {
    const { ctx, client, agent, delivered, dispose } = mount()
    const result = await subscribe(ctx, agent)
    expect(result.state).toBe('watching')
    expect(delivered).toEqual([])

    client.push(releasedEvent())
    // Nothing is delivered from inside the socket callback: the notice is
    // timer-deferred so an injection can never re-enter the transport.
    expect(delivered).toEqual([])
    await flush()

    expect(delivered).toHaveLength(1)
    expect(delivered[0].agent).toBe(agent)
    expect(delivered[0].wake).toBe(false)
    expect(delivered[0].text).toContain('src/a.js')
    expect(delivered[0].text).toContain('edit_lock_acquire')
    expect(delivered[0].text).toContain('not a grant of ownership')
    expect(delivered[0].text).toContain('edit_lock_watch')
    expect(delivered[0].text).not.toContain(CWD)
    for (const forbidden of ['/edit-lock', 'panel', 'settings', 'admin', 'maintenance']) {
      expect(delivered[0].text).not.toContain(forbidden)
    }

    // A duplicate or repeated observation of the same release finds nothing.
    client.push(releasedEvent())
    client.push(releasedEvent({ reason: 'expired' }))
    await flush()
    expect(delivered).toHaveLength(1)
    dispose()
  })

  it('wakes an idle subscriber exactly once with a full UserMessage', async () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    const client = createFakeClient({ status: heldByOther })
    // No injected delivery channel: the product's own followup/steer path runs.
    const plugin = createFileLeasePlugin({ client, ownerOf: () => OWNER })
    const agent = createAgent(OWNER.session, { status: 'idle' })
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)

    await subscribe(ctx, agent)
    client.push(releasedEvent())
    await flush()

    expect(agent.sent).toHaveLength(1)
    expect(agent.sent[0].channel).toBe('followup')
    const message = agent.sent[0].message
    expect(message.role).toBe('user')
    expect(message.source.kind).toBe('weir-file-lease')
    expect(message.content[0].type).toBe('text')
    expect(message.content[0].text).toContain('src/a.js')
    dispose()
  })

  it('routes a release to the mount that registered it, once, when two mounts share one client', async () => {
    const agents = new Map()
    const ctxA = createCtx(agents)
    const ctxB = createCtx(agents)
    const client = createFakeClient({ status: heldByOther })
    /** @type {{ mount: string, text: string }[]} */
    const delivered = []
    const mountA = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: (_agent, text) => { delivered.push({ mount: 'a', text }); return true } })
    const mountB = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: (_agent, text) => { delivered.push({ mount: 'b', text }); return true } })
    const agent = createAgent(OWNER.session)
    agents.set(OWNER.session, agent)
    const disposeA = mountA.apply(ctxA)
    const disposeB = mountB.apply(ctxB)

    // The subscription lives on mount A only: B also hears the broadcast, but
    // has no entry to consume, so it must stay silent.
    await subscribe(ctxA, agent)
    client.push(releasedEvent())
    await flush()
    expect(delivered).toHaveLength(1)
    expect(delivered[0].mount).toBe('a')
    disposeA()
    disposeB()
  })

  it('cancels the subscription on a connection reset and reports a re-check, not a release', async () => {
    const { ctx, client, agent, delivered, dispose } = mount()
    await subscribe(ctx, agent)

    client.pushReset()
    await flush()
    expect(delivered).toHaveLength(1)
    const text = delivered[0].text
    expect(text).toContain('connection was reset')
    expect(text).toContain('Re-check with edit_lock_status')
    expect(text).toContain('still held by another session')
    // A reset claims nothing about ownership: no release, no free path, no grant.
    for (const forbidden of ['no longer held', 'is now free', 'you own', 'was transferred']) {
      expect(text).not.toContain(forbidden)
    }

    // The old subscription is over: a release after the reset delivers nothing.
    client.push(releasedEvent())
    await flush()
    expect(delivered).toHaveLength(1)
    dispose()
  })

  it('delivers nothing to a disposed agent and drops its subscription', async () => {
    const { ctx, client, agent, agents, delivered, dispose } = mount()
    await subscribe(ctx, agent)

    // Disposal ends the subscription; even a release observed before the timer
    // fires must not reach the agent that is gone.
    ctx.emit('agent/disposed', { agent })
    agents.delete(OWNER.session)
    client.push(releasedEvent())
    await flush()
    expect(delivered).toEqual([])

    // A fresh watch after disposal is a new subscription, not a revival.
    agents.set(OWNER.session, agent)
    await subscribe(ctx, agent)
    client.push(releasedEvent())
    await flush()
    expect(delivered).toHaveLength(1)
    dispose()
  })

  it('cancels every subscription when the mount is disposed', async () => {
    const { ctx, client, agent, delivered, dispose } = mount()
    await subscribe(ctx, agent)
    dispose()

    client.push(releasedEvent())
    await flush()
    expect(delivered).toEqual([])
    expect(client.subscriberCount()).toBe(0)
    expect(client.resetSubscriberCount()).toBe(0)
  })

  it('cancels a waiting subscription when a transfer settles as transferred', async () => {
    const { ctx, client, agent, delivered, dispose } = mount()
    await subscribe(ctx, agent)

    // The session asked for the same path and the holder handed it over: the
    // wait is over because the goal was reached by another route.
    const steal = ctx.tools.get('edit_lock_try_steal')
    await execute(steal, { file_path: 'src/a.js' }, { agent })
    client.push({ event: 'settled', requestId: 'r-default', path: TARGET, state: 'transferred' })
    await flush()
    const afterTransfer = delivered.length
    expect(delivered.some((entry) => entry.text.includes('transferred'))).toBe(true)

    // A release broadcast for the path afterwards must not resurrect the wait.
    client.push(releasedEvent())
    await flush()
    expect(delivered).toHaveLength(afterTransfer)
    dispose()
  })

  it('ends an armed release notice when the transfer settles with no request route left', async () => {
    const { ctx, client, agent, delivered, dispose } = mount()
    await subscribe(ctx, agent)

    // The release is consumed and its notice is armed for the next tick...
    client.push(releasedEvent())
    // ...when the holder hands the path over instead, after the requesting turn
    // ended, so no mount remembers the request id. A session that owns the path by
    // transfer must not be woken for the release it was waiting on.
    ctx.emit('turn/end', { agent, reason: { kind: 'completed' } })
    client.push({ event: 'settled', requestId: 'r-transfer', path: TARGET, session: OWNER.session, state: 'transferred' })
    await flush()

    const texts = delivered.map((entry) => entry.text)
    expect(texts.filter((text) => text.includes('no longer held'))).toEqual([])
    expect(texts.filter((text) => text.includes('transferred'))).toHaveLength(1)

    // The wait ended with the outcome: a later release notifies nobody.
    client.push(releasedEvent())
    await flush()
    expect(delivered.map((entry) => entry.text).filter((text) => text.includes('no longer held'))).toEqual([])
    dispose()
  })

  it('keeps a subscription when the transfer is declined', async () => {
    const { ctx, client, agent, delivered, dispose } = mount()
    await subscribe(ctx, agent)

    const steal = ctx.tools.get('edit_lock_try_steal')
    await execute(steal, { file_path: 'src/a.js' }, { agent })
    client.push({ event: 'settled', requestId: 'r-default', path: TARGET, state: 'declined' })
    await flush()
    expect(delivered.some((entry) => entry.text.includes('kept'))).toBe(true)

    // Still subscribed: the next release is the moment this session was waiting for.
    client.push(releasedEvent())
    await flush()
    expect(delivered.some((entry) => entry.text.includes('no longer held'))).toBe(true)
    dispose()
  })

  it('reports a release that raced the tool as a synchronous result without repeating it', async () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    /** @type {{ text: string }[]} */
    const delivered = []
    let releaseOnStatus = true
    const client = createFakeClient({
      status: () => {
        // The release lands while the authoritative read is in flight.
        if (releaseOnStatus) {
          releaseOnStatus = false
          client.push(releasedEvent())
        }
        return heldByOther()
      },
    })
    const plugin = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: (_agent, text) => { delivered.push({ text }); return true } })
    const agent = createAgent(OWNER.session)
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)

    const result = await subscribe(ctx, agent)
    expect(result.state).toBe('released')
    await flush()
    // The tool already told the model, so the deferred notice was suppressed.
    expect(delivered).toEqual([])
    dispose()
  })

  it('delivers one notice when two mounts subscribe the same session and path', async () => {
    const agents = new Map()
    const ctxA = createCtx(agents)
    const ctxB = createCtx(agents)
    const client = createFakeClient({ status: heldByOther })
    /** @type {{ mount: string, text: string }[]} */
    const delivered = []
    const mountA = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: (_agent, text) => { delivered.push({ mount: 'a', text }); return true } })
    const mountB = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: (_agent, text) => { delivered.push({ mount: 'b', text }); return true } })
    const agent = createAgent(OWNER.session)
    agents.set(OWNER.session, agent)
    const disposeA = mountA.apply(ctxA)
    const disposeB = mountB.apply(ctxB)

    // Both mounts subscribe the same session and path. One client means one
    // coordinator, one entry and one notice — not one per mount.
    await subscribe(ctxA, agent)
    await subscribe(ctxB, agent)
    client.push(releasedEvent())
    await flush()
    expect(delivered).toHaveLength(1)
    expect(delivered[0].mount).toBe('a')
    disposeA()
    disposeB()
  })

  it("keeps a sibling mount's live wait (and its notice) when one mount unmounts", async () => {
    const agents = new Map()
    const ctxA = createCtx(agents)
    const ctxB = createCtx(agents)
    const client = createFakeClient({ status: heldByOther })
    /** @type {{ mount: string, text: string }[]} */
    const delivered = []
    const mountA = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: (_agent, text) => { delivered.push({ mount: 'a', text }); return true } })
    const mountB = createFileLeasePlugin({ client, ownerOf: () => OWNER, deliver: (_agent, text) => { delivered.push({ mount: 'b', text }); return true } })
    const agent = createAgent(OWNER.session)
    agents.set(OWNER.session, agent)
    const disposeA = mountA.apply(ctxA)
    const disposeB = mountB.apply(ctxB)
    await subscribe(ctxA, agent)
    await subscribe(ctxB, agent)

    // One mount leaves: the entry belongs to both, so it survives and the
    // notice transfers to the surviving reference.
    disposeA()
    expect(client.subscriberCount()).toBe(1)
    client.push(releasedEvent())
    await flush()
    expect(delivered).toHaveLength(1)
    expect(delivered[0].mount).toBe('b')

    // The LAST unmount removes the client listeners as well.
    disposeB()
    expect(client.subscriberCount()).toBe(0)
    expect(client.resetSubscriberCount()).toBe(0)
  })

  it('cancels a consumed notice that has not been delivered yet when the agent is disposed', async () => {
    const { ctx, client, agent, delivered, dispose } = mount()
    await subscribe(ctx, agent)

    // Consumed (`hit`) but the deferred timer has not fired: the entry is in
    // pendingDelivery, which is exactly the window disposal must still close.
    client.push(releasedEvent())
    ctx.emit('agent/disposed', { agent })
    // The agent stays resolvable in the registry on purpose: the cancellation,
    // not a missing agent, is what must keep the notice away.
    await flush()
    expect(delivered).toEqual([])
    dispose()
  })

  it('ends an in-flight wait when a transfer settles in the same chunk as the read', async () => {
    /** @type {(value?: any) => void} */
    let resolveStatus = () => {}
    const gate = new Promise((resolve) => {
      resolveStatus = resolve
    })
    const { ctx, client, agent, delivered, dispose } = mount({ status: () => gate.then(() => heldByOther()) })

    const pending = subscribe(ctx, agent)
    // The outcome arrives while the authoritative read is still in flight — the
    // same transport chunk — and it names the requester session itself, so the
    // wait ends even though no turn boundary remembered a request id.
    client.push({ event: 'settled', requestId: 'r-transfer', path: TARGET, session: OWNER.session, state: 'transferred' })
    resolveStatus()

    const result = await pending
    expect(result.state).toBe('self')
    expect(result.message).toContain('already owns')
    // The wait is gone, and the outcome is the one message the requester gets:
    // a later release for the path notifies nobody.
    client.push(releasedEvent())
    await flush()
    const texts = delivered.map((entry) => entry.text)
    expect(texts.filter((text) => text.includes('no longer held'))).toEqual([])
    expect(texts.filter((text) => text.includes('transferred'))).toHaveLength(1)
    dispose()
  })

  it('delivers one outcome when a release is consumed while the read is still in flight', async () => {
    /** @type {(value?: any) => void} */
    let resolveStatus = () => {}
    const gate = new Promise((resolve) => {
      resolveStatus = resolve
    })
    const { ctx, client, agent, delivered, dispose } = mount({ status: () => gate.then(() => heldByOther()) })

    const pending = subscribe(ctx, agent)
    client.push(releasedEvent())
    // The zero-delay timer window passes while the read is outstanding: the
    // notice must stay pending until the tool has had its terminal-outcome turn.
    await delay(20)
    expect(delivered).toEqual([])

    resolveStatus()
    const result = await pending
    expect(result.state).toBe('released')
    await flush()
    // Exactly one model-facing outcome: the tool result, never a second notice.
    expect(delivered).toEqual([])
    dispose()
  })

  it('delivers one outcome when a release is consumed and the read later rejects', async () => {
    /** @type {(error: any) => void} */
    let rejectStatus = () => {}
    const gate = new Promise((_resolve, reject) => {
      rejectStatus = reject
    })
    const { ctx, client, agent, delivered, dispose } = mount({ status: () => gate })

    const pending = subscribe(ctx, agent)
    client.push(releasedEvent())
    await delay(20)
    expect(delivered).toEqual([])

    rejectStatus(Object.assign(new Error('lease broker connection closed'), { code: 'transport' }))
    const result = await pending
    expect(result.state).toBe('released')
    await flush()
    expect(delivered).toEqual([])
    dispose()
  })

  it('turns an in-flight subscription into a reset when the client is closed mid-dial', async () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    /** @type {((socket: any) => void)[]} */
    const dials = []
    const client = createLeaseClient({
      socketPath: '/fake/weir-editlockd.sock',
      connect: () => new Promise((resolve) => {
        dials.push(resolve)
      }),
      spawnDaemon: () => null,
      timeoutMs: 200,
      connectRetryMs: 2,
      connectRetryBudgetMs: 20,
    })
    let resets = 0
    client.onReset(() => {
      resets += 1
    })
    /** @type {{ text: string }[]} */
    const delivered = []
    const plugin = createFileLeasePlugin({
      client,
      ownerOf: () => OWNER,
      deliver: (_agent, text) => {
        delivered.push({ text })
        return true
      },
    })
    const agent = createAgent(OWNER.session)
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)

    const pending = subscribe(ctx, agent)
    await waitFor(() => dials.length === 1, 'the first dial')
    client.close()
    expect(resets).toBe(1)

    const late = createSocket()
    dials[0](late)
    const result = await pending
    // The transport ended before any handshake, so the watch can never report
    // `watching`: the terminal outcome is a reset, reported by the tool itself.
    expect(result.state).toBe('reset')
    expect(late.closed).toBe(true)
    expect(late.frames).toEqual([])
    expect(client.connectionState()).toBe('unavailable')
    await flush()
    expect(delivered).toEqual([])

    // Nothing succeeds after close, and the one reset is not repeated.
    const after = await client.status({ path: TARGET }).catch((error) => error)
    expect(after?.code).toBe('transport')
    expect(resets).toBe(1)
    dispose()
  })

  it('settles an in-flight watch immediately when close lands on a dial that never returns', async () => {
    const agents = new Map()
    const ctx = createCtx(agents)
    let dials = 0
    const client = createLeaseClient({
      socketPath: '/fake/weir-editlockd.sock',
      connect: () => {
        dials += 1
        return new Promise(() => {})
      },
      spawnDaemon: () => null,
      timeoutMs: 200,
      connectRetryMs: 2,
      connectRetryBudgetMs: 20,
    })
    let resets = 0
    client.onReset(() => {
      resets += 1
    })
    /** @type {{ text: string }[]} */
    const delivered = []
    const plugin = createFileLeasePlugin({
      client,
      ownerOf: () => OWNER,
      deliver: (_agent, text) => {
        delivered.push({ text })
        return true
      },
    })
    const agent = createAgent(OWNER.session)
    agents.set(OWNER.session, agent)
    const dispose = plugin.apply(ctx)

    const pending = subscribe(ctx, agent)
    await waitFor(() => dials === 1, 'the never-returning dial')
    client.close()
    expect(resets).toBe(1)

    // The watch settles now, without the dial ever resolving or rejecting.
    const settled = await Promise.race([pending, delay(500).then(() => 'timeout')])
    expect(settled).not.toBe('timeout')
    if (settled === 'timeout') return
    expect(settled.state).toBe('reset')
    expect(client.connectionState()).toBe('unavailable')

    // A follow-up acquire is refused immediately instead of hanging too.
    const after = await Promise.race([
      client.acquire(OWNER, [TARGET], CWD).catch((error) => error),
      delay(500).then(() => 'timeout'),
    ])
    expect(after).not.toBe('timeout')
    if (after === 'timeout') return
    expect(after?.code).toBe('transport')

    await flush()
    expect(delivered).toEqual([])
    expect(resets).toBe(1)
    dispose()
  })
})
