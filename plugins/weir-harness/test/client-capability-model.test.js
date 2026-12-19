import { createSkillIdentity, skillIdentityKey } from '../src/capabilities/skill-identity.js'
// Client view-model for the capability Badge and manager (tasks 12.2/12.3/12.5).
import { test, expect } from './helpers.js'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

function loadModel() {
  const source = readFileSync(fileURLToPath(new URL('../lib/client.capability-model.js', import.meta.url)), 'utf8')
  const loaded = {}
  const sandbox = { __ModuleLoader__: { load: ({ factory }) => { loaded.exports = factory(() => { throw new Error('zero-dependency chunk') }) } } }
  sandbox.window = sandbox
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  return loaded.exports
}

const realmless = (value) => JSON.parse(JSON.stringify(value))
const model = Object.fromEntries(Object.entries(loadModel()).map(([key, fn]) => [key, (...args) => realmless(fn(...args))]))

test('12.2 warning/incomplete receipts cannot prove counts; complete empty receipt is zero', () => {
  const receipt = { status: 'applied', revision: 10, effective: { skills: [], mcpServers: [] }, warnings: ['selection-unavailable'] }
  const state = model.badgeStateOf(receipt, { dirty: true })
  expect(state.known).toBe(false)
  expect(state.unavailable).toEqual(['selection-unavailable'])
  expect(state.draftDirty).toBe(true)
  expect(model.badgeStateOf({ ...receipt, warnings: [] }, null).known).toBe(true)
  expect(model.badgeStateOf({ ...receipt, warnings: [] }, null).applied).toEqual({ skills: 0, mcpServers: 0 })
  expect(model.badgeStateOf({ status: 'applied', effective: { skills: [] }, warnings: [] }, null).known).toBe(false)
  expect(model.badgeStateOf(null, null).known).toBe(false)
})

test('12.2 the manager partitions skills with source labels and MCP into managed/unmanaged', () => {
  const partition = model.partitionManagerListing({
    skills: [
      { name: 'deep-work', description: 'x', scope: 'weir-builtin', status: 'parsed', selected: true },
      { name: 'tool-skill', description: 'y', scope: 'project', status: 'parsed', selected: false, conflict: true },
    ],
    mcpServers: [
      { identity: 'docs', state: 'mounted' },
      { identity: 'gamma', state: 'unmanaged' },
    ],
  })
  expect(partition.skills[0].source).toBe('Weir builtin')
  expect(partition.skills[1].source).toBe('project')
  expect(partition.skills[1].conflict).toBe(true)
  expect(partition.mcpManaged.map((server) => server.identity)).toEqual(['docs'])
  expect(partition.mcpUnmanaged.map((server) => server.identity)).toEqual(['gamma'])
})

test('unparsed basenames are searchable in their own scopes, not legacy candidates', () => {
  const listing = { skills: [
    { entryName: 'broken-example', scope: 'user', reason: 'invalid-frontmatter' },
    { entryName: 'empty.md', scope: 'project', reason: 'invalid-frontmatter' },
    { entryName: 'missing', scope: 'custom', reason: 'unreadable' },
  ].map(row => ({ ...row, status: 'unparsed', identity: null, selected: false })) }
  const rows = model.partitionManagerListing(listing).skills
  expect(model.groupSkillRows(rows).map(group => [group.key, group.rows[0].name])).toEqual([
    ['user', 'broken-example'], ['project', 'empty.md'], ['custom', 'missing'],
  ])
  expect(model.filterSkillRows(rows, 'EMPTY.MD')).toEqual([rows[1]])
  expect(rows[2].reason).toBe('unreadable')
  expect(model.skillDraftConflicts({ skills: ['missing'] }, listing).unresolved[0].state).toBe('unknown')
})

test('12.2 unsupported conditions stay explicit, loading and unknown stay distinct', () => {
  expect(model.managerConditionState([])).toBe('supported')
  expect(model.managerConditionState(['exec.signal unavailable'])).toBe('unsupported')
  expect(model.managerConditionState(null)).toBe('unknown')
})

test('12.5 second-window frames refresh only the named session; no subscription degrades to a refresh hint', () => {
  expect(model.frameRefreshesSession({ sessionId: 's-1' }, 's-1')).toBe(true)
  expect(model.frameRefreshesSession({ sessionId: 's-2' }, 's-1')).toBe(false)
  expect(model.frameRefreshesSession(null, 's-1')).toBe(false)
  expect(model.convergenceHintOf({ subscribed: true })).toBeNull()
  expect(model.convergenceHintOf({ subscribed: false })).toBe('refresh to sync')
})

test('12.3 the draft seeds from the receipt with the CAS revision and toggles recompute dirty', () => {
  const draft = model.draftFromReceipt({ revision: 4, effective: { skills: ['a', 'b'], mcpServers: ['docs'] } })
  expect(draft.revision).toBe(4)
  expect(draft.dirty).toBe(false)
  const removed = model.draftToggle(draft, 'skills', 'a')
  expect(removed.skills).toEqual(['b'])
  expect(removed.dirty).toBe(true)
  // Toggling back restores the applied sets and clears dirty.
  const restored = model.draftToggle(removed, 'skills', 'a')
  expect(restored.dirty).toBe(false)
  const added = model.draftToggle(draft, 'mcpServers', 'gamma')
  expect(added.mcpServers).toEqual(['docs', 'gamma'])
  expect(added.dirty).toBe(true)
})

test('applied proof comes only from a complete receipt and survives local draft staging', () => {
  const receipt = { status: 'applied', revision: 0, effective: { skillIdentities: [], mcpServers: [], digest: 'c'.repeat(64) }, warnings: [] }
  const base = model.draftFromReceipt(receipt)
  expect(base.appliedDigest).toBe(receipt.effective.digest)
  expect(base.appliedSourceIssue).toBeNull()
  const staged = model.draftFromPreset({ selection: { skills: ['new'], mcpServers: [], unresolvedRefs: [] } }, base)
  expect(staged.appliedDigest).toBe(receipt.effective.digest)
  expect(staged.appliedSourceIssue).toBeNull()
  expect(model.draftFromReceipt({ ...receipt, effective: { skillIdentities: [], mcpServers: [] } }).appliedSourceIssue).toBe('receipt')
  expect(model.draftFromReceipt({ ...receipt, warnings: ['provider-unavailable'] }).appliedSourceIssue).toBe('unavailable')
  expect(model.draftFromReceipt({ ...receipt, effective: { mcpServers: [], digest: receipt.effective.digest } }).appliedSourceIssue).toBe('receipt')
  expect(model.presetWriteOutcomeOf({ status: 'source-unavailable', missing: ['gone'] })).toEqual({ kind: 'source-unavailable', missing: ['gone'] })
})

