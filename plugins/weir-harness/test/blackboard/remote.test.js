// Session blackboard remote tests (design D8): the pinned wire contract the
// parallel panel lane builds against — list/read/apply/write/remove shapes,
// the acting-session identity, the shared arbitration kernel (a panel user
// never bypasses the write-token protocol), the typed failures, the
// hand-written typert contribution, and the inert host apply when typert is
// absent. Real kernel, injected bridge — no runtime.
import { describe, expect, it } from '../helpers.js'
import { createBlackboardKernel } from '../../src/blackboard/kernel.js'
import {
  BLACKBOARD_REMOTE_METHODS,
  BLACKBOARD_REMOTE_NAMESPACE,
  BLACKBOARD_REMOTE_SERVICE_KEY,
  BlackboardRemoteError,
  apply as remoteApply,
  blackboardRemoteBridge,
  blackboardRemoteContribution,
  createBlackboardRemoteService,
  feedBlackboardRemoteBridge,
} from '../../src/blackboard/remote.js'

const TTL = 60_000
const AGENT = { id: 'root-session', session: { id: 'root-session', header: { delegationDepth: 0 } } }

/** A bridge over one real kernel whose boardOf/ttlMs mimic the plugin faces. */
function makeBridge({ ttlMs = () => TTL } = {}) {
  const kernel = createBlackboardKernel()
  return {
    kernel,
    faces: {
      kernel,
      boardOf: (agent) => (agent?.session?.header?.delegationDepth ?? 0) === 0 ? agent.id : agent.session?.header?.parentSession,
      ttlMs,
    },
  }
}

const SUMMARY = 'the fact; took two searches; re-verify: ls packages'
const ENTRY = { key: 'probe.key', entryType: 'map', summary: SUMMARY, content: 'full content' }

function serviceOf(bridge) {
  return createBlackboardRemoteService({ bridge: () => bridge.faces })
}

describe('remote list/read (pinned wire shapes, zero content at the aggregate layer)', () => {
  it('list returns exactly the pinned entry fields, filtered by type and query', async () => {
    const bridge = makeBridge()
    bridge.kernel.write('root-session', { holderId: 'root-session', ...ENTRY, ttlMs: TTL })
    bridge.kernel.write('root-session', { holderId: 'root-session', key: 'dead.key', entryType: 'deadend', summary: 'nope', content: 'x', ttlMs: TTL })
    const service = serviceOf(bridge)
    const listed = (await service.list(AGENT, {}))
    expect(Object.keys(listed)).toEqual(['entries'])
    expect(listed.entries).toHaveLength(2)
    const row = listed.entries.find((entry) => entry.key === 'probe.key')
    expect(Object.keys(row).sort()).toEqual(['entryType', 'key', 'readCount', 'subscribeCount', 'summary', 'updatedAt'])
    expect(row.summary).toEqual(SUMMARY)
    expect(row.entryType).toBe('map')
    expect('content' in row).toBe(false)
    const typed = (await service.list(AGENT, { type: 'deadend' }))
    expect(typed.entries.map((entry) => entry.key)).toEqual(['dead.key'])
    const queried = (await service.list(AGENT, { query: 'VERIFY probe' }))
    expect(queried.entries.map((entry) => entry.key)).toEqual(['probe.key'])
  })

  it('read returns content per found key and treats unknown keys as values', async () => {
    const bridge = makeBridge()
    bridge.kernel.write('root-session', { holderId: 'root-session', ...ENTRY, ttlMs: TTL })
    const service = serviceOf(bridge)
    const result = (await service.read(AGENT, { keys: ['probe.key', 'ghost'] }))
    expect(Object.keys(result)).toEqual(['entries'])
    expect(result.entries).toHaveLength(1)
    const row = result.entries[0]
    expect(row.content).toBe('full content')
    expect(row.summary).toEqual(SUMMARY)
    expect(typeof row.updatedAt).toBe('number')
    // Audit reads through the remote NEVER count — only the agent tool's
    // reads are usage evidence (a user inspecting an entry is auditing).
    expect(bridge.kernel.entriesOf('root-session')[0].readCount).toBe(0)
  })

  it('reads are session-scoped: a child agent resolves its root board', async () => {
    const bridge = makeBridge()
    bridge.kernel.write('root-session', { holderId: 'root-session', ...ENTRY, ttlMs: TTL })
    const child = { id: 'child', session: { id: 'child', header: { delegationDepth: 1, parentSession: 'root-session' } } }
    expect((await serviceOf(bridge).list(child, {})).entries).toHaveLength(1)
  })
})

