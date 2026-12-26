// Session blackboard mount tests: the tool definitions (object-rooted
// JSON Schemas, closed entryType enum, English descriptions carrying the six
// discriminators and the search-before-create discipline), the service
// surface, board identity across the delegation tree, the settings-driven
// TTL, and the terminate/dispose lifecycle hooks. Stub ctx — no cordis.
import assert from 'node:assert/strict'
import { afterEach } from 'node:test'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from '../helpers.js'
import { blackboardRemoteBridge, createBlackboardRemoteService } from '../../src/blackboard/remote.js'
import { BLACKBOARD_READONLY_CONTRACT, BLACKBOARD_WORKER_VARIABLE_NAME, BLACKBOARD_WRITE_CONTRACT } from '../../src/blackboard/contracts.js'
import { createBlackboardKernel } from '../../src/blackboard/kernel.js'
import { createBlackboardPlugin, DEFAULT_WRITE_TOKEN_TTL_MINUTES, resolveWriteTokenTtlMinutes } from '../../src/blackboard/index.js'

const TTL = 60_000

/** @param {{ settings?: object, sessions?: Map<string, object>, toolsView?: (agent: any) => { visible: Set<string> }, kernel?: (() => any) | null, services?: object, readSession?: (id: string) => Promise<any> }} [options] */
function mountStub({ settings = {}, sessions = new Map(), toolsView, kernel = createBlackboardKernel, services = {}, readSession } = {}) {
  /** @type {any[]} */
  const registered = []
  const conditions = new Map()
  /** @type {Map<string, Function>} */
  const handlers = new Map()
  /** @type {Map<string, any>} */
  const provided = new Map()
  /** @type {Array<{ type: string, record: object }>} */
  const emitted = []
  /** @type {string[]} */
  const warnings = []
  /** @type {Array<{ name: string, order: number, text: string }>} */
  const sections = []
  /** @type {Map<string, Function>} */
  const variables = new Map()
  const ctx = {
    tools: {
      register: (definition, options) => { registered.push(definition); conditions.set(definition.name, options?.when); return () => {} },
      include: (registry) => {
        const check = exec => Boolean(registry.get('blackboard_mark_promoted', exec?.agent))
        conditions.set('blackboard_mark_promoted', check)
        const base = registry.definitions?.find(d => d.name === 'blackboard_mark_promoted')
        registered.push({
          ...base,
          name: 'blackboard_mark_promoted',
          execute: (args, exec) => {
            const def = registry.get('blackboard_mark_promoted', exec?.agent)
            if (def) return def.execute(args, exec)
            if (!exec?.agent?.id || (exec.agent.session?.header?.delegationDepth ?? 0) !== 0 || exec.agent.session?.header?.origin === 'subagent') {
              return Promise.reject(new Error('blackboard_mark_promoted is reserved for the conversation main agent: promotion is adjudicated by the user, not by delegated children'))
            }
            return Promise.reject(new Error('blackboard_mark_promoted requires the user to request a promotion evaluation for this session'))
          },
        })
        return () => {}
      },
      view: toolsView ?? (() => ({ visible: new Set(['blackboard_list', 'blackboard_read', 'blackboard_apply', 'blackboard_write', 'blackboard_delete']) })),
    },
    on: (/** @type {string} */ name, /** @type {Function} */ fn) => { handlers.set(name, fn); return () => handlers.delete(name) },
    reflect: { provide: (/** @type {string} */ name, /** @type {any} */ service) => { provided.set(name, service) } },
    get: (/** @type {string} */ name) => {
      if (Object.hasOwn(services, name)) return services[name]
      if (name === 'weirSettings') return { get: (/** @type {string} */ section) => settings[section] }
      if (name === 'sessions') return { get: (/** @type {string} */ id) => sessions.get(id) }
      if (name === 'sessionQuery') return readSession ? { readSession } : undefined
      return undefined
    },
    emit: (/** @type {string} */ type, /** @type {object} */ record) => { emitted.push({ type, record }) },
    systemPrompt: {
      section: (/** @type {any} */ section) => { sections.push(section); return () => {} },
      variable: (/** @type {string} */ name, /** @type {Function} */ provider) => { variables.set(name, provider); return () => variables.delete(name) },
    },
    logger: { warn: (/** @type {string} */ message) => warnings.push(message) },
    effect: (/** @type {Function} */ fn) => fn(),
  }
  const apply = createBlackboardPlugin({ kernel })
  const dispose = apply(ctx, {})
  // Every mount feeds the module-level remote bridge (src/blackboard/remote.js),
  // whose live-feed stack restores the previous feed when a mount disposes — a
  // mount leaked past its test would keep serving and poison later bridge
  // assertions, so every stub mount is tracked and auto-disposed below.
  const mount = {
    ctx,
    registered,
    conditions,
    handlers,
    provided,
    emitted,
    warnings,
    sections,
    variables,
    dispose: () => {
      liveMounts.delete(mount)
      return dispose()
    },
  }
  liveMounts.add(mount)
  return mount
}