test('degraded refresh retains the staged draft and revokes applied-source proof', () => {
  const complete = { status: 'applied', revision: 9, effective: { skills: [], skillIdentities: [], mcpServers: [], digest: 'a'.repeat(64) }, warnings: [] }
  const staged = model.draftFromPreset({ selection: { skills: ['keep'], mcpServers: [], unresolvedRefs: [] } }, model.draftFromReceipt(complete))
  const degraded = { status: 'applied', revision: 10, effective: { skills: [], skillIdentities: [], mcpServers: [], digest: 'b'.repeat(64) }, warnings: ['selection-unavailable'] }
  const kept = model.draftAfterRefresh(staged, degraded)
  expect(kept.skills).toEqual(['keep'])
  expect(kept.revision).toBe(9)
  expect(kept.appliedSourceIssue).toBe('unavailable')
  expect(kept.appliedDigest).toBeUndefined()
  expect(kept.unknownBaseline).toBe(true)
  expect(kept.overwriteConfirmed).toBe(false)
  const initial = model.draftAfterRefresh(null, degraded)
  expect(initial.revision).toBe(10)
  expect(initial.unknownBaseline).toBe(true)
  expect(initial.appliedSourceIssue).toBe('unavailable')
  expect(model.draftToggle(initial, 'skills', 'new').overwriteConfirmed).toBe(false)
  expect(model.draftAfterRefresh(null, complete).revision).toBe(9)
  const recovered = model.draftAfterRefresh(kept, complete)
  expect(recovered.skills).toEqual(['keep'])
  expect(recovered.appliedSourceIssue).toBeNull()
  expect(recovered.appliedDigest).toBe(complete.effective.digest)
  const changedBase = { ...complete, effective: { ...complete.effective, skills: ['other'], skillIdentities: ['other'] } }
  expect(model.draftAfterRefresh(staged, changedBase).appliedSourceIssue).toBe('receipt')
  expect(model.draftAfterRefresh(staged, changedBase).appliedDigest).toBeUndefined()
})

test('12.3 engine responses map onto the commit states', () => {
  expect(model.commitOutcomeOf({ status: 'applied', revision: 5 })).toEqual({ phase: 'applied', revision: 5, skipped: [] })
  // preset-skill-applicability: an applied commit carries the skipped report through.
  expect(model.commitOutcomeOf({ status: 'applied', revision: 6, skipped: [{ name: 'creative-only', reason: 'not applicable in this agent preset' }, { broken: true }] })).toEqual({
    phase: 'applied', revision: 6, skipped: [{ name: 'creative-only', reason: 'not applicable in this agent preset' }],
  })
  const conflict = model.commitOutcomeOf({ status: 'revision-conflict', current: { revision: 6 } })
  expect(conflict.phase).toBe('revision-conflict')
  expect(conflict.draftKept).toBe(true)
  expect(model.commitOutcomeOf({ status: 'indeterminate', receipt: { requestId: 'r-9' } })).toEqual({ phase: 'indeterminate', requestId: 'r-9', queryable: true })
  expect(model.commitOutcomeOf({ status: 'missing', missing: ['x'] })).toEqual({ phase: 'missing', names: ['x'], draftKept: true })
  expect(model.commitOutcomeOf({ status: 'rejected', reason: 'unauthenticated:x' }).phase).toBe('failed')
  expect(model.commitOutcomeOf(null).draftKept).toBe(true)
})

// ---- Manager redesign model half (D3, lane capability-manager-panel-050) ----

test('D3 groupSkillRows orders the fixed scope groups, drops empty ones, buckets unknown scopes as other', () => {
  const groups = model.groupSkillRows([
    { scopeKey: 'project', name: 'p1' },
    { scopeKey: 'weir-builtin', name: 'b1' },
    { scopeKey: 'weird', name: 'w1' },
    { scopeKey: 'user', name: 'u1' },
    { scopeKey: 'custom', name: 'c1' },
  ])
  expect(groups.map((group) => group.key)).toEqual(['weir-builtin', 'user', 'project', 'custom', 'other'])
  expect(groups[0].label).toBe('Weir builtin')
  expect(groups[1].label).toBe('user')
  expect(groups[4].label).toBe('other')
  expect(groups[4].rows[0].name).toBe('w1')
  expect(model.groupSkillRows([])).toEqual([])
  expect(model.groupSkillRows(null)).toEqual([])
})

test('D3 filterSkillRows matches name and description case-insensitively; a blank query passes everything', () => {
  const rows = [
    { name: 'deep-work', description: 'Focus blocks' },
    { name: 'api-design', description: 'REST reviews' },
  ]
  expect(model.filterSkillRows(rows, 'DEEP').map((row) => row.name)).toEqual(['deep-work'])
  expect(model.filterSkillRows(rows, 'rest').map((row) => row.name)).toEqual(['api-design'])
  expect(model.filterSkillRows(rows, '  ')).toEqual(rows)
  expect(model.filterSkillRows(rows, '').length).toBe(2)
  expect(model.filterSkillRows(null, 'x')).toEqual([])
})

test('D3 draftDiffOf nets adds/removes per kind against the applied sets', () => {
  const draft = {
    skills: ['a', 'c'],
    mcpServers: ['docs', 'gamma'],
    applied: { skills: ['a', 'b'], mcpServers: ['docs'] },
  }
  expect(model.draftDiffOf(draft)).toEqual({ skillsAdded: 1, skillsRemoved: 1, mcpAdded: 1, mcpRemoved: 0, any: true })
  const clean = { skills: ['a'], mcpServers: [], applied: { skills: ['a'], mcpServers: [] } }
  expect(model.draftDiffOf(clean).any).toBe(false)
  expect(model.draftDiffOf(null)).toEqual({ skillsAdded: 0, skillsRemoved: 0, mcpAdded: 0, mcpRemoved: 0, any: false })
})

