// Lane-binding commit authority (lane-binding-authoritative-commit): the
// commit closure a prepareBind hands to the delegate is a CAS under the ledger
// lock — the reservation nonce AND the lane's `working` state must both still
// hold, otherwise the commit refuses with LANE_RESERVATION_LOST and the stale
// child id never reaches the ledger. Pins the three mid-spawn reservation
// clearers (force-reclaim, reconcile --rebuild, external worktree removal) and
// the commit audit trail (success AND refusal).
import assert from 'node:assert/strict'
import { describe, expect, it } from './helpers.js'
import { createGit } from '../src/worktree/git.js'
import { createLaneService } from '../src/worktree/lanes.js'
import { makeRepo, nodeGitRun, sh } from './helpers/worktree-fixtures.js'

function harness({ settings = {}, ...deps } = {}) {
  const fixture = makeRepo()
  const notices = []
  const audits = []
  const service = createLaneService({
    git: createGit(nodeGitRun),
    shellRun: null,
    settings: () => ({ enabled: true, root: '.weir/worktrees', maxActive: 4, autoSetup: true, ...settings }),
    ask: null,
    notify: (sessionId, text) => notices.push({ sessionId, text }),
    audit: (type, data, root) => audits.push({ type, data, root }),
    modeOf: () => false,
    ...deps,
  })
  const session = { id: 'main-1', header: { cwd: fixture.repo } }
  return { ...fixture, service, session, notices, audits }
}

const laneOf = async (h, id) => (await (await h.service.repoFor(h.repo)).ledger.read()).lanes.find((lane) => lane.id === id)

/** The commit audit this service wrote for one outcome, if any. */
const commitAudit = (h, outcome) => h.audits.find((entry) => entry.type === 'bind' && entry.data?.outcome === outcome)