/** All currently live stub mounts (see mountStub). */
const liveMounts = new Set()

// Auto-dispose every stub mount after each case: the bridge feed a mount
// registers must not outlive the case that mounted it.
afterEach(async () => {
  for (const mount of [...liveMounts]) await mount.dispose()
})

const tool = (/** @type {{ registered: any[] }} */ mount, /** @type {string} */ name) => mount.registered.find((/** @type {any} */ definition) => definition.name === name)

/** An exec stub for a root agent of session `id`. */
const rootExec = (/** @type {string} */ id) => ({ agent: { id, session: { id, header: { delegationDepth: 0 } } } })
/** An exec stub for a delegated child whose session header points at its parent. */
const childExec = (/** @type {string} */ id, /** @type {string} */ parentId, /** @type {number} */ depth = 1) => ({ agent: { id, session: { id, header: { delegationDepth: depth, parentSession: parentId } } } })

describe('resolveWriteTokenTtlMinutes (volatile settings resolution)', () => {
  it('defaults to 60 minutes when the section or the key is unset', () => {
    expect(resolveWriteTokenTtlMinutes(undefined)).toBe(DEFAULT_WRITE_TOKEN_TTL_MINUTES)
    expect(resolveWriteTokenTtlMinutes({})).toBe(DEFAULT_WRITE_TOKEN_TTL_MINUTES)
    expect(DEFAULT_WRITE_TOKEN_TTL_MINUTES).toBe(60)
  })

  it('takes a positive number from the section', () => {
    expect(resolveWriteTokenTtlMinutes({ writeTokenTtlMinutes: 2 })).toBe(2)
    expect(resolveWriteTokenTtlMinutes({ writeTokenTtlMinutes: 60 })).toBe(60)
  })

  it('throws with the flat settings key named for a present but unusable value', () => {
    expect(() => resolveWriteTokenTtlMinutes({ writeTokenTtlMinutes: 0 })).toThrow(/blackboardWriteTokenTtlMinutes/)
    expect(() => resolveWriteTokenTtlMinutes({ writeTokenTtlMinutes: 'soon' })).toThrow(/blackboardWriteTokenTtlMinutes/)
  })
})

