import { test, expect } from './helpers.js'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { discoverSkillInventory, resolveSkillRoots } from '../src/capabilities/skill-inventory.js'
import { createSkillIdentity } from '../src/capabilities/skill-identity.js'
import { createSkillSelectionProvider, validateSkillSelection } from '../src/capabilities/skill-selection-provider.js'
import { createSkillSelectionPlugin, skillSelectionFor } from '../src/capabilities/skill-selection-plugin.js'

const text = body => `---\nname: example\ndescription: Example skill\n---\n${body}`
function candidate(scope) {
  const path = `/${scope}/example/SKILL.md`
  return { status: 'parsed', name: 'example', description: 'Example skill', rank: scope === 'project' ? 100 : 400,
    identity: createSkillIdentity({ scope, root: `/${scope}`, name: 'example', opaqueId: scope }),
    path, locator: { path }, resourceBase: { kind: 'directory', path: `/${scope}/example` },
    digest: createHash('sha256').update(text(scope)).digest('hex') }
}
const user = candidate('user')
const project = candidate('project')
function setup({ selected = [user.identity], inventory, readSelection, invalidate = () => {} } = {}) {
  let scans = 0
  const provider = createSkillSelectionProvider({
    control: { invalidate }, readSelection: readSelection ?? (async () => selected),
    inventory: inventory ?? (async () => { scans++; return { complete: true, candidates: [project, user] } }),
  })
  return { provider, scans: () => scans }
}

async function files(t, invalidate = () => {}) {
  const base = await fs.mkdtemp(join(tmpdir(), 'weir-provider-'))
  t.after(() => fs.rm(base, { recursive: true, force: true }))
  const roots = await resolveSkillRoots({ cwd: base, dshHome: base, agentsHome: join(base, 'other') })
  for (const root of [roots[0], roots[2]]) {
    await fs.mkdir(join(root.path, 'example'), { recursive: true })
    await fs.writeFile(join(root.path, 'example/SKILL.md'), text(root.scope))
  }
  const snapshot = await discoverSkillInventory({ roots, machineId: 'test' })
  const [project, user] = snapshot.candidates
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let armed = false, reads = 0, scans = 0
  const candidates = snapshot.candidates.map(row => ({ ...row, async load(...args) {
    reads++
    const pending = row.load(...args)
    if (armed) {
      entered.resolve()
      const [body] = await Promise.all([pending, release.promise])
      return body
    }
    return pending
  } }))
  const { provider } = setup({ selected: [user.identity], invalidate, inventory: async () => {
    scans++
    return { ...snapshot, candidates }
  } })
  return { provider, project, user, reads: () => reads, scans: () => scans,
    arm() { armed = true }, release: release.resolve, reject: release.reject,
    async entered() {
      let timer
      try {
        await Promise.race([entered.promise, new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('No body handoff')), 3000)
        })])
      } finally { clearTimeout(timer) }
    },
  }
}

test('loads only the selected user identity despite a higher-ranked unselected project name', async t => {
  const { provider, user, project } = await files(t)
  const listed = await provider.list()
  expect(listed.candidates.map(c => c.identity)).toEqual([user.identity])
  // The provider's candidates ARE the effective selection: selected matches
  // carry the explicit stamp the /capabilities receipt and manager rows read.
  expect(listed.candidates[0].selected).toBe(true)
  expect((await provider.get(listed.candidates[0])).content).toBe('user')
  expect(await provider.get(project)).toBeUndefined()
})