test('D3 mcpAddErrorsOf validates identity as a store segment and command as required', () => {
  expect(model.mcpAddErrorsOf({ identity: '', command: 'x' }).identity).toBe('required')
  expect(model.mcpAddErrorsOf({ identity: 'bad name!', command: 'x' }).identity).toBe('invalid')
  expect(model.mcpAddErrorsOf({ identity: 'ok-name_1', command: ' ' }).command).toBe('required')
  expect(model.mcpAddErrorsOf({ identity: 'ok-name_1', command: 'npx srv' })).toEqual({})
})

test('D3 draftFromPreset stages only the resolved sets, carries unresolved refs, keeps the CAS base', () => {
  const document = {
    selection: {
      skills: ['b', 'a'],
      mcpServers: ['docs'],
      unresolvedRefs: [{ kind: 'skill', ref: { name: 'gone' } }],
    },
  }
  const staged = model.draftFromPreset(document, { applied: { skills: ['a'], mcpServers: [] }, revision: 7 })
  expect(staged.skills).toEqual(['a', 'b']) // sorted staging
  expect(staged.mcpServers).toEqual(['docs'])
  expect(staged.revision).toBe(7)
  expect(staged.unresolvedRefs).toEqual([{ kind: 'skill', ref: { name: 'gone' } }])
  expect(staged.dirty).toBe(true)
  // Identical resolved sets are not dirty; a missing current draft falls back to empty applied sets.
  const clean = model.draftFromPreset({ selection: { skills: [], mcpServers: [] } }, { applied: { skills: [], mcpServers: [] }, revision: 3 })
  expect(clean.dirty).toBe(false)
  expect(clean.revision).toBe(3)
  expect(model.draftFromPreset(null, null).revision).toBe(0)
})

test('D3 presetRowOf coerces scope/name/counts; groupPresets splits and sorts namespaces', () => {
  const row = model.presetRowOf({ scope: 'workspace', presetId: 'p-1', name: '', revision: 'x', counts: { skills: 2, mcpServers: -1 } })
  expect(row.scope).toBe('workspace')
  expect(row.name).toBe('p-1') // empty display name falls back to the id
  expect(row.revision).toBe(0)
  expect(row.counts).toEqual({ skills: 2, mcpServers: 0, unresolvedRefs: 0 })
  expect(model.presetRowOf({ scope: 'other', presetId: 42 }).scope).toBe('global')

  const grouped = model.groupPresets({
    workspaceKey: 'ws-1',
    presets: [
      { scope: 'global', presetId: 'g-2', name: 'zeta', counts: {} },
      { scope: 'workspace', presetId: 'w-1', name: 'beta', counts: {} },
      { scope: 'global', presetId: 'g-1', name: 'alpha', counts: {} },
    ],
  })
  expect(grouped.workspaceKey).toBe('ws-1')
  expect(grouped.global.map((preset) => preset.name)).toEqual(['alpha', 'zeta'])
  expect(grouped.workspace.map((preset) => preset.presetId)).toEqual(['w-1'])
  expect(model.groupPresets(null)).toEqual({ workspaceKey: null, global: [], workspace: [] })
})

test('D3 presetWriteOutcomeOf categorizes every explicit status, never a silent overwrite', () => {
  expect(model.presetWriteOutcomeOf({ status: 'created', presetId: 'p', revision: 1 })).toEqual({ kind: 'created', presetId: 'p', revision: 1 })
  expect(model.presetWriteOutcomeOf({ status: 'edited', presetId: 'p', revision: 2 }).kind).toBe('edited')
  expect(model.presetWriteOutcomeOf({ status: 'deleted', revision: 3 })).toEqual({ kind: 'deleted', revision: 3 })
  expect(model.presetWriteOutcomeOf({ status: 'name-conflict', with: 'x' })).toEqual({ kind: 'name-conflict', with: 'x' })
  expect(model.presetWriteOutcomeOf({ status: 'rename-required' }).kind).toBe('name-conflict')
  expect(model.presetWriteOutcomeOf({ status: 'revision-conflict' })).toEqual({ kind: 'revision-conflict' })
  expect(model.presetWriteOutcomeOf({ status: 'exists', presetId: 'p' })).toEqual({ kind: 'exists', presetId: 'p' })
  expect(model.presetWriteOutcomeOf({ status: 'no-workspace' })).toEqual({ kind: 'no-workspace' })
  expect(model.presetWriteOutcomeOf({ status: 'mystery' }).kind).toBe('error')
  expect(model.presetWriteOutcomeOf(null).kind).toBe('error')
})

test('D3 importFeedbackOf categorizes created-with-counts, name conflict, rejection and failure', () => {
  expect(model.importFeedbackOf({ status: 'created', presetId: 'p', bound: { mcpServers: 2, unresolvedRefs: 1 } }))
    .toEqual({ kind: 'created', presetId: 'p', bound: 2, unresolved: 1 })
  expect(model.importFeedbackOf({ status: 'name-conflict', with: 'n' })).toEqual({ kind: 'name-conflict', with: 'n' })
  expect(model.importFeedbackOf({ status: 'rejected', reason: 'poison' })).toEqual({ kind: 'rejected', reason: 'poison' })
  expect(model.importFeedbackOf({ status: 'no-workspace' })).toEqual({ kind: 'no-workspace' })
  expect(model.importFeedbackOf({ status: 'odd' }).kind).toBe('error')
  expect(model.importFeedbackOf(null).kind).toBe('error')
  expect(model.importFeedbackOf({ error: true }).kind).toBe('error')
})

test('D3 presetExportTextOf pretty-prints the document and names every failure', () => {
  const ok = model.presetExportTextOf({ status: 'ok', format: 'package', document: { version: 2, name: 'x' } })
  expect(ok.kind).toBe('ok')
  expect(ok.text).toBe(JSON.stringify({ version: 2, name: 'x' }, null, 2))
  expect(model.presetExportTextOf({ status: 'absent' }).kind).toBe('error')
  expect(model.presetExportTextOf({ status: 'ok', document: { big: 1n } })).toEqual({ kind: 'error', status: 'unserializable' })
  expect(model.presetExportTextOf(null).kind).toBe('error')
})