describe('remote apply/write/remove (the panel shares the agents\' arbitration kernel)', () => {
  it('apply grants an opaque token with an expiry; write then consumes it and reports the revision', async () => {
    const bridge = makeBridge()
    const service = serviceOf(bridge)
    const acquired = (await service.apply(AGENT, { key: 'probe.key' }))
    expect(acquired.acquired).toBe(true)
    expect(typeof acquired.token).toBe('string')
    expect(acquired.token.length).toBeGreaterThan(0)
    expect(typeof acquired.expiresAt).toBe('number')
    const written = (await service.write(AGENT, ENTRY))
    expect(written).toEqual({ ok: true, revision: 1 })
    // One-shot: the same session needs a fresh apply for the next mutation.
    const again = (await service.write(AGENT, { ...ENTRY, content: 'v2' }))
    expect(again.ok).toBe(false)
    expect(again.error).toMatch(/acquire it first/)
  })

  it('apply on a key another agent holds fails and auto-subscribes (pinned contended shape)', async () => {
    const bridge = makeBridge()
    const service = serviceOf(bridge)
    ;(await service.apply(AGENT, { key: 'probe.key' }))
    // A delegated child of the same conversation shares the root board.
    const other = { id: 'other-child', session: { id: 'other-child', header: { delegationDepth: 1, parentSession: 'root-session' } } }
    const contended = (await service.apply(other, { key: 'probe.key' }))
    expect(contended).toEqual({ acquired: false, holder: 'root-session', subscribed: true })
    // The subscription is real: the holder's write release carries the waiter.
    const released = []
    bridge.kernel.onRelease((event) => released.push(event))
    ;(await service.write(AGENT, ENTRY))
    expect(released).toHaveLength(1)
    expect(released[0].subscriberIds).toEqual(['other-child'])
  })

  it('write without authority and remove of a missing key fold into the pinned error shape', async () => {
    const bridge = makeBridge()
    const service = serviceOf(bridge)
    expect((await service.write(AGENT, ENTRY)).ok).toBe(true)
    const removed = (await service.remove(AGENT, { key: 'ghost' }))
    expect(removed).toEqual({ ok: false, error: 'blackboard key "ghost" does not exist' })
    // The create consumed the token: the same session needs a fresh apply first.
    const noAuthority = (await service.remove(AGENT, { key: 'probe.key' }))
    expect(noAuthority.ok).toBe(false)
    expect(noAuthority.error).toMatch(/not held by this session/)
  })

  it('remove requires a live apply first and reports ok on success', async () => {
    const bridge = makeBridge()
    const service = serviceOf(bridge)
    ;(await service.write(AGENT, ENTRY))
    const blocked = (await service.remove(AGENT, { key: 'probe.key' }))
    expect(blocked.ok).toBe(false)
    ;(await service.apply(AGENT, { key: 'probe.key' }))
    expect((await service.remove(AGENT, { key: 'probe.key' }))).toEqual({ ok: true })
    expect(bridge.kernel.list('root-session')).toEqual({ entries: [], total: 0 })
  })

  it('a bad entryType or summary surfaces as the pinned error shape, never a throw', async () => {
    const bridge = makeBridge()
    const service = serviceOf(bridge)
    const badType = (await service.write(AGENT, { ...ENTRY, entryType: 'banana' }))
    expect(badType.ok).toBe(false)
    expect(badType.error).toMatch(/entryType must be one of/)
    const dogma = (await service.write(AGENT, { ...ENTRY, summary: '  ' }))
    expect(dogma.ok).toBe(false)
    expect(dogma.error).toMatch(/summary/)
  })

  it('apply uses the bridge TTL live (settings parity with the agent tools)', async () => {
    const bridge = makeBridge({ ttlMs: () => 2 * 60_000 })
    const service = serviceOf(bridge)
    const before = Date.now()
    const acquired = (await service.apply(AGENT, { key: 'probe.key' }))
    expect(acquired.expiresAt).toBeGreaterThanOrEqual(before + 2 * 60_000)
  })
})

