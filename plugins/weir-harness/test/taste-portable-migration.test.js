import { tasteRegistry } from './helpers/taste-workspace-registry.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { TasteBroker } from '../src/taste/broker.js'
import { legacyEntry, legacyTuple, writeLegacyTaste } from './helpers/taste-legacy-fixture.js'

const origin = 'example.test/team/drafts'
// Released v3 key for the normalized origin above (not a digest of either path).
const legacyOwner = 'repo_9e16620fb7ce9cca'
const privatePath = '/Users/alice/Drafts'
const localTitle = `Writing (${privatePath})`
const globalRule = 'Use a clear heading'
const target = workspaceId => ({ scope: 'workspace', workspaceId })
const render = (broker, session) => broker.renderTier1({ agent: { session } })

function fixture(t) {
  const prefix = join(realpathSync(tmpdir()), 'weir-taste-release-review-')
  const home = mkdtempSync(prefix)
  const brokers = []
  const workspaces = new Map()
  const sessions = new Map()
  const registry = tasteRegistry(workspaces)
  let published = true
  t.after(async () => {
    for (const broker of brokers) await broker.close()
    assert.ok(home.startsWith(prefix))
    rmSync(home, { recursive: true, force: true })
  })
  const register = (id, { title = id, git = false } = {}) => {
    const path = join(home, id)
    mkdirSync(path)
    if (git) {
      mkdirSync(join(path, '.git'))
      writeFileSync(join(path, '.git', 'config'), `[remote "origin"]\nurl = https://${origin}.git\n`)
    }
    const session = { id: `session-${id}`, header: { cwd: path } }
    sessions.set(session.id, { session })
    workspaces.set(id, { id, path, title, sessionIds: [session.id] })
    return session
  }
  const open = (name = 'local') => {
    const broker = new TasteBroker({ profileContext: { home, name }, agents: sessions, workspaceRegistry: () => published ? registry : undefined })
    brokers.push(broker)
    return broker
  }
  const seedV3 = (broker, session) => {
    const file = broker.databasePath()
    mkdirSync(dirname(file), { recursive: true })
    writeLegacyTaste(file, { repoKey: legacyOwner, bindings: [[session.header.cwd, legacyOwner, 'team/drafts']] })
  }
  return { register, open, seedV3, setPublished: value => { published = value } }
}

for (const late of [false, true]) {
  test(`one cached v3 path cannot claim either of two registered clones (${late ? 'late registry' : 'registry already published'})`, async t => {
    const f = fixture(t)
    const a = f.register('clone-a', { git: true })
    const b = f.register('clone-b', { git: true })
    f.setPublished(!late)
    let broker = f.open()
    f.seedV3(broker, a)
    await broker.createEntry({ entry: { ...legacyTuple, prefer: globalRule, tier: 'hot' } })
    let frozenTier1 = ''
    if (late) {
      await broker.reconcileWorkspaces({ session: a })
      frozenTier1 = render(broker, a)
      assert.ok(frozenTier1.includes(legacyTuple.prefer), 'headless exact-path handoff should still work')
      f.setPublished(true)
    }
    const freshA = { id: a.id, header: { ...a.header } }
    const assertGlobalOnly = sessions => {
      for (const session of sessions) {
        const prompt = render(broker, session)
        assert.ok(prompt.includes(globalRule), `${session.id} should see the global preference`)
        assert.ok(!prompt.includes(legacyTuple.prefer), `${session.id} should not see the pending v3 preference`)
      }
    }
    if (late) {
      // The frozen Tier 1 card is never rewritten mid-session; the retraction travels as a session delta.
      assert.equal(render(broker, a), frozenTier1, 'publishing must not rewrite the frozen Tier 1 card')
      const delta = broker.peekSessionTasteDelta(a)
      assert.ok(delta, 'losing the clone binding must produce a session delta')
      assert.ok(delta.text.includes(legacyTuple.prefer), 'the removed preference must be retracted by the delta')
      broker.commitSessionTasteDelta(a, delta.nextDelivered)
      assert.equal(broker.peekSessionTasteDelta(a), null, 'a committed session delta must not repeat')
      assertGlobalOnly([b, freshA])
    } else {
      assertGlobalOnly([a, b])
    }
    await broker.reconcileWorkspaces()
    if (late) {
      assert.equal(render(broker, a), frozenTier1, 'reconciling must not rewrite the frozen Tier 1 card')
      assert.equal(broker.peekSessionTasteDelta(a), null, 'a committed session delta must stay clean')
      assertGlobalOnly([b, freshA])
    } else {
      assertGlobalOnly([a, b])
    }
    const { owners, workspaces } = await broker.listWorkspaces()
    assert.deepEqual(workspaces.map(w => w.ownerId), [null, null])
    assert.equal(owners.find(owner => owner.ownerId === legacyOwner).workspaceId, null)

    const history = (await broker.revisions({ entryId: legacyEntry }))
    await broker.bindWorkspace({ ownerId: legacyOwner, workspaceId: 'clone-b' })
    await broker.reconcileWorkspaces()
    await broker.close()
    broker = f.open()
    await broker.reconcileWorkspaces()
    assert.ok(render(broker, b).includes(legacyTuple.prefer))
    assert.ok(!render(broker, a).includes(legacyTuple.prefer))
    assert.deepEqual((await broker.revisions({ entryId: legacyEntry })), history)
  })
}