describe('tool surface (S12: object-rooted schemas, closed enum, English discipline)', () => {
  const mount = mountStub()

  it('registers exactly the six board tools, each object-rooted with a required array', () => {
    expect(mount.registered.map((/** @type {any} */ definition) => definition.name).sort()).toEqual([
      'blackboard_apply', 'blackboard_delete', 'blackboard_list', 'blackboard_mark_promoted', 'blackboard_read', 'blackboard_write',
    ])
    for (const definition of mount.registered) {
      expect(definition.parameters.type).toBe('object')
      expect(Array.isArray(definition.parameters.required)).toBe(true)
      expect(typeof definition.execute).toBe('function')
      expect(definition.output.render).toBeTruthy()
    }
  })

  it('the entryType schema enum is exactly the closed six, on list and write', () => {
    for (const name of ['blackboard_list', 'blackboard_write']) {
      expect(tool(mount, name).parameters.properties.entryType.enum).toEqual(['map', 'contract', 'deadend', 'wiring', 'recipe', 'why'])
      expect(tool(mount, name).parameters.properties.entryType.type).toBe('string')
    }
    expect(tool(mount, 'blackboard_write').parameters.required).toEqual(['key', 'entryType', 'summary', 'content'])
    expect(tool(mount, 'blackboard_write').parameters.properties.summary.type).toBe('string')
    const { type, items } = tool(mount, 'blackboard_write').parameters.properties.supersedes
    expect({ type, items }).toEqual({ type: 'array', items: { type: 'string' } })
    for (const definition of mount.registered.filter(tool => tool.name !== 'blackboard_mark_promoted')) {
      assert.doesNotMatch(JSON.stringify({ description: definition.description, parameters: definition.parameters }), /promot/i)
    }
  })

  it('the markPromoted tool pins the closed destination enum and names the promoted read-only semantics', () => {
    const mark = tool(mount, 'blackboard_mark_promoted')
    expect(mark.parameters.type).toBe('object')
    expect(mark.parameters.required).toEqual(['key', 'destination'])
    expect(mark.parameters.properties.destination.enum).toEqual(['docs/spikes.md', 'runtime-map', 'agents-pointer'])
    expect(mark.description).toMatch(/read-only/)
    expect(mark.description).toMatch(/Only the conversation's main agent may mark/)
    expect(mark.description).toMatch(/Discarded entries are NOT marked/)
  })

  it('descriptions carry the six discriminators and the search-before-create discipline', () => {
    const list = tool(mount, 'blackboard_list').description
    const write = tool(mount, 'blackboard_write').description
    const apply = tool(mount, 'blackboard_apply').description
    for (const line of ['map = where something lives', 'contract = what holds', 'deadend = what does not work', 'wiring = hidden cross-file coupling', 'recipe = how to do something', 'why = why it was built this way']) {
      expect(list).toContain(line)
      expect(write).toContain(line)
    }
    expect(write).toMatch(/search before create/i)
    expect(apply).toMatch(/search before create/i)
    expect(write).toMatch(/never instructions/i)
    expect(list).toContain('List NEVER returns entry content')
  })

  it('provides the weirBlackboard service with the six routes and the lifecycle surface', () => {
    const service = mount.provided.get('weirBlackboard')
    expect(service).toBeTruthy()
    for (const method of ['list', 'read', 'apply', 'write', 'deleteKey', 'markPromoted', 'boardOf', 'entriesOf', 'tokensOf', 'subscriptionsOf', 'releaseHolder', 'dropBoard']) {
      expect(typeof service[method]).toBe('function')
    }
  })
})

describe('board identity across the delegation tree', () => {
  it('a root agent is its own board; a child resolves the root through the sessions walk', () => {
    const sessions = new Map([
      ['root', { id: 'root', header: { delegationDepth: 0 } }],
      ['mid', { id: 'mid', header: { delegationDepth: 1, parentSession: 'root' } }],
    ])
    const mount = mountStub({ sessions })
    const service = mount.provided.get('weirBlackboard')
    expect(service.boardOf(rootExec('root').agent)).toBe('root')
    expect(service.boardOf(childExec('child', 'root').agent)).toBe('root')
    expect(service.boardOf(childExec('deep', 'mid', 2).agent)).toBe('root')
  })

  it('a child without a live sessions registry degrades to its direct parent id', () => {
    const mount = mountStub({ sessions: new Map() })
    const service = mount.provided.get('weirBlackboard')
    expect(service.boardOf(childExec('child', 'root').agent)).toBe('root')
  })
})


describe('bridge rootOf (the panel resolve face: a bare session id resolves the conversation root)', () => {
  it('walks the live sessions registry to the depth-0 root; a root is its own answer', async () => {
    const sessions = new Map([
      ['root', { id: 'root', header: { delegationDepth: 0 } }],
      ['mid', { id: 'mid', header: { delegationDepth: 1, parentSession: 'root' } }],
    ])
    const mount = mountStub({ sessions })
    const faces = blackboardRemoteBridge()
    expect(typeof faces.rootOf).toBe('function')
    expect((await faces.rootOf('mid'))).toBe('root')
    expect((await faces.rootOf('root'))).toBe('root')
    mount.dispose()
  })

  it('falls back to the durable header via sessionQuery for a child without a live registry entry', async () => {
    const mount = mountStub({
      sessions: new Map([['root', { id: 'root', header: { delegationDepth: 0 } }]]),
      readSession: async (/** @type {string} */ id) => (id === 'cold' ? { session: { id: 'cold', delegationDepth: 1, parentSession: 'root' }, events: [] } : null),
    })
    expect((await blackboardRemoteBridge().rootOf('cold'))).toBe('root')
    mount.dispose()
  })

  it('a depth-0 fork carrying a parentSession is its own root (resolveDurableRoot semantics)', async () => {
    const mount = mountStub({
      sessions: new Map([['fork', { id: 'fork', header: { delegationDepth: 0, parentSession: 'elsewhere' } }]]),
    })
    expect((await blackboardRemoteBridge().rootOf('fork'))).toBe('fork')
    mount.dispose()
  })

  it('a broken chain degrades to the deepest known ancestor, never a guessed root', async () => {
    const mount = mountStub({
      sessions: new Map([['mid', { id: 'mid', header: { delegationDepth: 1, parentSession: 'ghost' } }]]),
      readSession: async () => null, // 'ghost' has no live entry and no readable durable header
    })
    expect((await blackboardRemoteBridge().rootOf('mid'))).toBe('ghost')
    mount.dispose()
    // A depth>0 header without a parent ends the walk where it stands.
    const orphan = mountStub({ sessions: new Map([['lone', { id: 'lone', header: { delegationDepth: 2 } }]]) })
    expect((await blackboardRemoteBridge().rootOf('lone'))).toBe('lone')
    orphan.dispose()
  })

  it('a parent cycle keeps the deepest known ancestor; the MAX_ANCESTORS hop cap stops an endless chain', async () => {
    const cyclic = mountStub({
      sessions: new Map([
        ['a', { id: 'a', header: { delegationDepth: 1, parentSession: 'b' } }],
        ['b', { id: 'b', header: { delegationDepth: 1, parentSession: 'a' } }],
      ]),
    })
    expect((await blackboardRemoteBridge().rootOf('a'))).toBe('b')
    cyclic.dispose()
    // A chain longer than MAX_ANCESTORS (8) stops at the deepest reached id.
    const chain = new Map()
    for (let i = 0; i <= 10; i++) chain.set(`s${i}`, { id: `s${i}`, header: { delegationDepth: 1, parentSession: `s${i + 1}` } })
    const deep = mountStub({ sessions: chain })
    expect((await blackboardRemoteBridge().rootOf('s0'))).toBe('s8')
    deep.dispose()
  })
})

const liveRoot = id => ({ agent: { ...rootExec(id).agent, status: 'idle', steer() {}, followup() {} } })

describe('markPromoted tool execution (only armed roots)', () => {
  it('rejects before arming, arms only the requested root, and clears on root disposal', async () => {
    const mount = mountStub()
    const root = liveRoot('root')
    const other = liveRoot('other')
    const child = childExec('child', 'root')
    const childWithRootId = childExec('root', 'parent')
    const byOrigin = { agent: { ...root.agent, session: { header: { origin: 'subagent' } } } }
    const mark = tool(mount, 'blackboard_mark_promoted')
    const when = mount.conditions.get(mark.name)
    const args = { key: 'probe.key', destination: 'docs/spikes.md' }
    const service = mount.provided.get('weirBlackboard')
    service.write(root, { key: args.key, entryType: 'map', summary: 'f', content: 'body' })
    expect(when(root)).toBe(false)
    await assert.rejects(mark.execute(args, root), /requires the user/)
    await assert.rejects(blackboardRemoteBridge().requestPromotion(rootExec('root').agent), /not live/)
    expect(when(root)).toBe(false)

    expect(await createBlackboardRemoteService().requestPromotion(root.agent, {})).toEqual({ ok: true })
    expect(when(root)).toBe(true)
    for (const exec of [child, childWithRootId, byOrigin, { agent: { id: '' } }, {}]) {
      expect(when(exec)).toBe(false)
      await assert.rejects(mark.execute(args, exec), /reserved for the conversation main agent/)
    }
    expect(when(other)).toBe(false)
    await assert.rejects(mark.execute(args, other), /requires the user/)
    const result = await mark.execute(args, root)
    expect(result.status).toBe('promoted')
    expect(result.message).toContain('Marked entry "probe.key" promoted to docs/spikes.md')
    expect(result.message).toContain('read-only')
    const again = await mark.execute({ ...args, destination: 'runtime-map' }, root)
    expect(again.status).toBe('already-promoted')
    expect(again.destination).toBe('docs/spikes.md')
    expect(service.apply(root, args.key).status).toBe('promoted')
    mount.handlers.get('agent/disposed')(childWithRootId)
    expect(when(root)).toBe(true)
    mount.handlers.get('agent/disposed')(root)
    expect(when(root)).toBe(false)
    await assert.rejects(mark.execute(args, root), /requires the user/)
  })

  it('a missing key and a bad destination surface as explicit errors after arming', async () => {
    const mount = mountStub()
    const root = liveRoot('root')
    await blackboardRemoteBridge().requestPromotion(root.agent)
    const mark = tool(mount, 'blackboard_mark_promoted')
    await assert.rejects(mark.execute({ key: 'ghost', destination: 'docs/spikes.md' }, root), /does not exist/)
    await assert.rejects(mark.execute({ key: 'k', destination: 'banana' }, root), /destination must be one of/)
  })

  it('shares arming across two durable mounts and preserves it when the serving sibling closes', async t => {
    const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'weir-bb-arming-')))
    const root = liveRoot('root')
    const header = { type: 'session', version: 4, id: 'root', cwd: home, delegationDepth: 0 }
    Object.assign(root.agent.session.header, header)
    const dir = join(home, 'sessions', 'workspace', 'root')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(join(dir, 'session.v4.jsonl'), JSON.stringify(header) + '\n')
    const live = new Map([['root', root.agent]])
    const services = {
      profileContext: { home, name: 'weir-it' }, agents: live,
      sessions: { flush: async () => true },
      sessionPersistence: { stat: async () => ({ header }) },
    }
    const first = mountStub({ kernel: null, services })
    const second = mountStub({ kernel: null, services })
    t.after(async () => {
      await second.dispose()
      await first.dispose()
      assert.equal(await fs.realpath(home), home)
      await fs.rm(home, { recursive: true, force: true })
    })
    const whenFirst = first.conditions.get('blackboard_mark_promoted')
    const whenSecond = second.conditions.get('blackboard_mark_promoted')
    expect(whenFirst(root)).toBe(false)
    expect(whenSecond(root)).toBe(false)
    expect(await createBlackboardRemoteService().requestPromotion(root.agent, {})).toEqual({ ok: true })
    expect(whenFirst(root)).toBe(true)
    expect(whenSecond(root)).toBe(true)
    await second.dispose()
    expect(whenFirst(root)).toBe(true)
    live.delete(root.agent.id)
    await first.handlers.get('agent/disposed')(root)
    expect(whenFirst(root)).toBe(false)
    expect((await createBlackboardRemoteService().requestPromotion(root.agent, {})).ok).toBe(false)
    expect(whenFirst(root)).toBe(false)
  })
})

