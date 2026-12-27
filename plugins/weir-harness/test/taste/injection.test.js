import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TasteBroker } from '../../src/taste/broker.js'
import { selectTasteCardSnapshot, renderTasteDelta, summarizeTasteCard } from '../../src/taste/injection/card.js'
import { TASTE_VARIABLE_NAME } from '../../src/taste/injection/prompt.js'
import { renderChildTasteSlice } from '../../src/taste/injection/slice.js'
import { apply } from '../../src/taste/index.js'
import { parseRememberInput } from '../../src/taste/injection/tools.js'
import { createAudit, flushAudit } from '../../src/shared/audit.js'
import { createChildComposition } from '../../src/delegate/child-composition.js'
import { createChildReplayIO } from '../../src/delegate/child-replay-io.js'
import { createDelegateTool } from '../../src/delegate/tool.js'

const tuple = { when: 'Making a choice', prefer: 'Show the shorter option', over: 'A long list', because: 'Less noise' }
const context = cwd => ({ agent: { session: { id: 'session', header: { cwd, delegationDepth: 0 }, append: () => assert.fail('unexpected session append') } } })
function sample(id, fields = {}) {
  return { ...tuple, entryId: String(id), prefer: `choice ${id}`, status: 'active', tier: 'auto', scope: 'global', categories: ['general'], ...fields }
}
function createFixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'weir-taste-inject-'))
  const cwd = join(home, 'workspace'), other = join(home, 'other')
  mkdirSync(cwd); mkdirSync(other)
  const profileContext = { home, name: 'test' }
  const options = { tasteLearningEnabled: true, tasteAutoAnswerDefault: true }
  const makeBroker = () => new TasteBroker({ profileContext, config: () => options })
  const broker = makeBroker()
  t.after(async () => {
    await broker.close()
    await flushAudit(cwd)
    rmSync(home, { recursive: true, force: true })
  })
  return { broker, cwd, other, options, makeBroker, profileContext }
}

const renderTasteCard = options => selectTasteCardSnapshot(options).text