test('D3 defaultStateOf distinguishes none, cleared, explicit empty and entries', () => {
  expect(model.defaultStateOf({ status: 'absent', workspaceKey: 'w' })).toEqual({ kind: 'none', cleared: false, workspaceKey: 'w' })
  expect(model.defaultStateOf({ status: 'ok', cleared: true, revision: 2 })).toEqual({ kind: 'none', cleared: true, revision: 2, workspaceKey: null })
  expect(model.defaultStateOf({ status: 'ok', revision: 1, snapshot: { skills: [], mcpServers: [] } })).toEqual({ kind: 'empty', revision: 1, unresolvedRefs: 0, workspaceKey: null })
  const entries = model.defaultStateOf({ status: 'ok', revision: 4, snapshot: { skills: ['a'], mcpServers: ['d'], unresolvedRefs: ['x'] } })
  expect(entries).toEqual({ kind: 'entries', revision: 4, skills: 1, mcpServers: 1, unresolvedRefs: 1, workspaceKey: null })
  expect(model.defaultStateOf({ status: 'no-workspace' })).toEqual({ kind: 'unsupported' })
  expect(model.defaultStateOf(null).kind).toBe('error')
})

test('D3 defaultWriteOutcomeOf categorizes saved, cleared and the conflict statuses', () => {
  expect(model.defaultWriteOutcomeOf({ status: 'saved', revision: 2 })).toEqual({ kind: 'saved', revision: 2 })
  expect(model.defaultWriteOutcomeOf({ status: 'cleared', revision: 3 })).toEqual({ kind: 'cleared', revision: 3 })
  expect(model.defaultWriteOutcomeOf({ status: 'revision-conflict' })).toEqual({ kind: 'revision-conflict' })
  expect(model.defaultWriteOutcomeOf({ status: 'no-workspace' })).toEqual({ kind: 'no-workspace' })
  expect(model.defaultWriteOutcomeOf(null).kind).toBe('error')
})

test('D3 unresolvedLabelOf prefers name, then ref, then hint, then JSON', () => {
  expect(model.unresolvedLabelOf('plain')).toBe('plain')
  expect(model.unresolvedLabelOf({ name: 'skill-a', ref: 'r' })).toBe('skill-a')
  expect(model.unresolvedLabelOf({ ref: 'org/repo#x' })).toBe('org/repo#x')
  expect(model.unresolvedLabelOf({ hint: 'install first' })).toBe('install first')
  // The wrapped {kind, ref:{...}} shape import binding and the v2 dry-run send.
  expect(model.unresolvedLabelOf({ kind: 'skill', ref: { name: 'remote-x', repository: 'org/repo' } })).toBe('remote-x')
  expect(model.unresolvedLabelOf({ other: 1 })).toBe('{"other":1}')
  expect(model.unresolvedLabelOf(null)).toBe('unresolved')
})

// ---- Version-2 package export/import (D6, task 6.4) ----

test('6.4 packageVersionOf routes only a real version-2 package to the two-phase flow', () => {
  expect(model.packageVersionOf({ version: 2, name: 'pack' })).toBe(2)
  expect(model.packageVersionOf({ version: 1, name: 'doc' })).toBeNull()
  expect(model.packageVersionOf({ version: '2' })).toBeNull()
  expect(model.packageVersionOf([{ version: 2 }])).toBeNull()
  expect(model.packageVersionOf(null)).toBeNull()
  expect(model.packageVersionOf('x')).toBeNull()
})

test('6.4 importDryRunOf summarizes install rows, collisions and unresolved refs (zero writes)', () => {
  const summary = model.importDryRunOf({
    status: 'dry-run',
    install: [
      { targetScope: 'project', name: 'alpha', fileCount: 3, targetRoot: '/ws/skills', collision: true },
      { targetScope: 'user', name: 'beta', fileCount: 1, targetRoot: '/u/skills' },
    ],
    collisions: [{ targetScope: 'project', name: 'alpha' }],
    unresolved: [{ kind: 'skill', ref: { name: 'remote-x' } }],
  })
  expect(summary.kind).toBe('summary')
  expect(summary.install).toEqual([
    { targetScope: 'project', name: 'alpha', fileCount: 3, targetRoot: '/ws/skills', collision: true },
    { targetScope: 'user', name: 'beta', fileCount: 1, targetRoot: '/u/skills', collision: false },
  ])
  expect(summary.collisions).toEqual([{ targetScope: 'project', name: 'alpha' }])
  expect(summary.hasCollisions).toBe(true)
  expect(summary.unresolved).toEqual([{ kind: 'skill', ref: { name: 'remote-x' } }])
  // Row flags alone (no explicit list) still arm the decision control.
  expect(model.importDryRunOf({ status: 'dry-run', install: [{ targetScope: 'user', name: 'b', fileCount: 1, targetRoot: '/u', collision: true }] }).hasCollisions).toBe(true)
  expect(model.importDryRunOf({ status: 'dry-run', install: [] }).hasCollisions).toBe(false)
})

test('6.4 importDryRunOf keeps the atomic rejection and unsupported surfaces explicit', () => {
  expect(model.importDryRunOf({ status: 'rejected', reason: 'oversized' })).toEqual({ kind: 'rejected', reason: 'oversized' })
  expect(model.importDryRunOf({ status: 'no-workspace' })).toEqual({ kind: 'no-workspace' })
  expect(model.importDryRunOf({ status: 'created' }).kind).toBe('error')
  expect(model.importDryRunOf(null).kind).toBe('error')
  expect(model.importDryRunOf({ error: true }).kind).toBe('error')
})