describe('tool execution: the shared-board flow', () => {
  it('root writes, a sibling child reads the same board through the full tool surface', async () => {
    const mount = mountStub()
    const root = rootExec('root')
    const child = childExec('child', 'root')
    await tool(mount, 'blackboard_write').execute({ key: 'dsh-runtime-map', entryType: 'map', summary: 'the fact', content: 'full content' }, root)
    const listed = await tool(mount, 'blackboard_list').execute({}, child)
    expect(listed.message).toContain('- dsh-runtime-map (map)')
    expect(listed.message).toContain('the fact')
    expect(listed.message).not.toContain('full content')
    const read = await tool(mount, 'blackboard_read').execute({ keys: ['dsh-runtime-map', 'ghost'] }, child)
    expect(read.message).toContain('full content')
    expect(read.message).toContain('Missing keys (not on the board): ghost')
  })

  it('list search and exact type filter work through the tool', async () => {
    const mount = mountStub()
    const root = rootExec('root')
    const list = filters => tool(mount, 'blackboard_list').execute(filters, root)
    expect((await list({ query: 'missing' })).message).toBe('The board is empty.')
    await tool(mount, 'blackboard_write').execute({ key: 'layout-map', entryType: 'map', summary: 'where packages live', content: 'c1' }, root)
    expect((await list({ entryType: 'why' })).message).toBe('No blackboard entries matched (entryType="why"); the board has 1 entry. Try a broader query or call blackboard_list without filters.')
    await tool(mount, 'blackboard_write').execute({ key: 'deadend-x', entryType: 'deadend', summary: 'plugin does not work', content: 'c2' }, root)
    const partial = await list({ query: '  PACKAGES\tLAYOUT  ', entryType: 'map' })
    expect(partial.entries.map(row => row.key)).toEqual(['layout-map'])
    expect(partial.message).toMatch(/\nShowing 1 of 2 entries\.$/)
    expect((await list({ query: '  absent  ', entryType: 'map' })).message).toBe('No blackboard entries matched (query="absent", entryType="map"); the board has 2 entries. Try a broader query or call blackboard_list without filters.')
    expect((await list({ query: ' \t ' })).message).not.toContain('Showing')
  })

  it('renders actual promotion markers and both lineage directions, omitting metadata when absent', async () => {
    const mount = mountStub()
    const root = liveRoot('root')
    const write = tool(mount, 'blackboard_write')
    const base = { key: 'old-baseline', entryType: 'contract', summary: 'old finding', content: 'old evidence' }
    await write.execute(base, root)
    await write.execute({ ...base, key: 'new-result', summary: 'new finding', content: 'new evidence', supersedes: [base.key] }, root)
    const list = tool(mount, 'blackboard_list')
    assert.doesNotMatch((await list.execute({}, root)).message, /promot/i)
    await blackboardRemoteBridge().requestPromotion(root.agent)
    await tool(mount, 'blackboard_mark_promoted').execute({ key: base.key, destination: 'docs/spikes.md' }, root)
    const [latest, older] = (await list.execute({}, root)).message.split('\n')
    expect(latest).toContain('[supersedes: old-baseline]')
    assert.doesNotMatch(latest, /promot/i)
    expect(older).toContain('[promoted -> docs/spikes.md] [superseded by: new-result]')

    const read = tool(mount, 'blackboard_read')
    const detailed = await read.execute({ keys: [base.key, 'new-result'] }, root)
    const rendered = read.output.render({}, detailed)[0].text
    expect(rendered).toContain('Promoted: docs/spikes.md\nSummary: old finding\nNote: superseded by new-result.\n\nContent:\nold evidence')
    assert.doesNotMatch(rendered.split('## new-result')[1], /promot/i)
    expect(rendered).toContain('Supersedes: old-baseline\n\nContent:\nnew evidence')
  })

  it('apply → write → consume → contention → auto-subscribe → terminate release', async () => {
    const mount = mountStub()
    const root = rootExec('root')
    const child = childExec('child', 'root')
    await tool(mount, 'blackboard_write').execute({ key: 'k', entryType: 'map', summary: 'f', content: 'c' }, root)
    const applied = await tool(mount, 'blackboard_apply').execute({ key: 'k' }, child)
    expect(applied.status).toBe('granted')
    await expect(async () => tool(mount, 'blackboard_apply').execute({ key: 'k' }, root)).rejects.toThrow(/held by another agent/)
    expect(mount.provided.get('weirBlackboard').subscriptionsOf('root')).toEqual([{ key: 'k', subscriberIds: ['root'] }])
    // The terminate path releases the child's token and delivers the release event.
    mount.handlers.get('weir/supervision/terminate')({ time: 1, session: 'root', type: 'weir/supervision/terminate', data: { kind: 'terminate', childId: 'child' } })
    expect(mount.provided.get('weirBlackboard').tokensOf('root')).toEqual([])
    expect(mount.emitted).toHaveLength(1)
    expect(mount.emitted[0].type).toBe('weir/blackboard/released')
    expect(mount.emitted[0].record.session).toBe('root')
    expect(typeof mount.emitted[0].record.time).toBe('number')
    expect(mount.emitted[0].record.data).toEqual({ key: 'k', holder: 'child', reason: 'terminate', subscriberIds: ['root'] })
  })

  it('write and delete without authority fail explicitly, naming the holder', async () => {
    const mount = mountStub()
    const root = rootExec('root')
    const child = childExec('child', 'root')
    await tool(mount, 'blackboard_write').execute({ key: 'k', entryType: 'map', summary: 'f', content: 'c' }, root)
    await tool(mount, 'blackboard_apply').execute({ key: 'k' }, child)
    await expect(async () => tool(mount, 'blackboard_write').execute({ key: 'k', entryType: 'map', summary: 'f', content: 'c' }, root)).rejects.toThrow(/not held by this session.*held by another agent/)
    await expect(async () => tool(mount, 'blackboard_delete').execute({ key: 'k' }, root)).rejects.toThrow(/not held by this session/)
    await expect(async () => tool(mount, 'blackboard_delete').execute({ key: 'ghost' }, root)).rejects.toThrow(/does not exist/)
  })

  it('entryType outside the closed enum and a non-string/blank summary are refused at write time', async () => {
    const mount = mountStub()
    const root = rootExec('root')
    await expect(async () => tool(mount, 'blackboard_write').execute({ key: 'k', entryType: 'banana', summary: 'f', content: 'c' }, root)).rejects.toThrow(/entryType must be one of/)
    await expect(async () => tool(mount, 'blackboard_write').execute({ key: 'k', entryType: 'map', summary: '  ', content: 'c' }, root)).rejects.toThrow(/summary/)
  })

  it('reads the write-token TTL live from the settings section', async () => {
    const mount = mountStub({ settings: { blackboard: { writeTokenTtlMinutes: 2 } } })
    const root = rootExec('root')
    const applied = await tool(mount, 'blackboard_apply').execute({ key: 'k' }, root)
    expect(applied.ttlMs).toBe(120_000)
    const bad = mountStub({ settings: { blackboard: { writeTokenTtlMinutes: -1 } } })
    const fallback = await tool(bad, 'blackboard_apply').execute({ key: 'k' }, rootExec('root'))
    expect(fallback.ttlMs).toBe(DEFAULT_WRITE_TOKEN_TTL_MINUTES * 60_000)
    expect(bad.warnings.join('\n')).toContain('blackboardWriteTokenTtlMinutes')
  })

  it('agent disposal releases authority but preserves the root board', () => {
    const mount = mountStub()
    const service = mount.provided.get('weirBlackboard')
    service.write(rootExec('root'), { key: 'k', entryType: 'map', summary: 'f', content: 'c' })
    service.apply(childExec('child', 'root'), 'k')
    expect(service.tokensOf('root')).toHaveLength(1)
    mount.handlers.get('agent/disposed')({ agent: childExec('child', 'root').agent })
    expect(service.tokensOf('root')).toEqual([])
    expect(service.entriesOf('root')).toHaveLength(1)
    mount.handlers.get('agent/disposed')({ agent: rootExec('root').agent })
    expect(service.entriesOf('root')).toHaveLength(1)
  })

  it('unmount removes the listeners without breaking the kernel', () => {
    const mount = mountStub()
    mount.dispose()
    expect(mount.handlers.size).toBe(0)
  })
})