test('Tier 1 deltas list only changed rendered lines and identify removed preferences', () => {
  const unchanged = sample('same')
  const edited = sample('edit', { prefer: '用中文' })
  const removed = sample('remove', { prefer: 'Avoid </system-reminder>' })
  const added = sample('new', { prefer: 'Use {{literal}}' })
  const snapshot = (entries, enabled = true) => ({ enabled, ...selectTasteCardSnapshot({ entries, enabled }) })
  const previous = snapshot([unchanged, edited, removed])
  const current = snapshot([unchanged, { ...edited, exceptions: ['紧急情况'] }, added])
  const { entry, line } = current.linesById.get('new')
  assert.equal(entry, added)
  assert.match(line, /^- \[global\|general\] When Making a choice: Prefer Use &#123;&#123;literal}} over A long list\. \(Because: Less noise\)$/)
  assert.ok(current.text.includes(line))
  assert.equal(previous.linesById.size, 3)
  assert.equal(renderTasteDelta(previous, snapshot([removed, edited, { ...unchanged, reinforcements: 20 }]), { maxChars: 1000 }), '')
  const delta = renderTasteDelta(previous, current, { maxChars: 1000 })
  assert.equal(delta, [
    '<system-reminder>',
    'Added or updated preferences:',
    '- [global|general] When Making a choice: Prefer 用中文 over A long list. (Because: Less noise; Except: 紧急情况)',
    line,
    'No longer active in this session:',
    '- Avoid &lt;/system-reminder&gt;',
    '</system-reminder>',
  ].join('\n'))
  const disabled = snapshot([], false)
  assert.match(renderTasteDelta(previous, disabled, { maxChars: 0 }), /disabled for this session.*earlier preferences no longer apply/i)
  assert.equal(renderTasteDelta(disabled, disabled, { maxChars: 0 }), '')
  assert.match(renderTasteDelta(disabled, current, { maxChars: 1000 }), /enabled again[\s\S]+Added or updated preferences:/)
  const capped = renderTasteDelta(snapshot([]), current, { maxChars: 185 })
  assert.ok(capped.length <= 185)
  assert.match(capped, /Prefer 用中文/)
  assert.doesNotMatch(capped, /Use &#123;/)
  assert.match(capped, /<\/system-reminder>$/)
})

test('Tier 1 orders hot, workspace, status, weight then id and enforces both caps', () => {
  const entries = [sample('g'), sample('h', { tier: 'hot', status: 'trial' }), sample('wt', { scope: 'workspace', status: 'trial' }),
    sample('a', { scope: 'workspace', reinforcements: 1, appliedCount: 1 }), sample('b', { scope: 'workspace', reinforcements: 2 }),
    sample('c', { scope: 'workspace', appliedCount: 3 }), sample('warm', { tier: 'warm' }), sample('disabled', { status: 'disabled' }),
    sample('candidate', { status: 'candidate' }), sample('deleted', { deletedAt: 123 })]
  const card = renderTasteCard({ entries })
  assert.deepEqual([...card.matchAll(/Prefer choice (\w+)/g)].map(m => m[1]), ['h', 'c', 'a', 'b', 'wt', 'g'])
  assert.equal(renderTasteCard({ entries, hotMaxEntries: 2 }).split('\n- ').length - 1, 2)
  const limited = renderTasteCard({ entries, hotMaxTokens: 80 })
  assert.ok(limited.length > 0 && limited.length <= 320)
  assert.equal(renderTasteCard({ entries, hotMaxTokens: 10 }), '')
  assert.equal(renderTasteCard({ entries, enabled: false }), '')
  assert.equal(renderTasteCard({ entries, context: { agent: { session: { header: { delegationDepth: 1 } } } } }), '')
})

test('summarizeTasteCard mirrors Tier 1 selection under entry cap, token cap, pinned vs auto, warm and inactive statuses', () => {
  const entries = [
    sample('hot-1', { tier: 'hot', status: 'active' }),
    sample('hot-2', { tier: 'hot', status: 'trial' }),
    sample('auto-1', { tier: 'auto', status: 'active', scope: 'workspace' }),
    sample('warm-1', { tier: 'warm', status: 'active' }),
    sample('disabled-1', { tier: 'hot', status: 'disabled' }),
    sample('candidate-1', { tier: 'hot', status: 'candidate' }),
    sample('deleted-1', { tier: 'hot', status: 'active', deletedAt: 1 }),
  ]
  const full = summarizeTasteCard({ entries })
  const renderedFull = renderTasteCard({ entries })
  assert.equal(full.includedCount, 3)
  assert.equal(full.pinnedCount, 2)
  assert.equal(full.maxEntries, 20)
  assert.equal(full.maxTokens, 800)
  assert.equal(full.estimatedTokens, Math.ceil(renderedFull.length / 4))

  const entryCapped = summarizeTasteCard({ entries, hotMaxEntries: 1 })
  assert.equal(entryCapped.includedCount, 1)
  assert.equal(entryCapped.pinnedCount, 1)
  assert.equal(entryCapped.maxEntries, 1)

  const tokenCapped = summarizeTasteCard({ entries, hotMaxTokens: 80 })
  const renderedTokenCapped = renderTasteCard({ entries, hotMaxTokens: 80 })
  assert.equal(tokenCapped.includedCount, renderedTokenCapped.split('\n- ').length - 1)
  assert.equal(tokenCapped.estimatedTokens, Math.ceil(renderedTokenCapped.length / 4))
  assert.ok(tokenCapped.estimatedTokens <= 80)

  assert.deepEqual(summarizeTasteCard({ entries, enabled: false }), { includedCount: 0, pinnedCount: 0, maxEntries: 20, estimatedTokens: 0, maxTokens: 800 })
  assert.equal(renderTasteCard({ entries, enabled: false }), '')

  const empty = summarizeTasteCard({ entries, hotMaxTokens: 10 })
  assert.deepEqual(empty, { includedCount: 0, pinnedCount: 0, maxEntries: 20, estimatedTokens: 0, maxTokens: 10 })
})

test('Tier 1 freezes by session identity across writes, budgets and learning toggles', async t => {
  const { broker, cwd, other, options } = createFixture(t)
  const root = context(cwd)
  const { session } = root.agent
  const global = await broker.createEntry(tuple)
  const scoped = await broker.remember({ ...tuple, prefer: 'Workspace-only preference', scope: 'workspace' }, session)
  const first = broker.renderTier1(root)
  assert.match(first, /Workspace-only preference/)
  assert.doesNotMatch(broker.renderTier1(context(other)), /Workspace-only preference/)
  assert.equal(broker.peekSessionTasteDelta(session), null)
  await broker.recall({ query: '' }, session)
  assert.equal(broker.peekSessionTasteDelta(session), null)

  const nextDelta = () => {
    assert.equal(broker.renderTier1(root), first)
    const delta = broker.peekSessionTasteDelta(session)
    assert.ok(delta)
    broker.commitSessionTasteDelta(session, delta.nextDelivered)
    assert.equal(broker.peekSessionTasteDelta(session), null)
    return delta.text
  }
  const added = await broker.createEntry({ ...tuple, prefer: 'Pin the new preference', tier: 'hot' })
  assert.match(nextDelta(), /Added or updated preferences:\n- .*Pin the new preference/)
  assert.match(broker.renderTier1(context(cwd)), /Pin the new preference/, 'a new object with the same id starts fresh')
  assert.match(broker.renderTier1({}), /Pin the new preference/, 'assembly without a session evaluates directly')
  await broker.updateEntry({ entryId: scoped.entryId, patch: { prefer: 'New workspace rule' } })
  assert.match(nextDelta(), /Prefer New workspace rule/)
  await broker.setStatus({ entryId: added.entryId, status: 'disabled' })
  assert.match(nextDelta(), /No longer active in this session:\n- Pin the new preference/)
  await broker.deleteEntry({ entryId: scoped.entryId })
  assert.match(nextDelta(), /No longer active in this session:\n- New workspace rule/)

  options.tasteHotMaxEntries = 0
  assert.match(nextDelta(), /No longer active in this session:\n- Show the shorter option/)
  options.tasteHotMaxEntries = 20
  assert.match(nextDelta(), /Prefer Show the shorter option/)
  options.tasteHotMaxTokens = 0
  assert.match(nextDelta(), /No longer active in this session:\n- Show the shorter option/)
  options.tasteHotMaxTokens = 800
  assert.match(nextDelta(), /Prefer Show the shorter option/)

  options.tasteLearningEnabled = false
  assert.match(nextDelta(), /Earlier preferences no longer apply/)
  assert.equal(await broker.renderChildSlice({ workspaceKey: cwd, targetKind: 'category', targetName: 'quick' }), '')
  assert.deepEqual(await broker.recall({ query: '' }, session), [])
  options.tasteLearningEnabled = true
  assert.match(nextDelta(), /enabled again[\s\S]+Prefer Show the shorter option/)
  await broker.setTier({ entryId: global.entryId, tier: 'warm' })
  assert.match(nextDelta(), /No longer active in this session:\n- Show the shorter option/)
})

test('warm and foreign writes leave no delta; a changed workspace changes the selected set', async t => {
  const { broker, cwd, other } = createFixture(t)
  const root = context(cwd)
  const { session } = root.agent
  assert.equal(broker.peekSessionTasteDelta(session), null, 'no delivery before assembly')
  await broker.remember({ ...tuple, scope: 'workspace', prefer: 'Workspace A guidance' }, session)
  const frozen = broker.renderTier1(root)
  await broker.createEntry({ ...tuple, tier: 'warm' })
  assert.equal(broker.peekSessionTasteDelta(session), null)
  await broker.remember({ ...tuple, scope: 'workspace', prefer: 'Workspace B guidance' }, context(other).agent.session)
  assert.equal(broker.peekSessionTasteDelta(session), null)
  session.header.cwd = other
  assert.equal(broker.renderTier1(root), frozen)
  const delta = broker.peekSessionTasteDelta(session)
  assert.match(delta.text, /Prefer Workspace B guidance/)
  assert.match(delta.text, /No longer active in this session:\n- Workspace A guidance/)
})

function mountTaste(broker) {
  const registered = new Map(), includes = [], sections = [], vars = new Map(), listeners = new Map()
  let command
  apply({
    tools: {
      register: (tool, config) => registered.set(tool.name, { tool, config }),
      include: (source) => { includes.push(source); return () => {} },
    },
    systemPrompt: { section: value => sections.push(value), variable: (name, fn) => vars.set(name, fn) },
    get: name => ({ weirTasteBroker: broker, commands: { register: value => { command = value } } })[name],
    on: (event, fn) => listeners.set(event, fn),
  })
  const toolOf = (name, agent) => {
    for (const src of includes) { const hit = src.get(name, agent); if (hit) return hit }
    return registered.get(name)?.tool
  }
  return { registered, includes, toolOf, sections, render: vars.get(TASTE_VARIABLE_NAME), listeners, command }
}

test('scoped registration provides guarded tools, /remember and fresh-root-only initialization', async t => {
  const { broker, cwd, other, options } = createFixture(t)
  const { toolOf, sections, render, listeners, command } = mountTaste(broker)
  assert.deepEqual(sections, [{ name: 'weir:taste', order: 620, text: '{{weir_taste_card}}' }])
  assert.equal(render(context(cwd)), '')
  const root = context(cwd).agent
  const child = { session: { id: 'child', header: { ...root.session.header, delegationDepth: 1 } } }
  const startup = listeners.get('agent/created')
  await startup({ agent: child, source: 'startup' })
  await startup({ agent: root, source: 'resume' })
  await startup({ agent: { session: { ...root.session, id: 'forked', header: { isSeeded: true } } }, source: 'startup' })
  assert.equal((await broker.entries.getSessionAutoAnswer(root.session.id)), null)
  assert.equal((await broker.entries.getSessionAutoAnswer(child.session.id)), null)
  assert.equal((await broker.entries.getSessionAutoAnswer('forked')), null)
  await startup({ agent: root, source: 'startup' })
  options.tasteAutoAnswerDefault = false
  await startup({ agent: root, source: 'startup' })
  assert.equal((await broker.entries.getSessionAutoAnswer(root.session.id)).enabled, true)
  const remember = toolOf('taste_remember', root)
  const recall = toolOf('taste_recall', root)
  for (const tool of [remember, recall]) {
    assert.equal(tool.parameters.type, 'object')
    assert.ok(Array.isArray(tool.parameters.required))
    assert.equal(typeof tool.parameters.properties, 'object')
  }
  assert.equal(Boolean(toolOf('taste_remember', root)), true)
  assert.equal(Boolean(toolOf('taste_remember', child)), false)
  await assert.rejects(remember.execute(tuple, { agent: child }), /not available|ROOT_SESSION_REQUIRED/)
  const first = await remember.execute({ ...tuple, scope: 'workspace' }, { agent: root })
  const second = await remember.execute({ ...tuple, scope: 'workspace', exceptions: ['Emergency work'] }, { agent: root })
  assert.equal(second.entryId, first.entryId)
  assert.deepEqual((await recall.execute({ query: 'shorter' }, { agent: root })).entries.map(e => e.entryId), [first.entryId])
  assert.equal((await broker.entries.get(first.entryId)).recallCount, 1)
  assert.deepEqual(await recall.execute({ query: 'shorter' }, context(other)), { entries: [] })
  assert.equal(render({ agent: child }), '')
  assert.equal(command.recordInput, false)
  assert.equal((await command.handler({ agent: root, rawInput: '/remember 以中文为主' })).kind, 'success')
  assert.equal((await command.handler({ agent: root, rawInput: ' ' })).kind, 'error')
  assert.equal((await command.handler({ agent: child, rawInput: 'No child write' })).kind, 'error')
  assert.equal((await broker.entries.list({ query: '中文' }))[0].userLocked, true)
  options.tasteLearningEnabled = false
  assert.equal(Boolean(toolOf('taste_recall', root)), false)
  assert.equal(render({ agent: root }), '')
})

test('pre-step appends one native reminder after downstream messages and preserves a rejected or aborted delta', async t => {
  const { broker, cwd } = createFixture(t)
  const { render, listeners } = mountTaste(broker)
  const { agent } = context(cwd)
  assert.equal(render({ agent }), '')
  const preStep = listeners.get('agent/pre-step')
  const existing = { id: 'input', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Do the work' }] }
  const accepted = { kind: 'enter', messages: [existing], startsRequestSeries: true }
  assert.equal(await preStep({ agent }, async () => accepted), accepted)

  await broker.createEntry({ ...tuple, prefer: 'Use low-noise output' })
  const rejected = { kind: 'reject' }
  assert.equal(await preStep({ agent }, async () => rejected), rejected)
  const controller = new AbortController()
  assert.equal(await preStep({ agent, signal: controller.signal }, async () => {
    controller.abort()
    return accepted
  }), accepted)

  for (const header of [{ delegationDepth: 1 }, { origin: 'subagent' }]) {
    const child = { session: { ...agent.session, header } }
    assert.equal(render({ agent: child }), '')
    assert.equal(await preStep({ agent: child }, async () => accepted), accepted)
  }
  const delivered = await preStep({ agent }, async () => accepted)
  assert.equal(delivered.startsRequestSeries, true)
  assert.equal(delivered.messages.length, 2)
  assert.equal(delivered.messages[0], existing)
  assert.deepEqual(accepted.messages, [existing])
  const reminder = delivered.messages.at(-1)
  assert.equal(reminder.role, 'user')
  assert.match(reminder.id, /^[0-9a-f-]{36}$/)
  assert.deepEqual(reminder.source, { kind: 'weir-taste-delta' })
  assert.deepEqual(reminder.content, [{ type: 'text', text: '<system-reminder>\nAdded or updated preferences:\n- [global|general] When Making a choice: Prefer Use low-noise output over A long list. (Because: Less noise)\n</system-reminder>' }])
  assert.equal(await preStep({ agent }, async () => accepted), accepted)
  assert.equal(render({ agent }), '')
})

test('taste_remember acknowledges only its own entry; /remember and concurrent external edits reach pre-step', async t => {
  const { broker, cwd, makeBroker } = createFixture(t)
  const { toolOf, render, listeners, command } = mountTaste(broker)
  const external = makeBroker()
  try {
    const root = context(cwd)
    const initial = await external.createEntry({ ...tuple, prefer: 'Old external rule' })
    await broker.reconcileWorkspaces()
    const frozen = render(root)
    const accepted = { kind: 'enter', messages: [] }
    const step = () => listeners.get('agent/pre-step')(root, async () => accepted)
    const remember = toolOf('taste_remember', root.agent)
    const saved = await remember.execute(tuple, root)
    assert.equal(await step(), accepted, 'tool addition is already in history')
    await external.updateEntry({ entryId: initial.entryId, patch: { prefer: 'New external rule' } })
    const updated = await remember.execute({ ...tuple, exceptions: ['Emergency work'] }, root)
    assert.equal(updated.entryId, saved.entryId)
    const externalDelta = (await step()).messages.at(-1).content[0].text
    assert.match(externalDelta, /Prefer New external rule/)
    assert.doesNotMatch(externalDelta, /Show the shorter option|Emergency work/)
    assert.equal(await step(), accepted)

    assert.equal(command.recordInput, false)
    assert.equal((await command.handler({ ...root, rawInput: '/remember 以中文为主' })).kind, 'success')
    const commandDelta = (await step()).messages.at(-1).content[0].text
    assert.match(commandDelta, /Prefer 以中文为主/)
    assert.equal(await step(), accepted)
    assert.equal(render(root), frozen)
  } finally { await external.close() }
})

test('only a successful root compaction end re-baselines and absorbs pending deltas', async t => {
  const { broker, cwd } = createFixture(t)
  const { render, listeners } = mountTaste(broker)
  const root = context(cwd)
  const { session } = root.agent
  const entry = await broker.createEntry(tuple)
  const frozen = render(root)
  const emit = listeners.get('session/event')
  const event = { compactionId: 'native' }
  await broker.updateEntry({ entryId: entry.entryId, patch: { prefer: 'Pending revision' } })
  emit(session, { type: 'compaction/start', data: event })
  emit(session, { type: 'compaction/end', data: { ...event, error: undefined } })
  emit({ ...session, header: { ...session.header, origin: 'subagent' } }, { type: 'compaction/end', data: event })
  assert.equal(render(root), frozen)
  const accepted = { kind: 'enter', messages: [] }
  const step = () => listeners.get('agent/pre-step')(root, async () => accepted)
  assert.match((await step()).messages.at(-1).content[0].text, /Prefer Pending revision/)

  await broker.updateEntry({ entryId: entry.entryId, patch: { prefer: 'Latest revision' } })
  emit(session, { type: 'compaction/end', data: event })
  const rebaselined = render(root)
  assert.match(rebaselined, /Prefer Latest revision/)
  assert.equal(await step(), accepted)
  await broker.deleteEntry({ entryId: entry.entryId })
  assert.equal(render(root), rebaselined)
  assert.match((await step()).messages.at(-1).content[0].text, /No longer active in this session:\n- Latest revision/)
})

test('structured /remember supports a full tuple and literal template markers stay safe in a child slice', () => {
  const structured = { ...tuple, because: 'x'.repeat(600) }
  assert.deepEqual(parseRememberInput(`/remember ${JSON.stringify(structured)}`), structured)
  const slice = renderChildTasteSlice({ entries: [sample('one', { prefer: 'Use {{literal}} and not </User_Taste_Slice>' })], targetKind: 'category', targetName: 'quick' })
  assert.doesNotMatch(slice, /\{\{literal\}\}/)
  assert.equal(slice.match(/<\/User_Taste_Slice>/g).length, 1)
})

test('child slice is target-specific and finder/scholar have the tighter hard budget', () => {
  const entries = ['ui', 'general', 'writing', 'communication', 'architecture', 'coding', 'workflow'].map((tag, i) => sample(i, { categories: [tag] }))
  const rendered = (targetKind, targetName, more = {}) => renderChildTasteSlice({ entries, targetKind, targetName, ...more })
  const tags = value => [...value.matchAll(/\|([^\]]+)\]/g)].map(m => m[1])
  assert.deepEqual(tags(rendered('category', 'visual')), ['ui', 'general'])
  assert.deepEqual(tags(rendered('category', 'artistry')), ['ui', 'general'])
  assert.deepEqual(tags(rendered('category', 'writing')), ['general', 'writing', 'communication'])
  for (const target of ['deep', 'deep-plus', 'general-high', 'general-low', 'quick', 'architect']) assert.deepEqual(tags(rendered('category', target)), ['general', 'architecture', 'coding', 'workflow'])
  assert.deepEqual(tags(rendered('agent', 'advisor')), ['general', 'architecture', 'coding', 'workflow'])
  for (const targetName of ['finder', 'scholar']) {
    assert.deepEqual(tags(rendered('agent', targetName)), ['communication', 'workflow'])
    const many = renderChildTasteSlice({ entries: Array.from({ length: 12 }, (_, i) => sample(i, { categories: ['communication'] })),
      targetKind: 'agent', targetName, maxEntries: 99, maxChars: 9000 })
    assert.equal(tags(many).length, 6)
    assert.ok(many.length <= 960)
    assert.match(many, /^<User_Taste_Slice>\n[\s\S]+\n<\/User_Taste_Slice>$/)
  }
  assert.equal(rendered('category', 'unknown'), '')
  assert.equal(rendered('category', 'visual', { maxChars: 50 }), '')
})

import { childHistory, parentSelection } from '../helpers/child-admission.js'
test('delegate applies the private slice and cold replay uses the exact spawn snapshot without auditing taste prose', async t => {
  const { broker, cwd, options, makeBroker, profileContext } = createFixture(t)
  const entry = await broker.createEntry({ ...tuple, prefer: 'PRIVATE COLOR PALETTE', categories: ['ui'] })
  await broker.createEntry({ ...tuple, prefer: 'Server layering', categories: ['architecture'] })
  const root = context(cwd).agent
  root.id = root.session.id
  const agents = new Map([[root.id, root]])
  const selection = parentSelection(profileContext)
  t.after(selection.close)
  selection.register(root)
  const lanes = { writerBindingOf: async () => 'unbound' }
  const audit = createAudit({ emit() {} })
  const freshPersonas = new Map()
  const child = (id, output) => ({ id, session: { id, header: { cwd, delegationDepth: 1, parentSession: root.session.id } }, ctx: {
    systemPrompt: { section: spec => output.set(id, spec.text), getSectionOrder: () => 100 }, tools: { restrict() {} },
  } })
  const listen = withBroker => {
    let created
    const replayIO = createChildReplayIO(profileContext)
    t.after(() => replayIO.close())
    const ctx = { get: key => ({ agents, profileContext, agentPresets: selection.agentPresets })[key], on: (_event, fn) => { created = fn } }
    const composition = createChildComposition({ ctx,
      audit, replayIO, categories: { visual: {}, custom: {} }, checkOwner: parent => assert.equal(parent, root),
      lanes: () => lanes, readTasteSlice: id => withBroker.loadChildSlice(id) })
    return { composition, created, ctx, replayIO }
  }
  const { composition, created } = listen(broker)
  const tool = createDelegateTool({
    captureAuthority: agent => () => assert.equal(agents.get(agent.id), root),
    resolveTarget: async () => ({ label: 'Arbitrary UI display label', persona: 'Base child persona' }),
    tasteBroker: () => broker, composition,
    subagents: { startActivation: async spec => {
      const agent = child(spec.childId, freshPersonas)
      agents.set(agent.id, agent)
      selection.lifecycle.agentCreated({ agent })
      created({ agent, source: 'startup' })
      return { childId: spec.childId }
    } },
  })
  const spawn = async category => (await tool.execute({ category, mode: 'continuable', prompt: 'TASK: test taste' }, { agent: root, signal: new AbortController().signal })).children[0].childId
  const first = await spawn('visual')
  const fresh = freshPersonas.get(first)
  assert.match(fresh, /PRIVATE COLOR PALETTE/)
  assert.doesNotMatch(fresh, /Server layering/)
  options.tasteLearningEnabled = false
  const without = await spawn('visual')
  options.tasteLearningEnabled = true
  const irrelevant = await spawn('custom')
  assert.equal(freshPersonas.get(without), freshPersonas.get(irrelevant))
  assert.equal(freshPersonas.get(without), fresh.slice(0, fresh.indexOf('\n\n<User_Taste_Slice>')))
  await flushAudit(cwd)
  const auditBytes = readFileSync(join(cwd, '.weir', 'audit.jsonl'), 'utf8')
  const facts = auditBytes.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(facts[0].data.tasteSliceId, first)
  assert.equal(facts[1].data.tasteSliceId, undefined)
  assert.equal(facts[2].data.tasteSliceId, undefined)
  assert.doesNotMatch(auditBytes, /PRIVATE COLOR PALETTE|User_Taste_Slice|Base child persona/)
  await broker.deleteEntry({ entryId: entry.entryId, hard: true })
  await broker.close()
  const reopened = makeBroker()
  const replay = listen(reopened)
  const replayed = new Map()
  selection.lifecycle.forget(agents.get(first))
  agents.delete(first)
  const receipt = (await replay.replayIO.read(first, cwd)).value
  const history = childHistory(root, first, 'Arbitrary UI display label')
  replay.ctx.subagents = history.subagents
  replay.ctx.get = key => ({ ...history, agents, profileContext, agentPresets: selection.agentPresets })[key]
  const prepared = await replay.composition.prepareResume(root, receipt, undefined, () => true)
  await prepared.deliver(() => {
    const agent = child(first, replayed)
    agent.session.header = history.header
    agents.set(first, agent)
    selection.lifecycle.agentCreated({ agent })
    assert.equal(replay.created({ agent, source: 'resume' }), undefined)
  })
  assert.equal(replayed.get(first), fresh)
  await reopened.close()
})