test('6.4 importConfirmReadyOf requires a summary and, with collisions, an explicit decision', () => {
  expect(model.importConfirmReadyOf(null, 'cancel')).toBe(false)
  const clean = { kind: 'summary', hasCollisions: false }
  expect(model.importConfirmReadyOf(clean, undefined)).toBe(true)
  const colliding = { kind: 'summary', hasCollisions: true }
  expect(model.importConfirmReadyOf(colliding, 'cancel')).toBe(true)
  expect(model.importConfirmReadyOf(colliding, 'replace')).toBe(true)
  expect(model.importConfirmReadyOf(colliding, 'coexist')).toBe(true)
  expect(model.importConfirmReadyOf(colliding, undefined)).toBe(false)
  expect(model.importConfirmReadyOf(colliding, 'overwrite')).toBe(false)
})

test('6.4 importConfirmOutcomeOf renders installed rows with the final on-disk names and collision decisions', () => {
  const outcome = model.importConfirmOutcomeOf({
    status: 'created',
    presetId: 'p-1',
    bound: { mcpServers: 1, unresolvedRefs: 2 },
    installed: [
      { targetScope: 'project', name: 'alpha', target: 'alpha', fileCount: 3, status: 'installed' },
      { targetScope: 'user', name: 'beta', target: 'beta-2', fileCount: 1, status: 'coexist-distinct' },
    ],
    collisions: [{ targetScope: 'user', name: 'beta', decision: 'coexist-distinct' }],
    unresolved: ['x', 'y'],
  })
  expect(outcome.kind).toBe('created')
  expect(outcome.presetId).toBe('p-1')
  expect(outcome.bound).toBe(1)
  expect(outcome.unresolved).toBe(2)
  expect(outcome.installed).toEqual([
    { targetScope: 'project', name: 'alpha', fileCount: 3, status: 'installed' },
    { targetScope: 'user', name: 'beta-2', fileCount: 1, status: 'coexist-distinct' },
  ])
  expect(outcome.collisions).toEqual([{ targetScope: 'user', name: 'beta', decision: 'coexist-distinct' }])
  // A missing bound block falls back to the unresolved list length.
  expect(model.importConfirmOutcomeOf({ status: 'created', unresolved: ['a'] }).unresolved).toBe(1)
})

test('6.4 import confirmation preserves installed side effects and unconfirmed preset status on failed publication', () => {
  expect(model.importConfirmOutcomeOf({ status: 'preset-unconfirmed', installed: [{ name: 'alpha' }], presetStatus: 'unconfirmed' }))
    .toEqual({ kind: 'preset-unconfirmed', installed: [{ name: 'alpha' }], presetStatus: 'unconfirmed' })
  expect(model.importConfirmOutcomeOf({ status: 'write-failed', installed: [{ name: 'alpha' }], presetStatus: 'unconfirmed' }))
    .toEqual({ kind: 'write-failed', installed: [{ name: 'alpha' }], presetStatus: 'unconfirmed' })
  expect(model.importConfirmOutcomeOf({ error: true, installed: [{ name: 'alpha' }], presetStatus: 'unconfirmed' }))
    .toEqual({ kind: 'error', installed: [{ name: 'alpha' }], presetStatus: 'unconfirmed' })
})

test('6.4 importConfirmOutcomeOf names install-failed with the rollback count, missing roots and conflicts', () => {
  expect(model.importConfirmOutcomeOf({ status: 'install-failed', reason: 'disk full', rolledBack: 5 }))
    .toEqual({ kind: 'install-failed', reason: 'disk full', rolledBack: 5 })
  expect(model.importConfirmOutcomeOf({ status: 'no-target-root', targetScope: 'user' }))
    .toEqual({ kind: 'no-target-root', targetScope: 'user' })
  expect(model.importConfirmOutcomeOf({ status: 'name-conflict', with: 'n' })).toEqual({ kind: 'name-conflict', with: 'n' })
  expect(model.importConfirmOutcomeOf({ status: 'rejected', reason: 'poison' })).toEqual({ kind: 'rejected', reason: 'poison' })
  expect(model.importConfirmOutcomeOf({ status: 'no-workspace' })).toEqual({ kind: 'no-workspace' })
  expect(model.importConfirmOutcomeOf(null).kind).toBe('error')
})

test('6.4 exportFileNameOf slugs the preset name, falls back to the id, then to preset', () => {
  expect(model.exportFileNameOf('My Travel Pack!', 'p-1')).toBe('my-travel-pack.json')
  expect(model.exportFileNameOf('旅行包', 'pack-01')).toBe('pack-01.json') // no ASCII content in the name
  expect(model.exportFileNameOf('', '')).toBe('preset.json')
  expect(model.exportFileNameOf(null, null)).toBe('preset.json')
  expect(model.exportFileNameOf('  spaced   name  ', null)).toBe('spaced-name.json')
  expect(model.exportFileNameOf('x'.repeat(200), null)).toBe(`${'x'.repeat(64)}.json`)
})

// Visual polish (capabilities-panel-visual-polish): the view color-codes
// source tags by scope family — the model must keep exposing scopeKey for
// exactly the families the S table maps (weir-builtin/user/project/custom).
test('visual polish: skillRowOf keeps exposing scopeKey for the scope→hue tag families', () => {
  const partition = model.partitionManagerListing({
    skills: [
      { name: 'b1', scope: 'weir-builtin', status: 'parsed' },
      { name: 'u1', scope: 'user', status: 'parsed' },
      { name: 'p1', scope: 'project', status: 'parsed' },
      { name: 'c1', scope: 'custom', status: 'parsed' },
      { name: 'x1', status: 'parsed' },
    ],
    mcpServers: [],
  })
  expect(partition.skills.map((row) => row.scopeKey)).toEqual(['weir-builtin', 'user', 'project', 'custom', 'unknown'])
  // The display label stays independent of the hue key (12.2 contract).
  expect(partition.skills[0].source).toBe('Weir builtin')
  expect(partition.skills[4].source).toBe('unknown')
})

const identity = (root) => createSkillIdentity({ scope: 'custom', root, name: 'same', opaqueId: root })

