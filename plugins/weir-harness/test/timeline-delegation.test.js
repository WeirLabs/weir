import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSpawnHarness } from './helpers/spawn-harness.js'
import { createDelegateTool } from '../src/delegate/tool.js'

const parent = { id: 'parent-session', session: { id: 'parent-session', header: {} } }
const ref = (...tasks) => ({ tree: 'T', tasks })
const item = { category: 'deep', prompt: 'TASK: investigate' }
const initialScope = () => ({ tree: 'T', epoch: {}, eligible: ['a','b'], paused: [], active: ['a'], blocked: [], done: [], revoked: false })

function harness(options = {}) {
  const scope = initialScope()
  const h = createSpawnHarness(options)
  h.deps.scopeFor = agent => agent === parent ? scope : undefined
  const tool = createDelegateTool(h.deps)
  return { ...h, scope, run: args => tool.execute(args, { agent: parent }), render: value => tool.output.render({}, value)[0].text }
}

test('batch inherits or replaces a reference without changing the assignment, persona or permissions', async () => {
  const h = harness()
  const args = { timeline: ref('a'), tasks: [item, { ...item, mode: 'continuable', timeline: ref('b') }] }
  const pending = h.run(args)
  args.timeline.tasks.push('b')
  const result = await pending
  for (const [spec, id] of [[h.spawned[0], 'a'], [h.continued[0], 'b']]) {
    assert.equal(spec.prompt[0].text, item.prompt)
    assert.ok(spec.prompt[1].text.includes(JSON.stringify(ref(id))))
    const { applied } = h.children.find(child => child.id === spec.childId)
    assert.ok(!applied.sections[0].text.includes('"tree"'))
    for (const name of ['timeline_tree','timeline_tasks','timeline_read','timeline_pull','timeline_reply']) assert.ok(applied.restrictions[0].deny.includes(name))
    assert.ok(h.render(result).includes(JSON.stringify(ref(id))))
  }
})