describe('remote typed failures and the contribution', () => {
  it('an unmounted bridge is the explicit bridge-absent error', async () => {
    const service = createBlackboardRemoteService({ bridge: () => null })
    for (const [method, args] of [['list', {}], ['read', { keys: [] }], ['apply', { key: 'k' }]]) {
      let caught
      try { (await service[method](AGENT, args)) } catch (error) { caught = error }
      expect(caught).toBeInstanceOf(BlackboardRemoteError)
      expect(caught.code).toBe('bridge-absent')
    }
    expect((await service.write(AGENT, ENTRY)).ok).toBe(false)
    expect((await service.remove(AGENT, { key: 'k' })).ok).toBe(false)
  })

  it('an agent without a usable session identity is the explicit unknown-session error', async () => {
    const bridge = makeBridge()
    let caught
    try { (await serviceOf(bridge).list({ id: '' }, {})) } catch (error) { caught = error }
    expect(caught).toBeInstanceOf(BlackboardRemoteError)
    expect(caught.code).toBe('unknown-session')
  })

  it('requestPromotion asks the bridge face and markPromoted marks through the shared kernel', async () => {
    const bridge = makeBridge()
    const requested = []
    const faces = { ...bridge.faces, requestPromotion: (agent) => { requested.push(agent); return { requested: true, channel: 'steer' } } }
    const service = createBlackboardRemoteService({ bridge: () => faces })
    expect((await service.requestPromotion(AGENT, {}))).toEqual({ ok: true })
    expect(requested).toEqual([AGENT])
    // A bridge without the face (an older blackboard plugin) folds the explicit error.
    expect((await createBlackboardRemoteService({ bridge: () => bridge.faces }).requestPromotion(AGENT, {}))).toEqual({ ok: false, error: 'the blackboard bridge does not offer promotion requests' })
    // markPromoted: fresh mark, already-promoted report, missing-key error.
    bridge.kernel.write('root-session', { holderId: 'root-session', ...ENTRY, ttlMs: TTL })
    expect((await service.markPromoted(AGENT, { key: 'probe.key', destination: 'docs/spikes.md' }))).toEqual({ ok: true, destination: 'docs/spikes.md' })
    expect((await service.markPromoted(AGENT, { key: 'probe.key', destination: 'runtime-map' }))).toEqual({ ok: true, destination: 'docs/spikes.md', alreadyPromoted: true })
    expect((await service.markPromoted(AGENT, { key: 'ghost', destination: 'docs/spikes.md' }))).toEqual({ ok: false, error: 'blackboard key "ghost" does not exist' })
  })

  it('a promoted entry refuses apply with the explicit promoted shape; write/remove fold the promoted error', async () => {
    const bridge = makeBridge()
    const service = serviceOf(bridge)
    bridge.kernel.write('root-session', { holderId: 'root-session', ...ENTRY, ttlMs: TTL })
    bridge.kernel.markPromoted('root-session', { key: 'probe.key', destination: 'agents-pointer' })
    expect((await service.apply(AGENT, { key: 'probe.key' }))).toEqual({ acquired: false, promoted: true, destination: 'agents-pointer' })
    const written = (await service.write(AGENT, { ...ENTRY, content: 'v2' }))
    expect(written.ok).toBe(false)
    expect(written.error).toMatch(/promoted \(agents-pointer\) and read-only/)
    const removed = (await service.remove(AGENT, { key: 'probe.key' }))
    expect(removed.ok).toBe(false)
    expect(removed.error).toMatch(/promoted \(agents-pointer\) and read-only/)
    // The list wire row carries the promoted marker.
    const row = (await service.list(AGENT, {})).entries[0]
    expect(row.promoted.destination).toBe('agents-pointer')
    expect(typeof row.promoted.at).toBe('number')
  })

  it('a failing ensureRegistered gate blocks every call before any face resolves', async () => {
    const bridge = makeBridge()
    const service = createBlackboardRemoteService({ bridge: () => bridge.faces, ensureRegistered: () => false })
    let caught
    try { (await service.list(AGENT, {})) } catch (error) { caught = error }
    expect(caught.code).toBe('channel-unavailable')
  })

  it('the hand-written contribution pins the wire contract: namespace, the seven agent-lookup verbs plus the scope-free resolve', async () => {
    const contribution = blackboardRemoteContribution()
    expect(contribution.package).toBe('weir-blackboard')
    expect(contribution.face).toBe('host')
    expect(contribution.invocations.map((invocation) => invocation.method)).toEqual([...BLACKBOARD_REMOTE_METHODS, 'resolve'])
    for (const invocation of contribution.invocations.slice(0, BLACKBOARD_REMOTE_METHODS.length)) {
      expect(invocation.namespace).toBe(BLACKBOARD_REMOTE_NAMESPACE)
      expect(invocation.service).toBe(BLACKBOARD_REMOTE_SERVICE_KEY)
      expect(invocation.invocation).toEqual({ kind: 'direct' })
      expect(invocation.scope).toEqual({ context: 'agent', wire: 'agentId' })
      expect(invocation.parameters).toEqual([
        { name: 'agent', wire: 'agentId', source: 'lookup', lookup: 'agent', codec: { mode: 'src-json' } },
        { name: 'args', wire: 'args', source: 'json', codec: { mode: 'src-json' } },
      ])
      expect(invocation.result).toEqual({ mode: 'src-json' })
    }
    // resolve is the eighth invocation and deliberately breaks the shared
    // shape: NO scope, NO agent lookup — the browsing session id crosses as
    // a bare JSON `agentId` (a subagent-owned session cannot pass the lookup).
    const resolve = contribution.invocations[BLACKBOARD_REMOTE_METHODS.length]
    expect(resolve.namespace).toBe(BLACKBOARD_REMOTE_NAMESPACE)
    expect(resolve.service).toBe(BLACKBOARD_REMOTE_SERVICE_KEY)
    expect(resolve.invocation).toEqual({ kind: 'direct' })
    expect('scope' in resolve).toBe(false)
    expect(resolve.parameters).toEqual([
      { name: 'sessionId', wire: 'agentId', source: 'json', codec: { mode: 'src-json' } },
    ])
    expect(resolve.result).toEqual({ mode: 'src-json' })
  })
})


