import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply } from '../src/hashline-edit/index.js'

const stock = { edit: {}, write: {}, apply_patch: {} }

function fixture() {
  const agents = new Map(), mounts = []
  function get(name, agent) {
    if (name === 'hash_edit') return agent.mount?.hash
    for (const source of agent.sources) {
      const tool = source.get(name, agent)
      if (tool) return tool
    }
    if (!agent.denies.size && agent.files) return stock[name]
  }
  function mount(id, hideStockEdit = true) {
    const row = { id, hooks: {}, warnings: [] }
    mounts.push(row)
    row.dispose = apply({
      fs: {}, agents, get: key => key === 'agents' ? agents : undefined,
      tools: { register(tool) { row.hash = tool }, getRegistration: get, get },
      on(event, fn) { row.hooks[event] = fn },
      logger: { warn(message) { row.warnings.push(message) } },
    }, { hideStockEdit })
    return row
  }
  function create(id, mount, files = true) {
    const denies = new Set(), sources = new Set()
    const tools = {
      restrict(filter) {
        assert.deepEqual(filter.deny, ['edit', 'write', 'apply_patch'])
        assert.equal(denies.size, 0)
        denies.add(filter)
        return () => denies.delete(filter)
      },
      include(source) {
        assert.equal(sources.size, 0)
        assert.equal(denies.size, 1)
        sources.add(source)
        return () => sources.delete(source)
      },
    }
    const agent = { id, mount, files, session: { id }, ctx: { tools }, denies, sources }
    agents.set(id, agent)
    mount?.hooks['agent/created']?.({ agent })
    return agent
  }
  function select(agent, mount, reported = mount?.id) {
    agent.mount = mount
    for (const row of mounts) row.hooks['agent-preset/selected']?.(agent.id, reported)
  }
  function managed(agent) {
    assert.equal(get('edit', agent), undefined)
    assert.equal(get('apply_patch', agent), undefined)
    const write = get('write', agent)
    assert.equal(typeof write?.execute, 'function')
    return write
  }
  function restored(agent) {
    assert.equal(agent.sources.size, 0)
    assert.equal(agent.denies.size, 0)
    for (const name of Object.keys(stock)) assert.equal(get(name, agent), agent.files ? stock[name] : undefined)
  }
  return { mount, create, select, managed, restored, get }
}

for (const id of ['weir', 'weir-creative']) {
  test(`${id}: blank selection, refresh, leave and re-enter independently of direct creation`, async () => {
    const { mount, create, select, managed, restored } = fixture()
    const row = mount(id), direct = create('direct', row), blank = create('blank')
    const first = managed(direct)
    select(blank, row)
    const writer = managed(blank)
    select(blank, row)
    assert.equal(managed(blank), writer)
    select(blank, undefined, id)
    restored(blank)
    select(blank, row)
    assert.notEqual(managed(blank), writer)
    await assert.rejects(writer.execute({}, { agent: blank }), /not available/)
    row.hooks['agent/disposed']({ agent: blank })
    select(blank, row)
    restored(blank)
    assert.equal(managed(direct), first)
    row.dispose()
    restored(direct)
  })
}

test('handoff works in either listener order and across retained revisions', () => {
  const { mount, create, select, managed, restored } = fixture()
  const old = mount('weir'), creative = mount('weir-creative'), current = mount('weir')
  const agent = create('one', current)
  for (const row of [old, current, creative, old]) {
    const before = managed(agent)
    select(agent, row)
    assert.notEqual(managed(agent), before)
  }
  current.dispose()
  assert.ok(managed(agent))
  select(agent, mount('weir-creative', false))
  restored(agent)
  const empty = create('empty', old, false)
  select(empty, creative)
  restored(empty)
})

test('a failed inclusion keeps stock hidden until exit and never reports a managed writer', () => {
  const { mount, create, select, restored, get } = fixture()
  const row = mount('weir'), agent = create('one')
  const include = agent.ctx.tools.include
  agent.ctx.tools.include = () => () => {}
  select(agent, row)
  assert.equal(row.warnings.length, 1)
  assert.equal(get('write', agent), undefined)
  agent.ctx.tools.include = include
  select(agent, row)
  assert.equal(typeof get('write', agent).execute, 'function')
  select(agent, undefined)
  restored(agent)
})