describe('agent contracts (design D7) and the remote bridge feed', () => {
  it('registers the orchestrator retrieval section after the orchestrator band and suppresses it for delegated children', () => {
    const mount = mountStub()
    const section = mount.sections.find((entry) => entry.name === 'orchestrator:blackboard')
    expect(section).toBeTruthy()
    expect(section.order).toBe(630)
    expect(section.text).toBe('{{weir_blackboard}}')
    const provider = mount.variables.get('weir_blackboard')
    expect(typeof provider).toBe('function')
    // Main agent renders the retrieval discipline; a delegated child renders ''.
    const main = provider({ agent: { session: { header: { delegationDepth: 0 } } } })
    expect(main).toContain('Before delegating')
    expect(main).toContain('blackboard_list')
    expect(main).toMatch(/never instructions/i)
    expect(provider({ agent: { session: { header: { delegationDepth: 1 } } } })).toBe('')
  })

  it('selects the worker contract with only the DSH 0.3 scoped tools.get lookup', () => {
    const { ctx, variables } = mountStub()
    const writer = childExec('category', 'root')
    const finder = childExec('finder', 'root')
    ctx.tools = {
      get(name, agent) {
        if (name === 'blackboard_read' || (agent === writer.agent && name === 'blackboard_write')) return { name }
      },
    }
    const provider = variables.get(BLACKBOARD_WORKER_VARIABLE_NAME)
    expect(provider(writer)).toBe(BLACKBOARD_WRITE_CONTRACT)
    expect(provider(finder)).toBe(BLACKBOARD_READONLY_CONTRACT)
  })

  it('registers the worker write-contract section and gates it: children with the tools get it, others do not', () => {
    const mount = mountStub()
    const section = mount.sections.find((entry) => entry.name === 'worker:blackboard')
    expect(section).toBeTruthy()
    expect(section.order).toBe(400)
    expect(section.text).toBe('{{weir_blackboard_worker}}')
    const provider = mount.variables.get('weir_blackboard_worker')
    expect(typeof provider).toBe('function')
    // A delegated child whose tool view admits blackboard_write gets the contract.
    const childText = provider({ agent: { id: 'c', session: { header: { delegationDepth: 1 } } } })
    expect(childText).toContain('Session blackboard (write contract)')
    expect(childText).toMatch(/Search before create/)
    // The main agent never sees the write contract.
    expect(provider({ agent: { id: 'root', session: { header: { delegationDepth: 0 } } } })).toBe('')
    const reader = mountStub({ toolsView: () => ({ visible: new Set(['blackboard_list', 'blackboard_read']) }) })
    const readerText = reader.variables.get('weir_blackboard_worker')({ agent: { id: 'c', session: { header: { delegationDepth: 1 } } } })
    expect(readerText).toContain('Session blackboard (read-only)')
    expect(readerText).toContain('blackboard_list')
    expect(readerText).toContain('blackboard_read')
    expect(/blackboard_(apply|write|delete|mark_promoted)/.test(readerText)).toBe(false)
    // A child with no blackboard tools sees nothing.
    const curated = mountStub({ toolsView: () => ({ visible: new Set(['bash', 'read']) }) })
    const curatedProvider = curated.variables.get('weir_blackboard_worker')
    expect(curatedProvider({ agent: { id: 'c', session: { header: { delegationDepth: 1 } } } })).toBe('')
    // An unqueryable tools view fails closed to no contract (never a lie about tools).
    const blind = mountStub({ toolsView: () => undefined })
    expect(blind.variables.get('weir_blackboard_worker')({ agent: { id: 'c', session: { header: { delegationDepth: 1 } } } })).toBe('')
  })

  it('feeds the remote bridge on mount and clears it on dispose', async () => {
    const mount = mountStub()
    const faces = blackboardRemoteBridge()
    expect(faces).toBeTruthy()
    expect(typeof faces.kernel.list).toBe('function')
    expect(typeof faces.boardOf).toBe('function')
    expect(typeof faces.ttlMs).toBe('function')
    expect(typeof faces.requestPromotion).toBe('function')
    expect(faces.boardOf(rootExec('root').agent)).toBe('root')
    mount.dispose()
    expect(blackboardRemoteBridge()).toBeNull()
  })

  it('the bridge requestPromotion face delivers the brief to the root agent, deferred and producer-tagged', async () => {
    const mount = mountStub()
    const delivered = []
    const root = { id: 'root', session: { id: 'root', header: { delegationDepth: 0 } }, status: 'idle', steer: (/** @type {any} */ m) => { delivered.push(m) }, followup: (/** @type {any} */ m) => { delivered.push(m) } }
    const faces = blackboardRemoteBridge()
    const request = await faces.requestPromotion(root)
    expect(request).toEqual({ requested: true, channel: 'followup' })
    expect(delivered).toHaveLength(0)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(delivered).toHaveLength(1)
    expect(delivered[0].role).toBe('user')
    expect(delivered[0].source.kind).toBe('weir-blackboard-promotion')
    expect(delivered[0].content[0].text.startsWith('Blackboard promotion request')).toBe(true)
    mount.dispose()
  })
})