test('a root alias switched to a different installation cannot serve even the same shared target', async t => {
  const base = await fs.mkdtemp(join(tmpdir(), 'weir-root-'))
  t.after(() => fs.rm(base, { recursive: true, force: true }))
  const file = join(base, 'shared.md')
  await fs.writeFile(file, text('shared'))
  for (const dir of ['first', 'next']) {
    await fs.mkdir(join(base, dir))
    await fs.symlink(file, join(base, dir, 'alias.md'))
  }
  const alias = join(base, 'root')
  await fs.symlink(join(base, 'first'), alias)
  const roots = await resolveSkillRoots({ includeDefaultRoots: false, customSkillDirs: [alias] })
  const snapshot = await discoverSkillInventory({ roots, machineId: 'test' })
  const selected = snapshot.candidates[0]
  const { provider } = setup({ selected: [selected.identity], inventory: async () => snapshot })
  await provider.list()
  await fs.rename(alias, join(base, 'old'))
  await fs.symlink(join(base, 'next'), alias)
  expect(await provider.get(selected)).toBeUndefined()
  await fs.rename(alias, join(base, 'other'))
  await fs.rename(join(base, 'old'), alias)
  expect((await provider.get(selected)).content).toBe('shared')
})
test('nested user skills load only by selected identity with original credits, policy and digest', async t => {
  const base = await fs.mkdtemp(join(tmpdir(), 'weir-credits-'))
  t.after(() => fs.rm(base, { recursive: true, force: true }))
  const roots = await resolveSkillRoots({ agentsHome: base, dshHome: join(base, 'dsh') })
  await fs.mkdir(join(base, 'skills/pr'), { recursive: true })
  const file = join(base, 'skills/pr/SKILL.md')
  const raw = `---
name: pr
description: Review
metadata:
  credits:
    skill: pr
    author: Example
    organisation: Org
    url: https://example.org
    name: other
    disable-model-invocation: false
disable-model-invocation: true
---
Review this change.`
  await fs.writeFile(file, raw)
  await fs.writeFile(join(base, 'skills/bad.md'), raw.replace('skill: pr', 'name: duplicate'))
  const snapshot = await discoverSkillInventory({ roots, machineId: 'example' })
  const [bad, pr] = snapshot.candidates
  expect(bad.status).toBe('unparsed')
  expect(bad.identity).toBeUndefined()
  expect(pr.status).toBe('parsed')
  expect(pr.identity.scope).toBe('user')
  expect(pr.identity.name).toBe('pr')
  expect(pr.identity.portable).toBe(false)
  const provider = createSkillSelectionProvider({ control: { invalidate() {} }, readSelection: async () => [], inventory: async () => snapshot })
  expect((await provider.list()).candidates).toEqual([])
  expect(await provider.get(pr)).toBeUndefined()
  expect(provider.acceptSelection([pr.identity]).accepted).toBe(true)
  const [selected] = (await provider.list()).candidates
  expect(selected.identity).toEqual(pr.identity)
  const loaded = await provider.get(selected)
  for (const skill of [pr, loaded]) {
    expect(skill.name).toBe('pr')
    expect(skill.description).toBe('Review')
    expect(skill.metadata.credits).toEqual({ skill: 'pr', author: 'Example', organisation: 'Org', url: 'https://example.org', name: 'other', 'disable-model-invocation': false })
    expect(skill.invocation).toEqual({ modelInvocable: false, userInvocable: true })
  }
  expect(loaded.content).toBe('Review this change.')
  await fs.writeFile(file, raw.replace('author: Example', 'author: Changed'))
  expect(await provider.get(selected)).toBeUndefined()
  expect(provider.status().error).toContain('content changed')
})

test('conflicts are visible and Apply cannot choose an arbitrary winner', async () => {
  const { provider } = setup()
  expect(validateSkillSelection([user.identity, project.identity]).conflicts).toHaveLength(1)
  expect(provider.acceptSelection([user.identity, project.identity]).accepted).toBe(false)
  expect(provider.status().conflicts[0].name).toBe('example')
  expect((await provider.list()).candidates[0].identity.scope).toBe('user')
  const conflicting = setup({ selected: [user.identity, project.identity] }).provider
  expect((await conflicting.list()).candidates).toEqual([])
  expect(conflicting.status().conflicts).toHaveLength(1)
})

test('mount performs no policy reads and unreadable policy fails closed without throwing', async () => {
  let reads = 0
  let registered
  const ctx = { skills: { registerProvider(create) { registered = create({ invalidate() {} }) } }, on() {} }
  createSkillSelectionPlugin({ readSelection: async () => { reads++; throw new Error('policy denied') }, inventory: async () => { throw new Error('must not scan') } })(ctx)
  expect(reads).toBe(0)
  expect((await registered.list()).candidates.every(item => !item.invocation.modelInvocable && !item.invocation.userInvocable)).toBe(true)
  // Denial placeholders never carry the selected stamp.
  expect((await registered.list()).candidates.every(item => item.selected !== true)).toBe(true)
  expect((await registered.list()).candidates).toHaveLength(1)
  expect(skillSelectionFor(ctx).status().error).toBe('policy denied')
})