describe('lane binding commit authority', () => {
  it('commits a standing reservation and audits the commit', async () => {
    const h = harness()
    try {
      const { lane } = await h.service.open(h.session, { title: 'happy commit' })
      const binding = await h.service.prepareBind(h.session, lane, { readOnly: false })
      const nonce = (await laneOf(h, lane)).boundChild
      expect(nonce).toMatch(/^pending:/)
      await binding.commit('child-1')
      const record = await laneOf(h, lane)
      expect(record.state).toBe('working')
      expect(record.boundChild).toBe('child-1')
      const audit = commitAudit(h, 'committed')
      expect(audit).toBeTruthy()
      expect(audit.data.lane).toBe(lane)
      expect(audit.data.nonce).toBe(nonce)
      expect(audit.data.child).toBe('child-1')
      expect(audit.root).toBe(h.repo)
    } finally {
      h.cleanup()
    }
  })

  it('atomically hands a binding to one replacement and audits it', async () => {
    const h = harness()
    try {
      const { lane } = await h.service.open(h.session, { title: 'transfer' })
      const binding = await h.service.prepareBind(h.session, lane, { readOnly: false })
      await binding.commit('first')
      const outcomes = await Promise.allSettled([binding.transfer('first', 'second'), binding.transfer('first', 'third')])
      const winner = outcomes.find((outcome) => outcome.status === 'fulfilled')
      const loser = outcomes.find((outcome) => outcome.status === 'rejected')
      assert.ok(winner)
      assert.equal(loser?.reason.code, 'LANE_RESERVATION_LOST')
      await binding.rollback()
      assert.equal((await laneOf(h, lane)).boundChild, winner.value.boundChild)
      assert.deepEqual(commitAudit(h, 'transferred').data, { lane, fromChildId: 'first', child: winner.value.boundChild, outcome: 'transferred' })
      await h.service.childSettled('first', h.session)
      assert.equal((await laneOf(h, lane)).state, 'working')
      await h.service.childSettled(winner.value.boundChild, h.session)
      assert.equal((await laneOf(h, lane)).boundChild, null)
    } finally {
      h.cleanup()
    }
  })

  it('reconciles only an exact cold binding with independent quiescence and terminal evidence', async () => {
    const h = harness({ pid: 123, bindingHostStopped: (pid) => pid === 456 })
    try {
      const { lane } = await h.service.open(h.session, { title: 'cold writer', scope: ['src/**'] })
      const binding = await h.service.prepareBind(h.session, lane, { readOnly: false })
      await binding.commit('writer')
      const repo = await h.service.repoFor(h.repo)
      const seed = (pid) => repo.ledger.update(ledger => {
        ledger.lanes.find(row => row.id === lane).boundHostPid = pid
        return { ledger }
      })
      const stillCold = () => true
      const recover = (guard = binding.spec, absent = stillCold, status = 'completed') =>
        h.service.recoverChildBinding('writer', h.session, guard, status, absent)
      for (const pid of [123, undefined, 789]) {
        await seed(pid)
        assert.equal(await recover(), null)
        assert.equal((await laneOf(h, lane)).boundChild, 'writer')
      }
      await seed(456)
      assert.equal(await recover({ ...binding.spec, scope: null }), null)
      assert.equal(await recover(binding.spec, () => false), null)
      assert.equal(await recover(binding.spec, stillCold, 'blocked'), null)
      assert.equal((await laneOf(h, lane)).boundChild, 'writer')
      assert.equal((await recover()).state, 'no-commits')
      assert.equal(await recover(), null)
      assert.equal(h.audits.filter(row => row.type === 'checked').length, 1)
    } finally { h.cleanup() }
  })

  it('reads current guard specs without altering lane records', async () => {
    const settings = { enabled: true }
    const h = harness({ settings })
    try {
      const { lane, path } = await h.service.open(h.session, { title: 'guard lookup', scope: ['src/**'] })
      const writer = { readOnly: false, childId: 'writer', cwd: path }
      const reader = { ...writer, readOnly: true, childId: 'reader' }
      assert.equal(await h.service.guardSpecOf(h.session, lane, writer), null)
      assert.equal((await h.service.guardSpecOf(h.session, lane, reader)).readOnly, true)
      const binding = await h.service.prepareBind(h.session, lane, { readOnly: false })
      assert.equal(await h.service.guardSpecOf(h.session, lane, writer), null)
      await binding.commit(writer.childId)
      const before = await laneOf(h, lane)
      const spec = await h.service.guardSpecOf(h.session, lane, writer)
      assert.equal(spec.lanePath, binding.spec.lanePath)
      assert.deepEqual(spec.scope, ['src/**'])
      assert.equal(await spec.resolve('src/test.js'), `${spec.lanePath}/src/test.js`)
      assert.equal(await h.service.guardSpecOf(h.session, lane, { ...writer, childId: 'other' }), null)
      assert.equal(await h.service.guardSpecOf(h.session, 'unknown', reader), null)
      assert.deepEqual(await laneOf(h, lane), before)
      settings.enabled = false
      assert.equal(await h.service.guardSpecOf(h.session, lane, reader), null)
      settings.enabled = true
      sh(h.repo, 'worktree', 'remove', '--force', path)
      assert.equal(await h.service.guardSpecOf(h.session, lane, { ...reader, cwd: h.repo }), null)
      await h.service.reconcile(h.session)
      await assert.rejects(binding.transfer('writer', 'replacement'), { code: 'LANE_RESERVATION_LOST' })
      assert.equal((await laneOf(h, lane)).boundChild, 'writer')
    } finally {
      h.cleanup()
    }
  })

  it('refuses a commit whose reservation was force-reclaimed mid-spawn (stale nonce)', async () => {
    const h = harness()
    try {
      const { lane } = await h.service.open(h.session, { title: 'stale nonce' })
      const binding = await h.service.prepareBind(h.session, lane, { readOnly: false })
      const nonce = (await laneOf(h, lane)).boundChild
      // The abandon card's force-reclaim clears the reservation through the
      // exact childSettled path while the delegate spawn is still in flight.
      await h.service.childSettled(nonce, h.session)
      expect((await laneOf(h, lane)).boundChild).toBeNull()
      const error = await binding.commit('child-1').then(() => null, (caught) => caught)
      expect(error?.code).toBe('LANE_RESERVATION_LOST')
      expect(error.lane).toBe(lane)
      expect(error.next).toBeTruthy()
      // The stale commit never lands: the child id is not written anywhere.
      expect((await laneOf(h, lane)).boundChild).toBeNull()
      const refusal = commitAudit(h, 'refused')
      expect(refusal).toBeTruthy()
      expect(refusal.data.lane).toBe(lane)
      expect(refusal.data.nonce).toBe(nonce)
      expect(refusal.data.child).toBeNull()
      expect(refusal.data.reservationHeld).toBe(false)
    } finally {
      h.cleanup()
    }
  })

  it('refuses a commit after reconcile --rebuild cleared the reservation, then re-binds cleanly', async () => {
    const h = harness()
    try {
      const { lane } = await h.service.open(h.session, { title: 'rebuild race' })
      const binding = await h.service.prepareBind(h.session, lane, { readOnly: false })
      const rebuilt = await h.service.reconcile(h.session, { rebuild: true })
      expect(rebuilt.rebuilt).toContain(lane)
      // The rebuilt ledger keeps the lane working but drops every binding.
      const rebuiltLane = await laneOf(h, lane)
      expect(rebuiltLane.state).toBe('working')
      expect(rebuiltLane.boundChild).toBeNull()
      const error = await binding.commit('child-zombie').then(() => null, (caught) => caught)
      expect(error?.code).toBe('LANE_RESERVATION_LOST')
      expect((await laneOf(h, lane)).boundChild).toBeNull()
      // The lane recovers through the normal path: check, re-bind, commit.
      await h.service.check(h.session, lane)
      const rebound = await h.service.prepareBind(h.session, lane, { readOnly: false })
      await rebound.commit('child-new')
      expect((await laneOf(h, lane)).boundChild).toBe('child-new')
    } finally {
      h.cleanup()
    }
  })

  it('refuses a commit on a lane abandoned by an external worktree removal (nonce standing, state gone)', async () => {
    const h = harness()
    try {
      const opened = await h.service.open(h.session, { title: 'external removal' })
      const binding = await h.service.prepareBind(h.session, opened.lane, { readOnly: false })
      const nonce = (await laneOf(h, opened.lane)).boundChild
      // The user removes the worktree outside the product; the next reconcile
      // transitions the lane to `abandoned` WITHOUT clearing the nonce.
      sh(h.repo, 'worktree', 'remove', '--force', opened.path)
      await h.service.check(h.session, opened.lane).then(() => expect(1).toBe(0), () => {})
      const abandoned = await laneOf(h, opened.lane)
      expect(abandoned.state).toBe('abandoned')
      expect(abandoned.boundChild).toBe(nonce)
      const error = await binding.commit('child-orphan').then(() => null, (caught) => caught)
      expect(error?.code).toBe('LANE_RESERVATION_LOST')
      expect(error.next).toBeTruthy()
      // The refused commit never overwrites the dead lane's record.
      expect((await laneOf(h, opened.lane)).boundChild).toBe(nonce)
      expect(commitAudit(h, 'refused')).toBeTruthy()
    } finally {
      h.cleanup()
    }
  })
})

