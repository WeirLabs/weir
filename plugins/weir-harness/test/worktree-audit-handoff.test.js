import test from 'node:test'
import assert from 'node:assert/strict'
import { createGit } from '../src/worktree/git.js'
import { createLaneService } from '../src/worktree/lanes.js'
import { makeRepo, nodeGitRun } from './helpers/worktree-fixtures.js'

test('locked cold handoff waits for confirmation and rechecks authority before release', async t => {
  const { repo, cleanup } = makeRepo()
  t.after(cleanup)
  const session = { id: 'owner', header: { cwd: repo } }
  const audits = []
  let cold = true, stopped = true, enabled = true
  const lanes = createLaneService({
    git: createGit(nodeGitRun), pid: 123, bindingHostStopped: pid => pid === 456 && stopped,
    settings: () => ({ enabled, root: '.weir/worktrees', autoSetup: false, maxActive: 4 }),
    notify() {}, audit(type) { audits.push(type) }, modeOf: () => false,
  })
  const { lane } = await lanes.open(session, { title: 'recover' })
  const binding = await lanes.prepareBind(session, lane, { readOnly: false })
  await binding.commit('c')
  const { ledger } = await lanes.repoFor(repo)
  await ledger.update(ledger => { ledger.lanes[0].boundHostPid = 456; return { ledger } })
  for (const outcome of ['unconfirmed', 'active', 'disabled', 'host-alive', 'confirmed']) {
    const started = Promise.withResolvers(), confirmation = Promise.withResolvers()
    const handoff = lanes.recoverChildBinding('c', session, binding.spec, 'terminated', () => cold, () => {
      started.resolve(); return confirmation.promise
    })
    await started.promise
    assert.equal((await ledger.read()).lanes[0].boundChild, 'c')
    cold = outcome !== 'active'
    enabled = outcome !== 'disabled'
    stopped = outcome !== 'host-alive'
    confirmation.resolve(outcome !== 'unconfirmed')
    const result = await handoff
    if (outcome !== 'confirmed') {
      assert.equal(result, null, outcome)
      assert.equal((await ledger.read()).lanes[0].boundChild, 'c')
      assert.ok(!audits.includes('reconcile-binding'))
    } else assert.equal(result.state, 'no-commits')
    cold = enabled = stopped = true
  }
  assert.equal(audits.filter(type => type === 'checked').length, 1)
})

test('live supervision checks writer identity, permission and runtime inside ledger update', async t => {
  const { repo, cleanup } = makeRepo()
  t.after(cleanup)
  const session = { id: 'owner', header: { cwd: repo } }
  let enabled = true
  const lanes = createLaneService({
    git: createGit(nodeGitRun), pid: 123,
    settings: () => ({ enabled, root: '.weir/worktrees', autoSetup: false, maxActive: 4 }),
    notify() {}, audit() {}, modeOf: () => false,
  })
  const { lane } = await lanes.open(session, { title: 'live writer' })
  const binding = await lanes.prepareBind(session, lane, { readOnly: false })
  await binding.commit('c')
  const { ledger } = await lanes.repoFor(repo)
  for (const sample of ['new-run', 'disabled', 'wrong-owner', 'wrong-pid', 'confirmed']) {
    await ledger.update(ledger => { ledger.lanes[0].boundHostPid = sample === 'wrong-pid' ? 456 : 123; return { ledger } })
    let current = true
    const pending = lanes.childSettled('c', sample === 'wrong-owner' ? { ...session, id: 'other' } : session, { supervised: () => current })
    current = sample !== 'new-run'
    enabled = sample !== 'disabled'
    const result = await pending
    enabled = true
    assert.equal((await ledger.read()).lanes[0].boundChild, sample === 'confirmed' ? null : 'c', sample)
    if (sample === 'confirmed') assert.equal(result.state, 'no-commits')
  }
})