test('identity keys mirror server normalization and reject non-identities', () => {
  const fixtures = [
    { scope: 'project', root: '/portable', name: 'same', provenance: { z: 'last', a: 'first' }, opaqueId: 'ignored' },
    { scope: 'custom', root: '/local', name: 'same', opaqueId: 'machine' },
    { scope: 'user', root: '/null', name: 'same', provenance: null, opaqueId: 'local' },
  ]
  for (const fixture of fixtures) {
    expect(model.skillIdentityKeyOf(fixture)).toBe(skillIdentityKey(fixture))
    expect(model.skillIdentityKeyOf(createSkillIdentity(fixture))).toBe(skillIdentityKey(fixture))
  }
  for (const invalid of [null, 'same', {}, { scope: 'user', root: 1, name: 'same' }]) {
    expect(model.skillIdentityKeyOf(invalid)).toBe(null)
  }
  expect(model.skillEntryKeyOf('same')).toBe('name:same')
  expect(model.skillEntryKeyOf({})).toBe(null)
})

test('same-named identities toggle independently with exact diff counts', () => {
  const a = identity('/a'), b = identity('/b')
  const base = model.draftFromReceipt({ effective: { skills: ['same'], skillIdentities: [a], mcpServers: [] } })
  expect(base.skills).toEqual([a])
  expect(base.applied.skills).toEqual([a])
  const added = model.draftToggle(base, 'skills', b)
  expect(added.skills).toEqual([a, b])
  expect(model.draftDiffOf(added)).toEqual({ skillsAdded: 1, skillsRemoved: 0, mcpAdded: 0, mcpRemoved: 0, any: true })
  const removed = model.draftToggle(added, 'skills', JSON.parse(JSON.stringify(a)))
  expect(removed.skills).toEqual([b])
  expect(model.draftToggle(added, 'skills', b).dirty).toBe(false)
  expect(model.draftFromReceipt({ effective: { skills: ['z', 'a'] } }).skills).toEqual(['a', 'z'])
  expect(model.draftFromReceipt({ effective: { skills: ['same'], skillIdentities: [] } }).skills).toEqual([])
})

test('preset staging preserves identity objects and resolves only known names', () => {
  const a = identity('/a'), b = identity('/b')
  const current = model.draftFromReceipt({ effective: { skillIdentities: [a] } })
  const staged = model.draftFromPreset({ selection: { skills: [a, 'resolve-me', 'missing'] } }, current,
    name => name === 'resolve-me' ? b : undefined)
  expect(staged.skills).toEqual([a, b, 'missing'])
  expect(staged.dirty).toBe(true)
  expect(model.draftFromPreset({ selection: { skills: [JSON.parse(JSON.stringify(a))] } }, current).dirty).toBe(false)
  const stagedSame = model.draftFromPreset({ selection: { skills: [JSON.parse(JSON.stringify(a))] } }, current)
  const withMcp = model.draftToggle(stagedSame, 'mcpServers', 'docs')
  expect(model.draftToggle(withMcp, 'mcpServers', 'docs').dirty).toBe(false)
  expect(loadModel().draftFromPreset({ selection: { skills: [a] } }, current).skills[0]).toBe(a)
})

test('same-name preflight distinguishes selected identities from unresolved legacy names', () => {
  const a = identity('/a'), b = identity('/b')
  const listing = { skills: [a, b].map(identity => ({ name: 'same', status: 'parsed', identity })) }
  const check = model.skillDraftConflicts({ skills: [a, b, a, 'same'] }, listing)
  expect(check.selected).toHaveLength(1)
  expect(check.selected[0].name).toBe('same')
  expect(check.selected[0].identities).toHaveLength(2)
  expect(check.unresolved[0].state).toBe('ambiguous')
  expect(model.skillDraftConflicts({ skills: [a] }, listing).selected).toHaveLength(0)
  // Two identities the CURRENT listing resolves both participate in the conflict.
  const otherScope = { ...b, scope: 'user' }
  const withOtherScope = { skills: [...listing.skills, { name: 'same', status: 'parsed', identity: otherScope }] }
  expect(model.skillDraftConflicts({ skills: [a, otherScope] }, withOtherScope).selected[0].identities).toHaveLength(2)
  // A draft reference the listing does not resolve to a parsed candidate never
  // participates: an inapplicable preset entry must not disable Apply, and it
  // stays in the draft untouched (the server classifies it).
  expect(model.skillDraftConflicts({ skills: [a, otherScope] }, listing).selected).toHaveLength(0)
  expect(model.skillDraftConflicts({ skills: [a, otherScope] }, listing).unresolved).toHaveLength(0)
  // Unparsed rows carry no resolvable identity either.
  const unparsed = { skills: [...listing.skills, { name: 'same', status: 'unparsed', identity: otherScope }] }
  expect(model.skillDraftConflicts({ skills: [a, otherScope] }, unparsed).selected).toHaveLength(0)
  expect(model.skillDraftConflicts({ skills: ['same', a] }, listing).selected).toHaveLength(0)
  expect(model.skillDraftConflicts({ skills: ['same'] }, { skills: [] }).unresolved[0].state).toBe('unknown')
  expect(model.skillDraftConflicts({ skills: ['same'] }, null).unresolved[0].state).toBe('unavailable')
})

test('legacy name replacement and removal edit only the named reference', () => {
  const a = identity('/a'), b = identity('/b')
  const draft = model.draftFromPreset({ selection: { skills: ['same', b], mcpServers: ['docs'], unresolvedRefs: ['remote'] } }, model.draftFromReceipt({ revision: 7, effective: { skillIdentities: [b], mcpServers: [] } }))
  const replaced = model.resolveSkillName(draft, 'same', a)
  expect(replaced.skills).toEqual([a, b])
  expect(replaced.revision).toBe(7)
  expect(replaced.mcpServers).toEqual(['docs'])
  expect(replaced.unresolvedRefs).toEqual(['remote'])
  expect(draft.skills).toContain('same')
  expect(model.resolveSkillName(draft, 'same', null).skills).toEqual([b])
  expect(model.resolveSkillName(draft, '', a)).toEqual(draft)
})

test('structured server rejection retains safe conflict and missing names', () => {
  expect(model.commitOutcomeOf({ status: 'rejected', reason: 'same-name-conflict', conflicts: [{ name: 'same', identities: [{ root: '/secret' }] }] }))
    .toEqual({ phase: 'same-name-conflict', names: ['same'], draftKept: true })
  expect(model.commitOutcomeOf({ status: 'missing', missing: ['same'] })).toEqual({ phase: 'missing', names: ['same'], draftKept: true })
})

