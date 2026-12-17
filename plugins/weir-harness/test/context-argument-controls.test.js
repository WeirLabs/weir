import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../src/context-guard/index.js'

async function mount(t) {
  const session = { id: 'root', header: {}, seq: 2, surface: { nodes: [1] }, deriveEventMessage: event => event.data.message }
  const agent = { id: session.id, session }
  const result = (seq, text) => ({
    type: 'tool/result', seq, surfaceOp: seq === 0 ? 'append' : { op: 'replace' },
    data: { turn: 1, step: 1, message: { id: 'm', role: 'tool', source: { kind: 'tool', callId: 'c' }, toolCallId: 'c', content: [{ type: 'text', text }] } },
  })
  const events = [result(0, 'data'), result(1, '[Weir masked observation] bash: 4 characters, 2 steps ago. Read the recorded output with reread_observation({"seq":0}).')]
  const entry = { masked: true, toolName: 'bash', turn: 1, step: 1, callId: 'c', seq: 1, originalSeq: 0, originalCharCount: 4 }
  const query = { observeSession: () => ({ source: 'live', header: session.header, cursor: 1, events, [Symbol.dispose]() {} }) }
  const tools = new Map()
  const dispose = await apply({
    sessionProjections: { register: () => ({ stateOf: () => ({ surfaceResults: { m: entry } }) }) },
    agents: { get: () => agent }, get: name => name === 'sessionQuery' ? query : undefined,
    reflect: { provide() {} }, on() {}, emit() {},
    tools: {
      register(def) { tools.set(def.name, def) },
      include(registry) { tools.set('reread_observation', registry.get('reread_observation', agent)); return () => {} },
    },
  })
  t.after(dispose)
  return { agent, tools }
}

for (const args of [{}, { goal: ' ', next_step: '', decisions: '\n' }]) {
  test(`compact_context queues without handoff for ${JSON.stringify(args)}`, async t => {
    const { agent, tools } = await mount(t)
    const compact = tools.get('compact_context')
    assert.deepEqual(compact.parameters.required, [])
    let concluded = 0
    const result = await compact.execute(Object.freeze(args), { agent, concludeTurn() { concluded++ } })
    assert.equal(result.queued, true)
    assert.equal(concluded, 1)
    assert.doesNotMatch(result.text, /accepted model handoff/i)
  })
}

test('seq zero reads only through an active pointer owned by the live session', async t => {
  const { agent, tools } = await mount(t)
  const reader = tools.get('reread_observation')
  assert.equal(reader.parameters.properties.seq.minimum, 0)
  const args = Object.freeze({ seq: 0 })
  assert.deepEqual(await reader.execute(args, { agent }), { content: [{ type: 'text', text: 'data' }] })
  await assert.rejects(reader.execute(args, { agent: { ...agent } }), /owning session|not available/)
  agent.session.surface.nodes = []
  await assert.rejects(reader.execute(args, { agent }), /not a masked observation|not available/)
})