describe('remote resolve (the panel root resolution: no lookup, a bare JSON session id)', () => {
  it('answers the bridge rootOf face and degrades to the browsing id without the face or on a bad face value', async () => {
    const bridge = makeBridge()
    const withRoot = createBlackboardRemoteService({ bridge: () => ({ ...bridge.faces, rootOf: async (id) => (id === 'child' ? 'root-session' : id) }) })
    expect((await withRoot.resolve('child'))).toEqual({ sessionId: 'root-session' })
    expect((await withRoot.resolve('root-session'))).toEqual({ sessionId: 'root-session' })
    // A bridge without the face (an older blackboard plugin) degrades to the browsing id.
    expect((await serviceOf(bridge).resolve('child'))).toEqual({ sessionId: 'child' })
    // A face returning an unusable id falls back to the browsing id.
    const garbage = createBlackboardRemoteService({ bridge: () => ({ ...bridge.faces, rootOf: async () => '' }) })
    expect((await garbage.resolve('child'))).toEqual({ sessionId: 'child' })
  })

  it('surfaces the typed failures: bridge-absent, unknown-session, channel-unavailable', async () => {
    const absent = createBlackboardRemoteService({ bridge: () => null })
    let caught
    try { (await absent.resolve('child')) } catch (error) { caught = error }
    expect(caught).toBeInstanceOf(BlackboardRemoteError)
    expect(caught.code).toBe('bridge-absent')
    const bridge = makeBridge()
    for (const bad of ['', 42, null, undefined]) {
      let badCaught
      try { (await serviceOf(bridge).resolve(bad)) } catch (error) { badCaught = error }
      expect(badCaught).toBeInstanceOf(BlackboardRemoteError)
      expect(badCaught.code).toBe('unknown-session')
    }
    const gated = createBlackboardRemoteService({ bridge: () => bridge.faces, ensureRegistered: () => false })
    let channelCaught
    try { (await gated.resolve('child')) } catch (error) { channelCaught = error }
    expect(channelCaught.code).toBe('channel-unavailable')
  })
})