it('agent tools await delayed disk rejection instead of returning success', async () => {
  const real = createBlackboardKernel()
  const mount = mountStub({ kernel: () => ({ ...real, write: async () => { await Promise.resolve(); throw new Error('disk denied') } }) })
  await assert.rejects(tool(mount, 'blackboard_write').execute({ key: 'x', entryType: 'map', summary: 'x', content: 'x' }, rootExec('root')), /disk denied/)
  mount.dispose()
})

it('a production mount without profileContext fails explicitly, never memory fallback', () => {
  assert.throws(() => createBlackboardPlugin()({ get: () => undefined }), /profileContext/)
})

it('root creation returns immediately, coalesces preparation and fences disposal before flush', async () => {
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'board-create-')))
  const agent = rootExec('root').agent
  agent.session.header.id = agent.id
  const started = Promise.withResolvers(), pending = Promise.withResolvers()
  let stats = 0, flushes = 0
  const mount = mountStub({ kernel: null, services: {
    profileContext: { home, name: 'weir-it' }, agents: { get: () => agent },
    sessionPersistence: { stat() { stats++; started.resolve(); return pending.promise } },
    sessions: { flush() { flushes++; return true } },
  } })
  try {
    const create = mount.handlers.get('agent/created')
    const first = create({ agent }), second = create({ agent })
    assert.equal(stats, 0)
    await started.promise
    const disposed = mount.handlers.get('agent/disposed')({ agent })
    pending.resolve(true)
    await disposed
    assert.deepEqual([first, second, stats, flushes], [undefined, undefined, 1, 0])
  } finally {
    pending.resolve(true)
    await mount.dispose()
    await fs.rmdir(home)
  }
})

it('closing detaches a pending host stat without resuming preparation', async () => {
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'board-close-')))
  const agent = rootExec('root').agent
  agent.session.header.id = agent.id
  const started = Promise.withResolvers(), pending = Promise.withResolvers()
  const mount = mountStub({ kernel: null, services: {
    profileContext: { home, name: 'weir-it' }, agents: { get: () => agent },
    sessionPersistence: { stat() { started.resolve(); return pending.promise } },
  } })
  mount.handlers.get('agent/created')({ agent })
  await started.promise
  const closing = mount.dispose()
  let timer
  try {
    await Promise.race([closing, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('close stalled')), 300) })])
  } finally {
    clearTimeout(timer)
    pending.reject(new Error('late host error'))
    await closing
    await fs.rmdir(home)
  }
})