it('authorizes only one unchanged invocation and rechecks a path after approval', async t => {
  const { attachLaneGuard } = await import('../src/worktree/guard.js')
  const { mkdirSync, symlinkSync, renameSync } = await import('node:fs')
  const { join } = await import('node:path')
  const h = harness()
  t.after(h.cleanup)
  const { lane, path } = await h.service.open(h.session, { title: 'path proof', scope: ['src/**'] })
  const binding = await h.service.prepareBind(h.session, lane, { readOnly: false })
  await binding.commit('writer')
  const spec = await h.service.guardSpecOf(h.session, lane, { readOnly: false, childId: 'writer', cwd: path })
  const hooks = {}
  const agent = { id: 'writer', session: { header: { cwd: path } }, ctx: {
    on: (k, fn) => { hooks[k] = fn }, tools: { guard: fn => { hooks.guard = fn } },
  } }
  const controller = new AbortController()
  const call = () => ({ agent, signal: controller.signal, name: 'write', arguments: { file_path: join(path, 'src/x.js') } })
  attachLaneGuard(agent, spec)
  const src = join(path, 'src')
  mkdirSync(src)
  const exec = call()
  assert.match(hooks.guard(exec), /proof/)
  const prepare = invocation => hooks['tools/pre-execute'](invocation, () => ({ kind: 'ask' }))
  let bodies = 0
  const run = invocation => hooks['tools/execute'](invocation, () => ++bodies)
  assert.equal((await prepare(exec)).kind, 'ask')
  assert.match(hooks.guard(call()), /proof/)
  assert.equal(hooks.guard(exec), undefined)
  await run(exec)
  await assert.rejects(run(exec))
  const changed = call()
  await prepare(changed)
  changed.arguments.file_path = join(src, 'other')
  assert.match(hooks.guard(changed), /proof/)
  const redirect = call()
  await prepare(redirect)
  renameSync(src, join(path, 'old'))
  symlinkSync(h.repo, src, 'junction')
  assert.equal(hooks.guard(redirect), undefined)
  await assert.rejects(run(redirect))
  const denied = call()
  await prepare(denied)
  assert.ok(hooks.guard(denied))
  const cancelled = call()
  cancelled.arguments.file_path = join(path, 'old/x.js')
  await prepare(cancelled)
  controller.abort()
  assert.ok(hooks.guard(cancelled))
  assert.equal(bodies, 1)
})