test('source labels distinguish same-scope roots without disclosing paths or opaque IDs', () => {
  const a = identity('/secret/credential/a'), b = identity('/other/credential/b')
  const rows = [a, b].map(identity => ({ name: 'same', scope: 'custom', identity }))
  const labels = model.skillSourceLabels(rows)
  expect(Object.values(labels)).toEqual(['custom · source 1', 'custom · source 2'])
  expect(Object.values(labels).join(' ').includes('credential')).toBe(false)
})

test('safe preset edits preserve exact conflict target, failure statuses and reject tombstones', () => {
  expect(model.presetWriteOutcomeOf({ status: 'name-conflict', with: 'p1', withRevision: 9 })).toEqual({ kind: 'name-conflict', with: 'p1', withRevision: 9 })
  for (const status of ['locked', 'unreadable', 'unsupported', 'source-changed', 'absent', 'confirmation-required', 'indeterminate']) {
    expect(model.presetWriteOutcomeOf({ status }).kind).toBe(status)
  }
  expect(model.importConfirmOutcomeOf({ status: 'edited', presetId: 'p1' }).kind).toBe('edited')
  expect(model.importConfirmOutcomeOf({ status: 'commit-failed', installed: [{ name: 'alpha' }] }).installed).toEqual([{ name: 'alpha' }])
  expect(model.loadablePresetOf({ status: 'ok', document: { deleted: true, selection: { skills: [], mcpServers: [], unresolvedRefs: [] } } })).toBe(false)
  expect(model.loadablePresetOf({ status: 'ok', document: { selection: { skills: [], mcpServers: [] } } })).toBe(false)
  expect(model.loadablePresetOf({ status: 'ok', document: { selection: { skills: [], mcpServers: [], unresolvedRefs: [] } } })).toBe(true)
  expect(model.draftFromReceipt({ revision: 3, effective: { skills: [], mcpServers: [] } }).unresolvedRefs).toEqual([])
})

// ---- Custom Skill scan paths (OpenSpec 3.1) ----

test('skill path reads normalize absent empty lists and explicit stale/unavailable states', () => {
  expect(model.skillPathsAfterRead(null, { status: 'ok', revision: 0 })).toEqual({
    status: 'ok', revision: 0, paths: [], error: null, stale: false,
  })
  expect(model.skillPathsAfterRead(null, { status: 'ok', revision: 2, paths: ['/a', '', 4, '/b'] })).toEqual({
    status: 'ok', revision: 2, paths: ['/a', '/b'], error: null, stale: false,
  })
  const current = { status: 'ok', revision: 3, paths: ['/last-good'], error: null, stale: false }
  expect(model.skillPathsAfterRead(current, { status: 'unreadable', error: { code: 'E_CORRUPT', message: 'corrupt registry' } })).toEqual({
    status: 'unreadable', revision: 3, paths: ['/last-good'], error: { code: 'E_CORRUPT', message: 'corrupt registry' }, stale: true,
  })
  expect(model.skillPathsAfterRead(null, null)).toEqual({
    status: 'unavailable', revision: 0, paths: [], error: { code: 'unavailable', message: 'The Skill scan path registry is unavailable.' }, stale: false,
  })
})

test('skill path mutations distinguish rejection, conflict, unavailable and durable degraded outcomes', () => {
  const saved = model.skillPathMutationOutcomeOf({ status: 'saved', saved: true, revision: 4, paths: ['/new'], error: null })
  expect(saved.phase).toBe('saved')
  expect(saved.saved).toBe(true)
  expect(saved.snapshot).toEqual({ status: 'ok', revision: 4, paths: ['/new'], error: null, stale: false })
  expect(saved.refreshPaths).toBe(true)
  expect(saved.refreshCapabilities).toBe(true)
  expect(model.skillPathMutationOutcomeOf({ status: 'removed', saved: true, revision: 5, paths: [] }).phase).toBe('saved')

  for (const status of ['invalidation-failed', 'owner-changed']) {
    const degraded = model.skillPathMutationOutcomeOf({ status, saved: true, revision: 6, paths: ['/landed'], error: { message: 'post-commit check failed' } })
    expect(degraded.phase).toBe('degraded')
    expect(degraded.saved).toBe(true)
    expect(degraded.revision).toBe(6)
    expect(degraded.refreshCapabilities).toBe(true)
    expect(degraded.error.message).toBe('post-commit check failed')
  }

  const duplicate = model.skillPathMutationOutcomeOf({ status: 'duplicate', saved: true, revision: 6, paths: ['/existing'], error: { message: 'already registered' } })
  expect(duplicate.saved).toBe(false) // contradictory payloads never become a success claim
  expect(duplicate.phase).toBe('duplicate')
  expect(duplicate.refreshPaths).toBe(true)
  expect(duplicate.refreshCapabilities).toBe(false)
  const conflict = model.skillPathMutationOutcomeOf({ status: 'revision-conflict', saved: false, current: { revision: 8, paths: ['/current'] } })
  expect(conflict.phase).toBe('revision-conflict')
  expect(conflict.snapshot.revision).toBe(8)
  expect(conflict.snapshot.paths).toEqual(['/current'])
  expect(conflict.refreshCapabilities).toBe(false)
  expect(model.skillPathMutationOutcomeOf({ status: 'not-found', saved: false }).refreshPaths).toBe(true)
  expect(model.skillPathMutationOutcomeOf({ status: 'validation-failed', saved: false }).refreshPaths).toBe(false)
  for (const status of ['unavailable', 'unreadable', 'unsupported', 'locked', 'write-failed', 'storage-failed']) {
    const outcome = model.skillPathMutationOutcomeOf({ status, saved: false })
    expect(outcome.phase).toBe('unavailable')
    expect(outcome.saved).toBe(false)
    expect(outcome.refreshCapabilities).toBe(false)
  }
  expect(model.skillPathMutationOutcomeOf({ status: 'indeterminate', saved: false }).refreshCapabilities).toBe(true)
  for (const status of ['call-threw', 'call-failed', 'gateway/internal']) {
    const uncertain = model.skillPathMutationOutcomeOf({ status, saved: false, error: { message: 'reply lost' } })
    expect(uncertain.phase).toBe('indeterminate')
    expect(uncertain.saved).toBe(false)
    expect(uncertain.refreshPaths).toBe(true)
    expect(uncertain.refreshCapabilities).toBe(true)
  }
})