test('registration failures are visible rather than breaking preset mounting', () => {
  const ctx = { skills: { registerProvider() { throw new Error('duplicate') } } }
  createSkillSelectionPlugin()(ctx)
  expect(skillSelectionFor(ctx).status().error).toBe('duplicate')
})

test('fake registry retains old collect cache unless control.invalidate is called', async () => {
  let cache
  let enabled = false
  const { provider } = setup({ invalidate: () => { if (enabled) cache = undefined } })
  const list = async () => cache ??= await provider.list()
  expect((await list()).candidates[0].identity.scope).toBe('user')
  provider.acceptSelection([project.identity])
  expect((await list()).candidates[0].identity.scope).toBe('user')
  enabled = true
  provider.acceptSelection([project.identity])
  expect((await list()).candidates[0].identity.scope).toBe('project')
})

test('N invalidations and synchronous raw-selected echoes enter enumeration only once', async () => {
  let invalidations = 0
  const { provider, scans } = setup({ invalidate() { invalidations++; provider.sourceChanged() } })
  await provider.list()
  for (let i = 0; i < 100; i++) provider.sourceChanged()
  await Promise.resolve()
  await Promise.all(Array.from({ length: 100 }, () => provider.list()))
  expect(invalidations).toBe(1)
  expect(scans()).toBe(2)
})

test('missing or incomplete selected inventory never substitutes by name', async () => {
  for (const snapshot of [{ complete: true, candidates: [project] }, { complete: false, candidates: [user] }]) {
    const { provider } = setup({ inventory: async () => snapshot })
    expect((await provider.list()).candidates).toEqual([])
    expect(provider.status().error).toContain('missing, ambiguous or incomplete')
  }
})

test('invalid policy, disposal and content drift fail closed', async t => {
  expect((await setup({ selected: ['example'] }).provider.list()).candidates).toEqual([])
  const { provider, user } = await files(t)
  const listed = await provider.list()
  await fs.writeFile(user.path, text('changed'))
  expect(await provider.get(listed.candidates[0])).toBeUndefined()
  expect(provider.status().error).toContain('content changed')
  provider.dispose()
  expect((await provider.list()).candidates).toEqual([])
})


test('multiple mounted providers do not asynchronously excite each other', async () => {
  const providers = []
  let emissions = 0
  const invalidate = () => { emissions++; for (const provider of providers) provider.sourceChanged() }
  providers.push(setup({ invalidate }).provider, setup({ invalidate }).provider)
  invalidate()
  await Promise.resolve()
  await Promise.resolve()
  expect(emissions).toBe(3)
})

test('in-flight enumeration cannot republish a selection revoked by Apply', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const { provider } = setup({ inventory: async () => { await gate; return { complete: true, candidates: [user] } } })
  const pending = provider.list()
  await Promise.resolve()
  provider.acceptSelection([])
  release()
  expect(await pending).toEqual({ complete: true, candidates: [] })
  expect(await provider.list()).toEqual({ complete: true, candidates: [] })
  expect(provider.status().error).toBe(null)
})

test('source change during shared fresh/list retries inventory before publishing the receipt', async () => {
  let scans = 0
  const { provider } = setup({ inventory: async () => {
    if (++scans === 1) provider.sourceChanged()
    return { complete: true, candidates: [{ ...user, description: `scan ${scans}` }] }
  } })
  const results = await Promise.all([provider.fresh(), provider.list()])
  for (const result of results) {
    expect(result.complete).toBe(true)
    expect(result.candidates.map(c => c.description)).toEqual(['scan 2'])
  }
  expect(await provider.list()).toEqual(results[0])
  expect(scans).toBe(2)
  expect(provider.status().error).toBe(null)
})

test('source change during an empty selection read retries the latest policy', async () => {
  let reads = 0
  const { provider } = setup({ readSelection: async () => {
    if (++reads > 1) return [user.identity]
    provider.sourceChanged()
    return []
  } })
  const result = await provider.list()
  expect(result.complete).toBe(true)
  expect(result.candidates.map(c => c.identity)).toEqual([user.identity])
  expect(provider.status().error).toBe(null)
})

test('sustained source churn fails closed after four retries without caching a denial', async () => {
  let scans = 0
  const { provider } = setup({ inventory: async () => {
    if (++scans <= 5) provider.sourceChanged()
    return { complete: true, candidates: [user] }
  } })
  expect(await provider.fresh()).toEqual({ complete: false, candidates: [] })
  expect(scans).toBe(5)
  expect((await provider.list()).complete).toBe(true)
})