describe('module bridge feed (single-mount lifecycle pin)', () => {
  it('an unfed bridge is null; a fed bridge serves its faces until its own unregister', () => {
    const bridge = makeBridge()
    expect(blackboardRemoteBridge()).toBeNull()
    const unregister = feedBlackboardRemoteBridge(bridge.faces)
    try {
      expect(blackboardRemoteBridge()).toBe(bridge.faces)
    } finally {
      unregister()
    }
    expect(blackboardRemoteBridge()).toBeNull()
  })
})

describe('module bridge feed (multi-mount ownership: two live mounts, one serving)', () => {
  // The production steady state: two eagerly-mounted presets feed the same
  // module bridge, and their mounts share ONE kernel (the runtime-global
  // durable registry). boardOf records which mount's faces served the call.
  const mountPair = () => {
    const kernel = createBlackboardKernel()
    const servedBy = []
    const facesOf = (owner) => ({
      kernel,
      boardOf: (agent) => {
        servedBy.push(owner)
        return (agent?.session?.header?.delegationDepth ?? 0) === 0 ? agent.id : agent.session?.header?.parentSession
      },
      ttlMs: () => TTL,
    })
    return { kernel, servedBy, facesA: facesOf('A'), facesB: facesOf('B') }
  }

  it('disposing the serving feed restores the previous live feed; the last dispose empties the slot', async () => {
    const { facesA, facesB } = mountPair()
    const service = createBlackboardRemoteService() // the default module bridge
    const offA = feedBlackboardRemoteBridge(facesA)
    const offB = feedBlackboardRemoteBridge(facesB)
    try {
      expect(blackboardRemoteBridge()).toBe(facesB) // the latest live feed serves
      offB() // the serving mount disposes while its sibling lives
      expect(blackboardRemoteBridge()).toBe(facesA)
      offA() // no live feed remains: the slot empties and calls fail bridge-absent
      expect(blackboardRemoteBridge()).toBeNull()
      let caught
      try { (await service.list(AGENT, {})) } catch (error) { caught = error }
      expect(caught).toBeInstanceOf(BlackboardRemoteError)
      expect(caught.code).toBe('bridge-absent')
    } finally {
      offA()
      offB()
    }
  })

  it('a non-serving feed disposes without disturbing the serving feed', () => {
    const { facesA, facesB } = mountPair()
    const offA = feedBlackboardRemoteBridge(facesA)
    const offB = feedBlackboardRemoteBridge(facesB)
    try {
      offA() // out of order: the older feed leaves while B holds the slot
      expect(blackboardRemoteBridge()).toBe(facesB)
      offB()
      expect(blackboardRemoteBridge()).toBeNull()
    } finally {
      offA()
      offB()
    }
  })

  it('a repeated unregister is a no-op and cannot erase the restored feed', () => {
    const { facesA, facesB } = mountPair()
    const offA = feedBlackboardRemoteBridge(facesA)
    const offB = feedBlackboardRemoteBridge(facesB)
    try {
      offB()
      offB() // idempotent: the second call leaves the slot state untouched
      expect(blackboardRemoteBridge()).toBe(facesA)
      offA()
      offA()
      expect(blackboardRemoteBridge()).toBeNull()
    } finally {
      offA()
      offB()
    }
  })

  it('service level: two mounts share the kernel; disposing the serving mount keeps list resolving against the survivor', async () => {
    const { kernel, servedBy, facesA, facesB } = mountPair()
    kernel.write('root-session', { holderId: 'root-session', ...ENTRY, ttlMs: TTL })
    const service = createBlackboardRemoteService() // the default module bridge
    const offA = feedBlackboardRemoteBridge(facesA)
    const offB = feedBlackboardRemoteBridge(facesB)
    try {
      expect((await service.list(AGENT, {})).entries.map((entry) => entry.key)).toEqual(['probe.key'])
      expect(servedBy).toEqual(['B'])
      // The serving mount disposes while its sibling lives: list must resolve
      // against the survivor's faces — never bridge-absent — and the shared
      // board state crosses the handover untouched.
      offB()
      const listed = await service.list(AGENT, {})
      expect(listed.entries.map((entry) => entry.key)).toEqual(['probe.key'])
      expect(servedBy).toEqual(['B', 'A'])
    } finally {
      offA()
      offB()
    }
  })
})