test('path revisions never enter selection CAS and path-only refreshes preserve the exact identity draft diff', () => {
  const a = identity('/applied'), b = identity('/staged'), discovered = identity('/new-candidate')
  const receipt = {
    status: 'applied', revision: 9, warnings: [],
    effective: { skills: ['same'], skillIdentities: [a], mcpServers: [], digest: 'd'.repeat(64) },
  }
  const clean = model.draftFromReceipt(receipt)
  const pathOutcome = model.skillPathMutationOutcomeOf({ status: 'saved', saved: true, revision: 40, paths: ['/new-candidate'] })
  const cleanAfterPath = model.draftAfterRefresh(clean, receipt)
  expect(pathOutcome.revision).toBe(40)
  expect(cleanAfterPath.revision).toBe(9)
  expect(cleanAfterPath.dirty).toBe(false)
  expect(model.draftDiffOf(cleanAfterPath).any).toBe(false)

  const dirty = model.draftToggle(clean, 'skills', b)
  const beforeDiff = model.draftDiffOf(dirty)
  const kept = model.draftAfterRefresh(dirty, receipt)
  expect(kept.skills).toEqual([a, b])
  expect(kept.applied.skills).toEqual([a])
  expect(kept.revision).toBe(9)
  expect(kept.dirty).toBe(true)
  expect(model.draftDiffOf(kept)).toEqual(beforeDiff)

  const rows = model.partitionManagerListing({ skills: [
    { name: 'same', scope: 'custom', status: 'parsed', identity: a, selected: true },
    { name: 'same', scope: 'custom', status: 'parsed', identity: discovered, selected: false },
  ], mcpServers: [] }).skills
  const selected = new Set(kept.skills.map(model.skillEntryKeyOf))
  expect(selected.has(model.skillEntryKeyOf(discovered))).toBe(false)
  expect(rows[1].selected).toBe(false)
})

test('MCP defaults to Classic unless the listing explicitly names Connectors', () => {
  for (const listing of [undefined, null, {}, { mcpMode: 'classic' }, { mcpMode: 'future', mcpLegacyMigration: { count: 1 } }]) {
    expect(model.mcpModeOf(listing)).toBe('classic')
  }
  expect(model.mcpModeOf({ mcpMode: 'connectors' })).toBe('connectors')
})

test('connector badges prefer live state, translate projected states and never infer a connection from unknown data', () => {
  for (const [key, tone, label, fallback] of [
    ['connected', 'success', 'statusConnected', 'Connected'],
    ['disabled', 'muted', 'statusDisabled', 'Disabled in Connectors'],
    ['waiting-authorization', 'warn', 'statusWaitingAuth', 'Needs authorization'],
    ['waiting-credentials', 'warn', 'statusWaitingCreds', 'Needs credentials'],
    ['connecting', 'muted', 'statusConnecting', 'Connecting…'],
    ['reconnecting', 'warn', 'statusReconnecting', 'Reconnecting…'],
    ['failed', 'danger', 'statusFailed', 'Failed'],
    ['closed', 'danger', 'statusFailed', 'Failed'],
  ]) {
    const badge = { key, tone, labelKey: `capability.mcp.${label}`, fallback }
    expect(model.mcpConnectorStatusOf({ connectorStatus: key, state: 'mounted' })).toEqual(badge)
    expect(model.mcpConnectorStatusOf({ state: key })).toEqual(badge)
  }
  expect(model.mcpConnectorStatusOf({ state: 'mounted' }).key).toBe('connected')
  expect(model.mcpConnectorStatusOf({ state: 'degraded' }).key).toBe('failed')
  for (const row of [null, {}, { connectorStatus: 'future', state: 'mounted' }, { state: 'constructor' }]) {
    expect(model.mcpConnectorStatusOf(row)).toMatchObject({ key: 'unknown', tone: 'muted' })
  }
})

test('the MCP locale slice covers both guides, server badges and all migration messages in English and Chinese', () => {
  const { dictionaries, mcpDictionaries: { en, zh } } = loadModel()
  const keys = [
    'classicBannerTitle', 'classicBannerBody', 'connectorsGuideTitle', 'connectorsGuideBody', 'groupConnectors',
    'connectorsEmpty', 'sourceConnector', 'sourceCustom', 'statusConnected', 'statusDisabled', 'statusWaitingAuth',
    'statusWaitingCreds', 'statusConnecting', 'statusReconnecting', 'statusFailed', 'statusUnknown', 'connectorOneTool',
    'connectorTools', 'disabledInConnectorsHint', 'migrateBannerTitle', 'migrateBannerBody', 'migratePreviewButton',
    'migrateDialogTitle', 'migrateDialogNote', 'migrateConfirmButton', 'migrateDispMigratable', 'migrateDispExists',
    'migrateDispManual', 'migrateRefs', 'migrateUnavailable', 'migrateNone', 'migrateResults', 'migrateDoneSummary',
    'staleSelections', 'removeFromDraft', 'needsApply',
    'migratePreviewChanged', 'reason.config-editor-unavailable', 'reason.credentials-unavailable', 'reason.invalid-config',
    'reason.sensitive-arg-requires-manual-setup', 'reason.sensitive-url-requires-manual-setup', 'reason.owner-changed', 'reason.migration-failed',
    'migrateMigrated', 'migrateItemFailed', 'migratePreservedNote', 'migratePreviewFailed', 'migrateFailed', 'migrateUnconfirmed',
  ].map(name => `capability.mcp.${name}`).sort()
  expect(Object.keys(en).sort()).toEqual(keys)
  expect(Object.keys(zh).sort()).toEqual(keys)
  for (const key of keys) {
    expect(dictionaries.en[key], `no baseline collision: ${key}`).toBeUndefined()
    expect(en[key], key).toMatch(/[a-z]/i)
    expect(zh[key], key).toMatch(/\p{Script=Han}/u)
    expect(zh[key].match(/\{\w+\}/g)?.sort(), key).toEqual(en[key].match(/\{\w+\}/g)?.sort())
  }
})