for (const late of [false, true]) {
  test(`one cached v3 Git group still follows a unique registered checkout (${late ? 'late registry' : 'registry already published'})`, async t => {
    const f = fixture(t)
    const a = f.register('only-clone', { git: true })
    f.setPublished(!late)
    const broker = f.open()
    f.seedV3(broker, a)
    if (late) {
      await broker.reconcileWorkspaces({ session: a })
      f.setPublished(true)
    }
    await broker.reconcileWorkspaces()
    assert.equal((await broker.listWorkspaces()).workspaces[0].ownerId, legacyOwner)
    assert.ok(render(broker, a).includes(legacyTuple.prefer))
  })
}

test('path-bearing DSH titles stay local while both file exports carry safe owner names', async t => {
  const f = fixture(t)
  const workspace = f.register('local-writing', { title: localTitle })
  f.register('portable-writing', { title: 'team/drafts' })
  const source = f.open()
  const local = await source.createEntry({ entry: legacyTuple, target: target('local-writing') })
  const safe = await source.createEntry({ entry: { ...legacyTuple, prefer: 'Use short sections' }, target: target('portable-writing') })
  assert.equal((await source.listWorkspaces()).workspaces[0].title, localTitle)
  const readExport = ({ saved, fileName }) => {
    assert.equal(saved, true)
    const content = readFileSync(join(dirname(source.databasePath()), 'exports', fileName), 'utf8')
    assert.ok(!content.includes(privatePath))
    assert.ok(!content.includes(workspace.header.cwd))
    return content
  }
  const checkNames = owners => {
    assert.equal(owners.find(o => o.ownerId === local.ownerId).name, 'Workspace')
    assert.equal(owners.find(o => o.ownerId === safe.ownerId).name, 'team/drafts')
  }
  await t.test('JSONL export re-imports from disk into a fresh SQLite store', async () => {
    const jsonl = readExport((await source.exportSyncOps()))
    checkNames(jsonl.trim().split('\n').flatMap(line => JSON.parse(line).owners))
    const destination = f.open('receiving')
    assert.equal((await destination.importSyncOps({ jsonl })).created, 2)
    assert.deepEqual((await destination.getEntry({ entryId: local.entryId })), local)
    assert.deepEqual((await destination.getEntry({ entryId: safe.entryId })), safe)
    checkNames((await destination.listWorkspaces()).owners)
  })
  await t.test('JSON backup on disk retains entries and revisions without the path', async () => {
    const backup = JSON.parse(readExport((await source.exportJsonBackup())))
    checkNames(backup.owners)
    assert.deepEqual(backup.entries.map(e => e.entryId).sort(), [local.entryId, safe.entryId].sort())
    assert.deepEqual(backup.revisions.map(r => r.snapshot.ownerId).sort(), [local.ownerId, safe.ownerId].sort())
  })
  await t.test('an existing v4 owner with the old unsafe name remains exportable', async () => {
    const file = source.databasePath()
    await source.close()
    const db = new DatabaseSync(file)
    try {
      const persisted = db.prepare('SELECT name FROM taste_owners WHERE owner_id=?')
      assert.equal(persisted.get(local.ownerId).name, 'Workspace', 'new owner data must be safe before export')
      assert.equal(persisted.get(safe.ownerId).name, 'team/drafts')
      db.prepare('UPDATE taste_owners SET name=? WHERE owner_id=?').run(localTitle, local.ownerId)
    } finally { db.close() }
    const reopened = f.open()
    checkNames((await reopened.listWorkspaces()).owners)
    assert.equal((await reopened.listWorkspaces()).workspaces[0].title, localTitle)
    assert.ok(!(await reopened.exportSyncOps({ writeFile: false })).jsonl.includes(privatePath))
    assert.ok(!(await reopened.exportJsonBackup({ writeFile: false })).json.includes(privatePath))
  })
})
