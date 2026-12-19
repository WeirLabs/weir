import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadClientChunk, throwingRequire } from '../helpers/load-client-chunk.js'

const { definition, exports: model } = await loadClientChunk('lib/client.taste-model.js', throwingRequire)

const tuple = { when: ' During review ', prefer: ' Small changes ', over: 'Large patches', because: ' Easier to verify ' }

test('Taste model needs no imports and filters live entries, candidates, locked suggestions, and disabled entries', () => {
  assert.equal(definition.chunk, 'client.taste-model.js')
  assert.equal(model.TASTE_PAGE_ID, 'weir-taste')
  const entries = [
    { ...tuple, status: 'active', ownerId: null, categories: ['coding'], tier: 'warm' },
    { ...tuple, status: 'trial', ownerId: 'team-a', categories: ['ui'], tier: 'hot', exceptions: ['On large screens'] },
    { ...tuple, status: 'active', userLocked: true, pendingSuggestions: [{}] },
    { ...tuple, status: 'active', userLocked: false, pendingSuggestions: [{}] },
    { ...tuple, status: 'active', deletedAt: 1 },
    { ...tuple, status: 'candidate' }, { ...tuple, status: 'disabled' }, { ...tuple, status: 'rejected' },
  ]
  assert.equal(model.filterEntries(entries).length, 4)
  assert.deepEqual(model.filterEntries(entries, { tab: 'pending' }), [entries[2], entries[5]])
  assert.deepEqual(model.filterEntries(entries, { tab: 'inactive' }), [entries[6]])
  assert.deepEqual(model.filterEntries(entries, { ownerId: 'team-a', category: 'ui', tier: 'hot', query: ' LARGE SCREENS ' }), [entries[1]])
  assert.deepEqual(model.filterEntries(entries, { ownerId: null, category: 'coding', tier: 'warm', query: 'verify' }), [entries[0]])
  assert.deepEqual(model.filterEntries(entries, { ownerId: null, query: 'unrelated' }), [])
})

test('pending badge counts trials, candidates, locked updates, and repository docs only', () => {
  assert.equal(model.badgeCountOf({ counts: { active: 10, disabled: 20, rejected: 6, trial: 2, candidate: 3, pendingSuggestions: 4, docSuggestions: 1 } }), 10)
  for (const value of [undefined, {}, { counts: { trial: -1, candidate: '2', pendingSuggestions: 2.5, docSuggestions: -2 } }]) assert.equal(model.badgeCountOf(value), 0)
})

test('draft validation trims prose, normalizes tags and exceptions, and enforces bounds', () => {
  const valid = model.validateEntryDraft({ ...tuple, categories: ['ui', 'general', 'ui', 'unknown'], exceptions: [' Demo ', 'Demo', '', 'Prod'], tier: 'hot' })
  assert.deepEqual(valid.payload, { when: 'During review', prefer: 'Small changes', over: 'Large patches', because: 'Easier to verify', tier: 'hot', categories: ['general', 'ui'], exceptions: ['Demo', 'Prod'] })
  const invalid = model.validateEntryDraft({ ...tuple, when: ' ', because: 'x'.repeat(601), prefer: 'x\0x', exceptions: Array.from({ length: 33 }, (_, n) => String(n)) })
  assert.deepEqual(invalid, { ok: false, payload: null, errors: { when: 'required', because: 'tooLong', prefer: 'invalid', exceptions: 'tooMany' } })
  assert.equal(model.validateEntryDraft({ ...tuple, exceptions: ['x'.repeat(401)] }).errors.exceptions, 'tooLong')
})