test('concurrent fresh reads share the in-flight collect instead of degrading each other', async () => {
  // 2026-10-12 live diagnosis (audit weir/capability-read): the Badge and the
  // manager panel fetch the receipt concurrently; the old fresh() cleared the
  // epoch again for the second caller, so the shared in-flight collect failed
  // its stale-epoch guard and BOTH receipts returned complete:false with no
  // error — the permanent "accepted but unverifiable" Badge state.
  let release
  const gate = new Promise(resolve => { release = resolve })
  let scans = 0
  const { provider } = setup({ inventory: async () => { scans++; await gate; return { complete: true, candidates: [project, user] } } })
  const first = provider.fresh()
  const second = provider.fresh()
  release()
  const [a, b] = await Promise.all([first, second])
  expect(a.complete).toBe(true)
  expect(b.complete).toBe(true)
  expect(a.candidates.length).toBe(1)
  expect(scans).toBe(1)
  expect(provider.status().error).toBe(null)
  // A later fresh read still re-enumerates (no stale cache).
  const third = await provider.fresh()
  expect(third.complete).toBe(true)
  expect(scans).toBe(2)
})

// ---- capabilities-deepening D5: the retired duplicate-admission assertions,
// retargeted. The deleted suite pinned a parallel admission implementation
// with zero production importers; the REAL blocking has always been this
// provider's production path (collect pending reuse, epoch re-checks in get,
// fail-closed empty lists). Those assertions live here now, driving
// createSkillSelectionProvider directly — no stub admission object:
//   old 'path 1' (unselected body never loaded)        -> 'unselected or malformed identities never touch the fs'
//   old 'path 2' (slash re-validation flips)           -> 'the server-side read verdict flips with the accepted selection'
//   old 'path 3' (handed-off read revoked)             -> 'an in-flight read is revoked before publication when a removal lands mid-read'
//   old 'not-handed-off loads/prompt publications refused' -> the same test's post-removal arm (no fs read after removal)
//   old 'fence refuses while an Apply commits'         -> covered by 'in-flight enumeration cannot republish a selection revoked by Apply'
//                                                         and 'concurrent fresh reads share the in-flight collect' above
//   old 'handed-off read finishes when authority unchanged' -> the removal test's control arm (read completes before the Apply)
//   old 'superseded revision revokes even when selected'    -> 'an in-flight read is revoked by a superseding Apply even when the skill stays selected'
//   old 'authority unavailable fails closed; explicit empty is distinct' -> 'an unreadable policy fails closed on reads; an explicit empty selection is a loaded empty state'
//   old 'malformed sessions/identities fail closed'    -> the malformed arm of 'unselected or malformed identities never touch the fs'

test('unselected or malformed identities read as undefined and never touch the fs', async t => {
  const { provider, reads, user, project } = await files(t)
  const listed = await provider.list()
  expect(listed.candidates.map(c => c.identity)).toEqual([user.identity])
  // An unselected (higher-ranked) identity: get returns undefined and the
  // content file is never read — the loader never runs.
  expect(await provider.get(project)).toBeUndefined()
  expect(reads()).toBe(0)
  // A malformed identity fails closed the same way, without a read.
  expect(await provider.get({ name: 'example', identity: { scope: 'user', name: 'example' } })).toBeUndefined()
  expect(reads()).toBe(0)
  // The selected identity still loads.
  expect((await provider.get(listed.candidates[0])).content).toBe('user')
  expect(reads()).toBe(1)
})

test('the server-side read verdict flips with the accepted selection (never trusting client filtering)', async t => {
  const { provider } = await files(t)
  const listed = await provider.list()
  const selected = listed.candidates[0]
  expect((await provider.get(selected)).content).toBe('user')
  // A removal Apply lands: the same read is now refused server-side.
  provider.acceptSelection([])
  expect(await provider.get(selected)).toBeUndefined()
  expect((await provider.list()).candidates).toEqual([])
})