describe('host-layer apply (inert without typert, bound + registered with it)', () => {
  it('stays inert with a warning when typert is missing or lacks register', async () => {
    const warnings = []
    remoteApply({ get: () => { throw new Error('no typert service') }, logger: { warn: (text) => warnings.push(text) }, root: { reflect: { provide() {} } } })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/typert service lookup failed/)
    const missing = []
    remoteApply({ get: () => ({}), logger: { warn: (text) => missing.push(text) }, root: { reflect: { provide() {} } } })
    expect(missing).toHaveLength(1)
    expect(missing[0]).toMatch(/typert service is unavailable/)
  })

  it('provides the frozen typertRemote binding on the host root and registers the contribution', async () => {
    const registrations = []
    const provided = new Map()
    const typert = {
      register: (contribution) => { registrations.push(contribution) },
      local: { get: () => undefined },
    }
    remoteApply({ get: (name) => (name === 'typert' ? typert : undefined), logger: { warn() {} }, root: { reflect: { provide: (key, service) => provided.set(key, service) } } })
    expect(registrations).toHaveLength(1)
    const service = provided.get(BLACKBOARD_REMOTE_SERVICE_KEY)
    expect(service).toBeTruthy()
    expect(Object.isFrozen(service)).toBe(true)
    expect(service.typertRemote.namespace).toBe(BLACKBOARD_REMOTE_NAMESPACE)
    expect(service.typertRemote.serviceKey).toBe(BLACKBOARD_REMOTE_SERVICE_KEY)
    expect(service.typertRemote.service).toBe(service)
  })

  it('a registration that throws but leaves the endpoints live is success, not a warning', async () => {
    const warnings = []
    const typert = {
      register: () => { throw new Error('duplicate package face') },
      local: { get: (endpoint) => (endpoint === `${BLACKBOARD_REMOTE_NAMESPACE}/list` ? {} : undefined) },
    }
    remoteApply({ get: () => typert, logger: { warn: (text) => warnings.push(text) }, root: { reflect: { provide() {} } } })
    expect(warnings).toHaveLength(0)
  })
})


it('remote lineage round-trips while filtered wire lists still expose only entries', async () => {
  const service = serviceOf(makeBridge())
  expect(await service.write(AGENT, ENTRY)).toEqual({ ok: true, revision: 1 })
  const newer = { ...ENTRY, key: 'new-result', supersedes: [ENTRY.key] }
  expect(await service.write(AGENT, newer)).toEqual({ ok: true, revision: 1 })
  const listing = await service.list(AGENT, { query: 'probe' })
  expect(Object.keys(listing)).toEqual(['entries'])
  expect(listing.entries[0].supersededBy).toEqual(['new-result'])
  expect(Object.hasOwn(listing.entries[0], 'content')).toBe(false)
  const { entries: [older, latest] } = await service.read(AGENT, { keys: [ENTRY.key, newer.key] })
  expect(older.supersededBy).toEqual([newer.key])
  expect(latest.supersedes).toEqual([ENTRY.key])
  expect(latest.content).toBe(ENTRY.content)
  await service.apply(AGENT, { key: newer.key })
  expect(await service.write(AGENT, { ...newer, supersedes: [] })).toEqual({ ok: true, revision: 2 })
  const { entries } = await service.list(AGENT, {})
  expect(entries.every(row => !('supersedes' in row) && !('supersededBy' in row))).toBe(true)
})
