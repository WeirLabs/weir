import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadClientChunk, throwingRequire } from '../helpers/load-client-chunk.js'

const { definition, exports: model } = await loadClientChunk('lib/client.taste-model.js', throwingRequire)

const tuple = { when: ' During review ', prefer: ' Small changes ', over: 'Large patches', because: ' Easier to verify ' }

test('Taste model needs no imports and filters live entries, candidates, locked suggestions, and disabled entries', () => {
  assert.equal(definition.chunk, 'client.taste-model.js')
  assert.equal(model.TASTE_PAGE_ID, 'weir-taste')
  const entries = [
    { ...tuple, status: 'active', scope: 'global', categories: ['coding'], tier: 'warm' },
    { ...tuple, status: 'trial', scope: 'workspace', categories: ['ui'], tier: 'hot', exceptions: ['On large screens'] },
    { ...tuple, status: 'active', userLocked: true, pendingSuggestions: [{}] },
    { ...tuple, status: 'active', userLocked: false, pendingSuggestions: [{}] },
    { ...tuple, status: 'active', deletedAt: 1 },
    { ...tuple, status: 'candidate' }, { ...tuple, status: 'disabled' }, { ...tuple, status: 'rejected' },
  ]
  assert.equal(model.filterEntries(entries).length, 4)
  assert.deepEqual(model.filterEntries(entries, { tab: 'pending' }), [entries[2], entries[5]])
  assert.deepEqual(model.filterEntries(entries, { tab: 'inactive' }), [entries[6]])
  assert.deepEqual(model.filterEntries(entries, { scope: 'workspace', category: 'ui', tier: 'hot', query: ' LARGE SCREENS ' }), [entries[1]])
  assert.deepEqual(model.filterEntries(entries, { scope: 'global', category: 'coding', tier: 'warm', query: 'verify' }), [entries[0]])
  assert.deepEqual(model.filterEntries(entries, { scope: 'global', query: 'unrelated' }), [])
})

test('pending badge counts trials, candidates, locked updates, and repository docs only', () => {
  assert.equal(model.badgeCountOf({ counts: { active: 10, disabled: 20, rejected: 6, trial: 2, candidate: 3, pendingSuggestions: 4, docSuggestions: 1 } }), 10)
  for (const value of [undefined, {}, { counts: { trial: -1, candidate: '2', pendingSuggestions: 2.5, docSuggestions: -2 } }]) assert.equal(model.badgeCountOf(value), 0)
})

test('draft validation trims prose, normalizes tags and exceptions, and enforces bounds and scope', () => {
  const valid = model.validateEntryDraft({ ...tuple, categories: ['ui', 'general', 'ui', 'unknown'], exceptions: [' Demo ', 'Demo', '', 'Prod'], tier: 'hot' })
  assert.deepEqual(valid.payload, { when: 'During review', prefer: 'Small changes', over: 'Large patches', because: 'Easier to verify', scope: 'global', tier: 'hot', categories: ['general', 'ui'], exceptions: ['Demo', 'Prod'] })
  const invalid = model.validateEntryDraft({ ...tuple, when: ' ', because: 'x'.repeat(601), prefer: 'x\0x', scope: 'workspace', exceptions: Array.from({ length: 33 }, (_, n) => String(n)) }, { hasWorkspace: false })
  assert.deepEqual(invalid, { ok: false, payload: null, errors: { when: 'required', because: 'tooLong', prefer: 'invalid', scope: 'workspaceUnavailable', exceptions: 'tooMany' } })
  assert.equal(model.validateEntryDraft({ ...tuple, exceptions: ['x'.repeat(401)] }).errors.exceptions, 'tooLong')
})

test('promotion text is portable, readable Markdown with no internal metadata', () => {
  const snippet = model.formatPromotionSnippet({ ...tuple, scope: 'workspace', repoLabel: 'weir/examples', categories: ['coding'], exceptions: ['Generated code'], entryId: 'private-id', repoKey: 'private-key' })
  assert.equal(snippet, [
    '### Small changes', '', '- **Scope**: workspace (weir/examples) · coding', '- **When**: During review',
    '- **Prefer**: Small changes', '- **Over**: Large patches', '- **Because**: Easier to verify', '- **Exceptions**:', '  - Generated code',
  ].join('\n'))
})

test('sidecar routes round-trip flat ordered rungs; an empty chain inherits the session model', () => {
  const rungs = [{ provider: ' route ', model: ' model-a ' }, { provider: 'other', model: 'model-b', reasoningEffort: ' high ' }]
  assert.deepEqual(model.parseSidecarChain(JSON.stringify(rungs)), [
    { provider: 'route', model: 'model-a', reasoningEffort: '' }, { provider: 'other', model: 'model-b', reasoningEffort: 'high' },
  ])
  assert.equal(model.serializeSidecarChain([...rungs, { provider: 'incomplete' }]), '[{"provider":"route","model":"model-a"},{"provider":"other","model":"model-b","reasoningEffort":"high"}]')
  for (const invalid of ['', '{"quick":[]}', 'malformed', '[null,1]']) assert.deepEqual(model.parseSidecarChain(invalid), [])
  assert.equal(model.serializeSidecarChain([]), '')
})

test('English and Chinese use identical keys and interpolation placeholders', () => {
  const { en, zh } = model.dictionaries
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
  const placeholders = text => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort()
  for (const key of Object.keys(en)) {
    assert.ok(en[key].trim() && zh[key].trim(), key)
    assert.deepEqual(placeholders(en[key]), placeholders(zh[key]), key)
  }
})

test('Taste RPC uses the bare-args carrier, preserves a legacy result envelope, and surfaces structured errors', async () => {
  const signal = new AbortController().signal
  const connection = { rpc: { call(...args) {
    assert.deepEqual(args, ['/api', 'weirTaste/inspectLegacyDecision', { args: { args: {} } }, signal])
    return { ok: true, value: { ok: true, value: { ok: true, count: 3 } } }
  } } }
  assert.deepEqual(await model.tasteRpc(connection, 'inspectLegacyDecision', {}, signal), { ok: true, count: 3 })
  connection.rpc.call = () => ({ ok: true, value: { ok: false, error: { code: 'REVISION_CONFLICT', message: 'Changed' } } })
  await assert.rejects(model.tasteRpc(connection, 'updateEntry', {}), { code: 'REVISION_CONFLICT', message: 'Changed' })
  await assert.rejects(model.tasteRpc(null, 'overview'), { code: 'TASTE_UNAVAILABLE' })
})


test('supported browsers receive a named download with the exact export bytes', async t => {
  const formerDocument = globalThis.document
  let downloaded, blob, revoked
  const link = { click() { downloaded = [this.href, this.download] }, remove: t.mock.fn() }
  const append = t.mock.fn()
  globalThis.document = { body: { append }, createElement: tag => { assert.equal(tag, 'a'); return link } }
  t.after(() => { globalThis.document = formerDocument })
  t.mock.method(URL, 'createObjectURL', value => { blob = value; return 'blob:taste-fixture' })
  t.mock.method(URL, 'revokeObjectURL', value => { revoked = value })
  assert.equal(model.downloadTasteExport('taste-preferences.md', '偏好\n', 'text/markdown'), true)
  assert.deepEqual(downloaded, ['blob:taste-fixture', 'taste-preferences.md'])
  assert.equal(append.mock.callCount(), 1)
  assert.equal(link.remove.mock.callCount(), 1)
  assert.equal(blob.type, 'text/markdown;charset=utf-8')
  assert.equal(await blob.text(), '偏好\n')
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(revoked, 'blob:taste-fixture')
})