test('an in-flight read is revoked before publication when a removal lands mid-read', async t => {
  const { provider, arm, entered, release, reads } = await files(t)
  const listed = await provider.list()
  const selected = listed.candidates[0]
  // Control arm: a read completing before any selection change is served.
  expect((await provider.get(selected)).content).toBe('user')
  // The handed-off read: the file read is mid-flight when the removal lands.
  arm()
  const pending = provider.get(selected)
  await entered()
  provider.acceptSelection([]) // the Apply commits: epoch superseded
  release()
  expect(await pending).toBeUndefined() // revoked: no content published
  // After the removal, not-handed-off reads never touch the fs either.
  expect(await provider.get(selected)).toBeUndefined()
  expect(reads()).toBe(2)
})

test('a rejected stale skill read cannot invalidate the replacement selection', async t => {
  let invalidations = 0
  const { provider, project, scans, arm, entered, reject } = await files(t, () => invalidations++)
  arm()
  const selected = (await provider.list()).candidates[0]
  const pending = provider.get(selected)
  await entered()
  provider.acceptSelection([project.identity])
  const replacement = await provider.list()
  expect(replacement.complete).toBe(true)
  expect(replacement.candidates.map(c => c.identity)).toEqual([project.identity])

  reject(new Error('old skill unavailable'))
  expect(await pending).toBeUndefined()
  expect(provider.status().error).toBe(null)
  expect(invalidations).toBe(1)
  expect(await provider.list()).toEqual(replacement)
  expect(scans()).toBe(2)
})

test('an in-flight read is revoked by a superseding Apply even when the skill stays selected', async t => {
  const { provider, user, arm, entered, release } = await files(t)
  arm()
  const listed = await provider.list()
  const selected = listed.candidates[0]
  const pending = provider.get(selected)
  await entered()
  // An unrelated Apply (same selection, new revision) still supersedes the
  // epoch: the in-flight read is revoked conservatively and the caller retries.
  provider.acceptSelection([user.identity])
  release()
  expect(await pending).toBeUndefined()
  // A fresh read under the new epoch serves again.
  expect((await provider.get(selected)).content).toBe('user')
})

test('an unreadable policy fails closed on reads; an explicit empty selection is a loaded empty state', async () => {
  let reads = 0
  const unavailable = createSkillSelectionProvider({
    control: { invalidate() {} },
    readSelection: async () => { throw new Error('policy unreadable') },
    inventory: async () => { reads++; return { complete: true, candidates: [project, user] } },
  })
  // Fail closed: no loaded authority means nothing is served, ever.
  expect((await unavailable.list()).candidates).toEqual([])
  expect(unavailable.status().error).toBe('policy unreadable')
  expect(await unavailable.get(user)).toBeUndefined()
  expect(reads).toBe(0)

  // An explicitly emptied selection IS a loaded authority: complete and
  // error-free, just empty — distinct from the unavailable state above.
  const emptied = setup({ selected: [] })
  const result = await emptied.provider.list()
  expect(result.complete).toBe(true)
  expect(result.candidates).toEqual([])
  expect(emptied.provider.status().error).toBe(null)
  expect(await emptied.provider.get(user)).toBeUndefined()
})

test('selected bundle skills preserve conditional tracking and verification rules', async () => {
  const root = fileURLToPath(new URL('../skills/', import.meta.url))
  const roots = await resolveSkillRoots({ includeDefaultRoots: false, customSkillDirs: [root] })
  const inventory = (_options, previous) => discoverSkillInventory({ roots, previous, machineId: 'local' })
  const { candidates } = await inventory()
  const provider = createSkillSelectionProvider({ control: { invalidate() {} }, inventory, readSelection: async () => candidates.map(row => row.identity) })
  const options = { cwd: root }
  const selected = await provider.list(options)
  assert.equal(selected.complete, true)
  for (const [name, evidence] of [
    ['deep-work', 'TESTS ALONE NEVER PROVE DONE'],
    ['refactor', 'Post-step verification (MANDATORY)'],
    ['remove-ai-slops', 'Lock behavior with regression tests (non-negotiable)'],
  ]) {
    const candidate = selected.candidates.find(row => row.name === name && row.selected)
    const { content } = await provider.get(candidate, options)
    const text = content.replace(/\s+/g, ' ')
    assert.ok(text.includes(evidence))
    assert.match(text, /one tracker.*current owner.*prefer Timeline if writable, otherwise Todo if writable/)
    assert.match(text, /Never mirror between them.*neither writable/)
    assert.match(text, /Plan mode wait for approval.*Workers report evidence to the parent/)
    assert.doesNotMatch(text, /todo_write|timeline_(tree|tasks)/)
  }
})
