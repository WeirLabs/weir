import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mountPreset } from './helpers/tool-contract-inventory.js'

const position = { file_path: 'a.ts', line: 1, character: 1 }
const semantic = {
  lsp_definition: position,
  lsp_references: { ...position, includeDeclaration: false },
  lsp_rename: { ...position, new_name: 'updated' },
  lsp_diagnostics: { file_path: 'a.ts' },
  lsp_symbols: { file_path: 'a.ts' },
}
const conditional = [...Object.keys(semantic), 'taste_recall', 'edit_lock_reply', 'blackboard_mark_promoted', 'reread_observation']

// Observe the filtered list AND lookup; never treat an unfiltered definitions
// array as a session's visible surface. Retain the original execute closures.
function check(h, expected, agent = h.root) {
  const names = h.visible(agent).map(({ tool }) => tool.name).filter(name => conditional.includes(name))
  assert.deepEqual(names.sort(), [...expected].sort())
  for (const name of conditional) assert.equal(Boolean(h.lookup(name, agent)), expected.includes(name), name)
}

for (const preset of ['weir', 'weir-creative']) {
  test(`${preset}: all five LSP tools are session-local and revoked by disabling`, async t => {
    const h = await mountPreset(t, preset)
    check(h, [])
    await h.toggle(true)
    check(h, Object.keys(semantic))
    check(h, [], h.child)
    const retained = Object.keys(semantic).map(name => h.get(name))
    for (const tool of retained) {
      await assert.rejects(tool.execute(semantic[tool.name], { agent: h.child }), /not available/)
    }
    await h.toggle(false)
    check(h, [])
    for (const tool of retained) {
      await assert.rejects(tool.execute(semantic[tool.name], { agent: h.root }), /not available/)
    }
  })

  test(`${preset}: Taste recall needs both root authority and learning`, async t => {
    const h = await mountPreset(t, preset)
    check(h, [])
    h.flags.tasteLearningEnabled = true
    check(h, ['taste_recall'])
    check(h, [], h.child)
    const tool = h.get('taste_recall')
    const args = { query: '' }
    assert.equal((await tool.execute(args, { agent: h.root })).entries[0].entryId, 'known')
    await assert.rejects(tool.execute(args, { agent: h.child }), /not available/)
    h.flags.tasteLearningEnabled = false
    check(h, [])
    await assert.rejects(tool.execute(args, { agent: h.root }), /not available/)
  })

  test(`${preset}: a retired observation slot cannot authorize a retained reader`, async t => {
    const h = await mountPreset(t, preset)
    check(h, [])
    h.root.session.surface.nodes = [1]
    check(h, ['reread_observation'])
    check(h, [], h.child)
    const tool = h.get('reread_observation')
    const args = { seq: 0 }
    assert.equal((await tool.execute(args, { agent: h.root })).content[0].text, 'saved')
    h.root.session.surface.nodes = []
    check(h, [])
    await assert.rejects(tool.execute(args, { agent: h.root }), /not available/)
  })

  test(`${preset}: only an armed live main agent can promote`, async t => {
    const h = await mountPreset(t, preset)
    const args = { key: 'note', destination: 'runtime-map' }
    await h.call('blackboard_write', { key: 'note', summary: 'summary', content: 'body', entryType: 'map' })
    check(h, [])
    await h.promote()
    check(h, ['blackboard_mark_promoted'])
    check(h, [], h.child)
    const tool = h.get('blackboard_mark_promoted')
    await assert.rejects(tool.execute(args, { agent: h.child }), /not available/)
    await h.revokePromotion()
    check(h, [])
    await assert.rejects(tool.execute(args, { agent: h.root }), /not available/)
  })

  test(`${preset}: settlement removes the holder's reply and prevents a second transfer`, async t => {
    const h = await mountPreset(t, preset)
    check(h, [])
    const request_id = await h.request()
    check(h, ['edit_lock_reply'])
    check(h, [], h.child)
    const tool = h.get('edit_lock_reply')
    const exec = { agent: h.root }
    assert.equal((await tool.execute({ request_id, decision: 'keep' }, exec)).state, 'declined')
    check(h, [])
    // Unlike included tools, this registration is removed by its disposer.
    // The real in-memory broker is the authority for a stale retained call.
    await assert.rejects(tool.execute({ request_id, decision: 'release' }, exec), { code: 'expired' })
  })
}