test('promotion text is portable, readable Markdown with no internal metadata', () => {
  const snippet = model.formatPromotionSnippet({ ...tuple, ownerId: 'private-owner', categories: ['coding'], exceptions: ['Generated code'], entryId: 'private-id' }, 'Writing')
  assert.equal(snippet, [
    '### Small changes', '', '- **Scope**: workspace (Writing) · coding', '- **When**: During review',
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

test('hotCardMetricsOf, usageMetricsOf, hasActiveFilter and categoryIconOf normalize safely', () => {
  assert.equal(model.hotCardMetricsOf(null), null)
  assert.deepEqual(model.hotCardMetricsOf({ includedCount: 5, pinnedCount: 2, maxEntries: 20, estimatedTokens: 180, maxTokens: 800 }), {
    includedCount: 5, pinnedCount: 2, autoCount: 3, maxEntries: 20, pinnedPct: 10, autoPct: 15, estimatedTokens: 180, maxTokens: 800,
  })
  const empty = { includedCount: 0, pinnedCount: 0, maxEntries: 7, estimatedTokens: 0, maxTokens: 345 }
  assert.deepEqual(model.hotCardMetricsOf(empty), { ...empty, autoCount: 0, pinnedPct: 0, autoPct: 0 })
  for (const invalid of [{ maxEntries: undefined }, { maxTokens: 0 }, { maxTokens: Infinity }, { maxEntries: -7 },
    { maxEntries: '7' }, { maxEntries: 2.5 }, { includedCount: 8 }, { pinnedCount: 1 }, { estimatedTokens: 346 }]) {
    assert.equal(model.hotCardMetricsOf({ ...empty, ...invalid }), null)
  }
  assert.deepEqual(model.usageMetricsOf({ appliedCount: 0, recallCount: 0, overriddenCount: 0 }), {
    total: 0, max: 0, items: [{ key: 'applied', count: 0, pct: 0 }, { key: 'recalled', count: 0, pct: 0 }, { key: 'overridden', count: 0, pct: 0 }],
  })
  assert.deepEqual(model.usageMetricsOf({ appliedCount: 4, recallCount: 2, overriddenCount: 1 }), {
    total: 7, max: 4, items: [{ key: 'applied', count: 4, pct: 100 }, { key: 'recalled', count: 2, pct: 50 }, { key: 'overridden', count: 1, pct: 25 }],
  })
  assert.equal(model.hasActiveFilter({ scope: 'all', category: 'all', tier: 'all', query: '  ' }), false)
  assert.equal(model.hasActiveFilter({ scope: 'global', category: 'all', tier: 'all', query: '' }), true)
  assert.equal(model.hasActiveFilter({ scope: 'all', category: 'ui', tier: 'all', query: '' }), true)
  assert.equal(model.hasActiveFilter({ scope: 'all', category: 'all', tier: 'hot', query: '' }), true)
  assert.equal(model.hasActiveFilter({ scope: 'all', category: 'all', tier: 'all', query: 'review' }), true)
  assert.equal(model.categoryIconOf('coding'), 'cat-coding')
  assert.equal(model.categoryIconOf('unknown'), 'cat-general')
})

test('trial count respects other filters; long plain-text hits explain matches', () => {
  const a = { ...tuple, status: 'trial', ownerId: 'a', categories: ['ui'], tier: 'auto', exceptions: ['x'.repeat(340) + '<Test>'] }
  const entries = [a, { ...a, ownerId: 'b' }, { ...a, status: 'active' }]
  const filter = { ownerId: 'a', tier: 'auto', category: 'ui', query: ' <test> ' }
  assert.deepEqual(model.activeResults(entries, filter), { rows: [a, entries[2]], trialCount: 1 })
  assert.deepEqual(model.activeResults(entries, { ...filter, trialsOnly: true }), { rows: [a], trialCount: 1 })
  assert.deepEqual(model.activeResults(entries, { ...filter, category: 'coding' }), { rows: [], trialCount: 0 })
  assert.equal(model.hasActiveFilter({ trialsOnly: true }), true)
  assert.deepEqual(model.entrySummary(a, filter.query), { title: a.prefer, context: a.when, match: { text: '…xxxx<Test>', field: 'exceptions' } })
  for (const field of ['when', 'prefer', 'because', 'over']) {
    const summary = model.entrySummary({ ...a, [field]: 'x'.repeat(300) + 'End' }, 'end')
    if (field === 'when' || field === 'prefer') {
      assert.equal(field === 'prefer' ? summary.title : summary.context, '…xxxxEnd')
      assert.equal(summary.match, undefined)
    } else {
      assert.equal(summary.context, a.when)
      assert.deepEqual(summary.match, { field, text: '…xxxxEnd' })
    }
  }
})

test('review keys identify decisions, not titles; movement follows pre-write order', () => {
  const a = { ...tuple, entryId: 'a', ownerId: null, status: 'candidate' }
  const b = { ...a, entryId: 'b', ownerId: 'team', status: 'disabled', userLocked: true, exceptions: ['old'], pendingSuggestions: [
    { suggestionId: '1', patch: { ...tuple, exceptions: ['old', 'new'] } }, { suggestionId: '2', patch: { prefer: 'changed' } },
  ] }
  const queue = model.reviewQueue([b, a], [{ suggestionId: '1', title: a.prefer, content: 'doc text' }])
  assert.deepEqual(queue.map(item => item.key), ['candidate:a', 'update:b:1', 'update:b:2', 'doc:1'])
  assert.deepEqual(queue[1].changes, [{ field: 'exceptions', after: ['new'] }])
  for (const [i, query] of ['review', 'new', 'changed', 'doc text'].entries()) assert.deepEqual(model.filterReviews(queue, query), [queue[i]])
  assert.equal(model.badgeCountOf({ counts: { candidate: 1 } }), 1)
  const order = ['a', 'b', 'c', 'd']
  assert.equal(model.adjacentKey(order, 'b', ['d', 'a', 'c']), 'c')
  assert.equal(model.adjacentKey(order, 'd', ['a', 'b']), 'b')
  assert.equal(model.adjacentKey(order, 'a', []), null)
})

test('history searches only displayed answers and preserves loaded order', () => {
  const a = { state: 'applied', questions: [{ id: 'q', question: 'Which?' }], finalAnswers: [{ id: 'q', selected: ['Blue'] }], proposedAnswers: [{ id: 'q', custom: 'Red' }] }
  const b = { ...a, state: 'held', rationale: 'reason' }
  for (const [query, expected] of [['blue', [a]], ['red', [b]], ['reason', [b]], ['which', [a, b]]]) assert.deepEqual(model.filterHistory([a, b], query), expected)
})
