import { test, expect } from './helpers.js'
import * as fs from 'node:fs/promises'
import { join, dirname, resolve, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { parseSkillText, parseFrontmatter } from '../src/capabilities/frontmatter.js'
import { discoverSkillInventory, resolveSkillRoots, findProjectRoot } from '../src/capabilities/skill-inventory.js'
import { sameSkillIdentity } from '../src/capabilities/skill-identity.js'

const fixtures = fileURLToPath(new URL('./fixtures/skill-inventory/', import.meta.url))
const reference = JSON.parse(await fs.readFile(join(fixtures, 'host-reference.json'), 'utf8'))
// These accepted host inputs intentionally exceed the strict subset.
const deviations = ['metadata-scalar.md', 'sequence.md', 'block.md']
for (const [file, expected] of Object.entries(reference.files)) {
  test(`host parser fixture: ${file}`, async () => {
    const raw = await fs.readFile(join(fixtures, 'corpus', file), 'utf8')
    if (expected === null || deviations.includes(file)) expect(() => parseSkillText(raw)).toThrow()
    else expect(parseSkillText(raw)).toEqual(expected)
    if (deviations.includes(file)) expect(expected).not.toBeNull()
  })
}

test('fixture corpus and reference have exactly the same files', async () => {
  expect((await fs.readdir(join(fixtures, 'corpus'))).sort()).toEqual(Object.keys(reference.files).sort())
  expect(reference.version).toBe('0.2.0-rc.2')
})

test('strict YAML rejects unsupported syntax instead of interpreting it as a string', () => {
  for (const value of ['&anchor text', '*anchor', '>\n  multiline', '[one]', '{ a: b }', '!tag text', 'plain\n  continuation', '"bad\\q"']) {
    expect(() => parseSkillText(`---\nname: sample\ndescription: ${value}\n---`)).toThrow()
    expect(() => parseSkillText(`---\nname: sample\ndescription: valid\nmetadata:\n  credits:\n    author: ${value}\n---`)).toThrow()
  }
  expect(parseSkillText('---\nname: safe\ndescription: safe\nmetadata:\n  __proto__: safe\n---').metadata.__proto__).toBe('safe')
  expect(parseFrontmatter('---\nname: sample\ndescription: text\n---\n  body  ').body).toBe('body')
})

test('nested credits preserve scalars and special keys without overriding top-level controls', () => {
  const skill = parseSkillText(`---
name: pr
metadata: # details
  name: outer
  credits:

# comment
    name: inner
    skill: pr
    author: 'Example'
    organisation: Example Org
    url: https://example.org/pr
    disable-model-invocation: false
  __proto__:
    constructor: 1
    __proto__: safe
  version: 2
description: Review
disable-model-invocation: true
---`)
  expect(skill.name).toBe('pr')
  expect(skill.invocation.modelInvocable).toBe(false)
  expect(skill.metadata).toEqual({ name: 'outer', version: 2,
    credits: { name: 'inner', skill: 'pr', author: 'Example', organisation: 'Example Org', url: 'https://example.org/pr', 'disable-model-invocation': false },
    ['__proto__']: { constructor: 1, ['__proto__']: 'safe' } })
})

test('nested mappings respect indentation, per-map uniqueness, policy and depth limits', () => {
  const parse = fields => parseSkillText(`---\nname: sample\ndescription: valid\n${fields}\n---`)
  for (const fields of ['metadata: null', 'metadata:', 'other:\n  key: value', 'metadata:\n\tkey: value',
    'metadata:\n  key: value\n    child: invalid', 'metadata:\n  key: null\n    child: invalid',
    'metadata:\n  key:\n    child: one\n   other: two', 'metadata:\n  key:\n    - item',
    'metadata:\n  key:\n    child: one\n    child: two', 'metadata:\n  key:\n    child: one\n  key: two',
    'metadata:\n  key:\n    child: one\ndisable-model-invocation: maybe', 'metadata:\n  key:\n    child: one\nuser-invocable: 2',
  ]) expect(() => parse(fields)).toThrow()
  const nested = depth => 'metadata:\n' + Array.from({ length: depth }, (_, i) => ' '.repeat(i + 1) + 'key:').join('\n') + ' value'
  expect(parse(nested(16)).name).toBe('sample')
  expect(() => parse(nested(17))).toThrow()
})

test('unknown display hints do not alter Skill content or metadata', () => {
  const parse = fields => parseSkillText(`---\nname: sample\ndescription: text\n${fields}\n---\nBody`)
  expect(parse('icon: shield\ncolor: purple')).toEqual(parse(''))
})

async function sandbox(t) {
  const base = await fs.realpath(tmpdir())
  const path = await fs.mkdtemp(join(base, 'weir-skill-inventory-'))
  t.after(async () => {
    expect(dirname(resolve(path))).toBe(base)
    expect(basename(path).startsWith('weir-skill-inventory-')).toBe(true)
    await fs.rm(path, { recursive: true, force: true })
  })
  return path
}
const text = (name = 'shared', body = 'Body') => `---\nname: ${name}\ndescription: Description\n---\n${body}\n`
async function put(path, content) { await fs.mkdir(dirname(path), { recursive: true }); await fs.writeFile(path, content) }
const discover = (roots, extra = {}) => discoverSkillInventory({ roots, machineId: 'installation-a', ...extra })

test('an alias retargeted after root resolution cannot supply a substituted inventory', async t => {
  const base = await sandbox(t)
  const alias = join(base, 'alias')
  await put(join(base, 'a/first.md'), text('first'))
  await put(join(base, 'b/second.md'), text('second'))
  await fs.symlink(join(base, 'a'), alias)
  const config = { includeDefaultRoots: false, customSkillDirs: [alias] }
  const roots = await resolveSkillRoots(config)
  await fs.rename(alias, join(base, 'old'))
  await fs.symlink(join(base, 'b'), alias)
  const stale = await discover(roots)
  expect(stale.complete).toBe(false)
  expect(stale.candidates).toEqual([])
  const fresh = await discover(await resolveSkillRoots(config))
  expect(fresh.candidates[0].name).toBe('second')
})

test('a late provenance decision cannot extend the inventory deadline', async t => {
  const base = await sandbox(t)
  const roots = await resolveSkillRoots({ includeDefaultRoots: false, customSkillDirs: [base] })
  await put(join(base, 'late.md'), text('late'))
  const snapshot = await discoverSkillInventory({ roots, machineId: 'test', provenanceFor: async () => {
    await new Promise(resolve => setTimeout(resolve, 400))
    return { repository: 'owner/repo' }
  } }, { until: performance.now() + 150 })
  expect(snapshot.complete).toBe(false)
  expect(snapshot.candidates.some(row => row.identity)).toBe(false)
})
test('a Skill that cannot fit the bounded body reply does not advertise a usable identity', async t => {
  const base = await sandbox(t)
  const roots = await resolveSkillRoots({ includeDefaultRoots: false, customSkillDirs: [base] })
  await put(join(base, 'large.md'), text('large', '"'.repeat(1100000)))
  const snapshot = await discover(roots)
  expect(snapshot.complete).toBe(false)
  expect(snapshot.candidates[0].reason).toBe('too-large')
  expect(snapshot.candidates[0].identity).toBeUndefined()
})
test('over-budget files remain visible without an identity or a complete inventory', async t => {
  const base = await sandbox(t)
  const roots = await resolveSkillRoots({ includeDefaultRoots: false, customSkillDirs: [base] })
  await put(join(base, 'bad/SKILL.md'), text('bad', 'x'.repeat(2 * 1024 * 1024)))
  await put(join(base, 'good.md'), text('good'))
  const snapshot = await discover(roots)
  expect(snapshot.complete).toBe(false)
  expect(snapshot.candidates.map(row => row.status)).toEqual(['unparsed', 'parsed'])
  expect(snapshot.candidates[0].identity).toBeUndefined()
  expect(snapshot.candidates[0].reason).toBe('too-large')
  expect(snapshot.candidates[1].content).toBeUndefined()
})

test('root paths, labels and ranks match host reference, with a separate Weir rank-300 root', async t => {
  const base = await sandbox(t)
  await fs.mkdir(join(base, 'project/.git'), { recursive: true })
  await fs.mkdir(join(base, 'project/nested'), { recursive: true })
  const roots = await resolveSkillRoots({ cwd: join(base, 'project/nested'), dshHome: join(base, 'dsh'), agentsHome: join(base, 'agents'), customSkillDirs: [join(base, 'custom')], bundledSkillDir: join(base, 'bundled') })
  // The committed reference carries POSIX separators; win32 roots are native.
  const portable = value => value.replace(base, '$ROOT').replaceAll('\\', '/')
  expect(roots.map(({ scope, ...root }) => ({ ...root, path: portable(root.path), ...(root.projectRoot ? { projectRoot: portable(root.projectRoot) } : {}) }))).toEqual(reference.roots)
  expect(await findProjectRoot(join(base, 'outside'))).toBe(join(base, 'outside'))
  await put(join(base, 'worktree/.git'), 'gitdir: elsewhere')
  expect(await findProjectRoot(join(base, 'worktree'))).toBe(join(base, 'worktree'))
  const builtin = await resolveSkillRoots({ includeDefaultRoots: false, weirBuiltinDir: join(base, 'builtin') })
  expect(builtin[0]).toEqual({ path: join(base, 'builtin'), source: 'custom', scope: 'weir-builtin', rank: 300, trustedHost: true })
})

test('same-name candidates stay separate, sorted within each root and never selected', async t => {
  const base = await sandbox(t)
  const roots = await resolveSkillRoots({ cwd: base, dshHome: join(base, 'dsh'), agentsHome: join(base, 'agents'), customSkillDirs: [join(base, 'custom')], bundledSkillDir: join(base, 'bundle') })
  for (const root of roots) await put(join(root.path, 'shared/SKILL.md'), text())
  await put(join(roots[0].path, 'a.md'), text('flat'))
  await put(join(roots[0].path, 'ignored.txt'), text())
  await put(join(roots[3].path, '.system/SKILL.md'), text('system'))
  const snapshot = await discover(roots)
  expect(snapshot.complete).toBe(true)
  expect(snapshot.candidates).toHaveLength(7)
  expect(snapshot.candidates.map(c => c.name)).toEqual(['flat', 'shared', 'shared', 'shared', 'shared', 'shared', 'shared'])
  expect(snapshot.candidates.filter(c => c.name === 'shared').map(c => [c.source, c.rank])).toEqual(reference.roots.map(c => [c.source, c.rank]))
  expect(sameSkillIdentity(snapshot.candidates[1].identity, snapshot.candidates[2].identity)).toBe(false)
  for (const candidate of snapshot.candidates) { expect(candidate.selected).toBeUndefined(); expect(candidate.identity.portable).toBe(false) }
  const flat = snapshot.candidates[0]
  expect(flat.locator.directory).toBe(roots[0].path)
  expect(flat.resourceBase).toEqual({ kind: 'directory', path: roots[0].path })
  expect(flat.path).toBe(await fs.realpath(flat.locator.path))
})

test('unparsed entries and broken links remain visible while valid symlinks use realpaths', async t => {
  const base = await sandbox(t)
  const roots = await resolveSkillRoots({ includeDefaultRoots: false, customSkillDirs: [base] })
  await put(join(base, 'invalid.md'), 'invalid')
  await fs.mkdir(join(base, 'missing'))
  await put(join(base, 'valid/SKILL.md'), text())
  await fs.symlink(join(base, 'valid'), join(base, 'alias'))
  await fs.symlink(join(base, 'absent'), join(base, 'broken'))
  const snapshot = await discover(roots)
  expect(snapshot.candidates.filter(c => c.status === 'unparsed')).toHaveLength(3)
  const parsed = snapshot.candidates.filter(c => c.status === 'parsed')
  expect(parsed).toHaveLength(2)
  expect(parsed[0].path).toBe(parsed[1].path)
})

test('root read failure retains last-good, marks incomplete and recovers without granting anything', async t => {
  const base = await sandbox(t)
  const roots = await resolveSkillRoots({ includeDefaultRoots: false, customSkillDirs: [join(base, 'a'), join(base, 'b')] })
  for (const root of roots) await put(join(root.path, 'sample.md'), text())
  const previous = await discover(roots)
  const moved = join(base, 'moved')
  await fs.rename(roots[0].path, moved)
  await fs.symlink(roots[0].path, roots[0].path)
  const broken = await resolveSkillRoots({ includeDefaultRoots: false, customSkillDirs: roots.map(root => root.path) })
  const failed = await discover(broken, { previous })
  expect(failed.complete).toBe(false)
  expect(failed.roots[0].stale).toBe(true)
  expect(failed.roots[0].candidates).toEqual(previous.roots[0].candidates)
  expect(failed.candidates).toHaveLength(2)
  const empty = await discover(broken)
  expect(empty.roots[0].error).toBeTruthy()
  expect(empty.candidates[0].root.path).toBe(roots[1].path)
  await fs.rename(roots[0].path, join(base, 'loop'))
  await fs.rename(moved, roots[0].path)
  expect((await discover(roots, { previous: failed })).complete).toBe(true)
  expect(empty.complete).toBe(false)
  expect(empty.candidates).toHaveLength(1)
})

test('trusted provenance is separate from metadata, and content revisions do not alter identity', async t => {
  const base = await sandbox(t)
  const roots = await resolveSkillRoots({ includeDefaultRoots: false, customSkillDirs: [base] })
  const file = join(base, 'sample.md')
  await put(file, text())
  const options = { provenanceFor: () => ({ repository: 'owner/repo', subpath: 'skill' }) }
  const first = (await discover(roots, options)).candidates[0]
  await put(file, text('shared', 'Changed'))
  const second = (await discover(roots, options)).candidates[0]
  expect(sameSkillIdentity(first.identity, second.identity)).toBe(true)
  expect(first.digest).not.toBe(second.digest)
  expect(second.identity.portable).toBe(true)
})

test('managed and composition roots merge canonically while static custom and Creative roots keep their semantics', async t => {
  const base = await sandbox(t)
  const composition = join(base, 'composition')
  const builtin = join(base, 'creative-builtin')
  const managed = join(base, 'managed')
  for (const path of [composition, builtin, managed]) await fs.mkdir(path, { recursive: true })
  await fs.symlink(composition, join(base, 'composition-alias'))
  const registry = { read: async () => ({ status: 'ok', revision: 4, paths: [join(base, 'composition-alias'), managed] }) }
  const roots = await resolveSkillRoots({
    includeDefaultRoots: false,
    customSkillDirs: [composition],
    weirBuiltinDir: builtin,
    skillScanPathRegistry: registry,
  })
  expect(roots.map(root => root.path)).toEqual([composition, builtin, managed])
  expect(roots.map(root => [root.source, root.scope, root.rank])).toEqual([
    ['custom', 'custom', 300],
    ['custom', 'weir-builtin', 300],
    ['custom', 'custom', 300],
  ])
  await put(join(composition, 'shared/SKILL.md'), text('shared'))
  await put(join(builtin, 'creative/SKILL.md'), text('creative'))
  await put(join(managed, 'managed/SKILL.md'), text('managed'))
  const snapshot = await discover(roots)
  expect(snapshot.complete).toBe(true)
  expect(snapshot.candidates.map(candidate => candidate.name)).toEqual(['shared', 'creative', 'managed'])
  expect(snapshot.candidates.filter(candidate => candidate.name === 'shared')).toHaveLength(1)
})

test('a registry read failure explicitly fails root resolution instead of pretending the inventory is complete', async t => {
  const base = await sandbox(t)
  const registry = { read: async () => ({ status: 'unavailable', error: { code: 'corrupt', message: 'registry is corrupt' } }) }
  const error = await resolveSkillRoots({ includeDefaultRoots: false, customSkillDirs: [base], skillScanPathRegistry: registry })
    .then(() => null, cause => cause)
  expect(error).toBeInstanceOf(Error)
  expect(error.message).toContain('Skill scan path registry unavailable: registry is corrupt')
})
