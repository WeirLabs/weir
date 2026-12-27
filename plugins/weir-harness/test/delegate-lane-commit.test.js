// Delegate-side pins for lane-binding commit authority
// (lane-binding-authoritative-commit D3): when the lane refuses the binding
// commit (LANE_RESERVATION_LOST — the reservation was reclaimed while the
// spawn was in flight), the freshly spawned child must never run: one-shot
// spawns are disposed before the error surfaces (spawn-adapter onGuardFailure
// precedent), supervised-group members are terminated by the existing group
// rollback. These pins drive the REAL lane service (makeRepo fixture) so the
// refusal comes from the real commit closure, not a fake — pre-fix the commit
// silently no-ops and both tests are red.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import { apply as mountWorktree } from '../src/worktree/index.js'
import { describe, expect, it } from './helpers.js'
import { createGit } from '../src/worktree/git.js'
import { createLaneService } from '../src/worktree/lanes.js'
import { createDelegateTool } from '../src/delegate/tool.js'
import { createGroupCoordinator } from '../src/delegate/group-coordinator.js'
import { makeRepo, nodeGitRun } from './helpers/worktree-fixtures.js'
import { createSpawnHarness } from './helpers/spawn-harness.js'

function harness(pid = process.pid) {
  const fixture = makeRepo()
  const audits = []
  const service = createLaneService({
    pid,
    git: createGit(nodeGitRun),
    shellRun: null,
    settings: () => ({ enabled: true, root: '.weir/worktrees', maxActive: 4, autoSetup: true }),
    ask: null,
    notify: () => {},
    audit: (type, data, root) => audits.push({ type, data, root }),
    modeOf: () => false,
  })
  // The delegate consumes the preset service wrapper (worktree/index.js
  // ctx.reflect.provide), not the raw lane service: mirror that shape.
  const lanes = {
    enabled: () => true,
    modeOf: () => false,
    prepareBind: service.prepareBind,
    childSettled: service.childSettled,
    resolveArgPath: service.resolveArgPath,
  }
  const session = { id: 'main-1', header: { cwd: fixture.repo, delegationDepth: 0 } }
  const laneOf = async (id) => (await (await service.repoFor(fixture.repo)).ledger.read()).lanes.find((lane) => lane.id === id)
  const disposed = []
  const spawned = []
  const continued = []
  // Mid-spawn reservation clearer: a force-reclaim landing between the
  // delegate's prepareBind and its commit, exactly the C1 interleaving.
  const state = { reclaimOnSpawn: false }
  const reclaimReservation = async () => {
    const ledger = (await (await service.repoFor(fixture.repo)).ledger.read())
    const reserved = ledger.lanes.find((lane) => typeof lane.boundChild === 'string' && lane.boundChild.startsWith('pending:'))
    if (reserved) await service.childSettled(reserved.boundChild, session)
  }
  const h = createSpawnHarness()
  const coordinator = createGroupCoordinator({ sendTo: async () => {}, interruptChild: () => {}, schedule: () => {} })
  const tool = createDelegateTool({
    ...h.deps,
    resolveTarget: async () => ({ persona: 'p', label: 'quick', readOnly: false }),
    loadSkill: async () => '',
    subagents: {
      // DSH single start entry: delivery 'caller' is the one-shot lane,
      // 'parent' the continuable/supervised lanes. The flat spec is the host
      // contract (0.2.2-rc.2+); the nested envelope is a legacy mirror.
      async startActivation(spec) {
        await h.subagents.startActivation(spec)
        if (spec.delivery === 'caller') {
          spawned.push(spec)
          if (state.reclaimOnSpawn) await reclaimReservation()
          const id = spec.childId
          return {
            childId: id,
            agent: h.agents.get(id),
            result: Promise.resolve({ output: [{ type: 'text', text: 'done' }], stopReason: 'completed' }),
            dispose: async () => { disposed.push(id) },
          }
        }
        continued.push(spec)
        if (state.reclaimOnSpawn) await reclaimReservation()
        return { childId: spec.childId, messageId: `msg-c${continued.length}` }
      },
      interrupt() {},
    },
    jobs: undefined,
    robash: () => ({ enabled: false, lists: {} }),
    coordinatorFor: async () => coordinator,
    lanes: () => lanes,
  })
  const exec = { agent: { id: 'main-1', session }, signal: new AbortController().signal }
  return { ...fixture, service, laneOf, tool, exec, audits, disposed, spawned, continued, coordinator, state }
}

describe('delegate lane-commit refusal', () => {
  it('disposes a spawned one-shot child when the binding commit refuses (stale reservation)', async () => {
    const h = harness()
    try {
      const { lane } = await h.service.open(h.exec.agent.session, { title: 'stale commit' })
      h.state.reclaimOnSpawn = true
      const error = await h.tool.execute({ category: 'quick', prompt: 'TASK: x', worktree: lane }, h.exec).then(
        () => null,
        (caught) => caught,
      )
      expect(error?.code).toBe('LANE_RESERVATION_LOST')
      expect(error.lane).toBe(lane)
      expect(error.next).toBeTruthy()
      // The unauthorised child was torn down before the error surfaced, and
      // its id never reached the ledger.
      expect(h.disposed).toEqual(['child-1'])
      expect((await h.laneOf(lane)).boundChild).toBeNull()
      expect(h.audits.some((entry) => entry.type === 'bind' && entry.data?.outcome === 'refused')).toBe(true)
    } finally {
      h.cleanup()
    }
  })

  it('terminates spawned supervised members when a binding commit refuses mid-batch', async () => {
    const h = harness()
    try {
      const { lane } = await h.service.open(h.exec.agent.session, { title: 'group commit' })
      h.state.reclaimOnSpawn = true
      const error = await h.tool.execute(
        { group: 'crew', worktree: lane, tasks: [{ category: 'quick', prompt: 'TASK: a', name: 'alpha' }] },
        h.exec,
      ).then(() => null, (caught) => caught)
      expect(error?.code).toBe('LANE_RESERVATION_LOST')
      // The existing group rollback terminated the spawned member and freed
      // the group name: a retry binds and commits cleanly.
      expect(h.coordinator.memberOf('child-1')?.status).toBe('terminated')
      h.state.reclaimOnSpawn = false
      const retry = await h.tool.execute(
        { group: 'crew', worktree: lane, tasks: [{ category: 'quick', prompt: 'TASK: b', name: 'beta' }] },
        h.exec,
      )
      expect(retry.supervised).toBe(true)
      expect(retry.members).toEqual([{ id: 'child-2', name: 'quick' }])
      expect((await h.laneOf(lane)).boundChild).toBe('child-2')
    } finally {
      h.cleanup()
    }
  })
})

function mountLanes(agents) {
  const services = { agents }
  const close = mountWorktree({
    get: name => services[name], emit() {}, tools: { register() {} },
    reflect: { provide: (name, service) => { services[name] = service } },
    systemPrompt: { section() {}, variable() {} },
    subprocess: {
      async resolveExecutable() { return '/mock/git' },
      spawn({ argv, cwd }) {
        const stdout = new PassThrough(), stderr = new PassThrough()
        const done = nodeGitRun(['git', ...argv.slice(3)], { cwd }).then(value => {
          stdout.end(value.stdout); stderr.end(value.stderr)
          return { exitCode: value.code }
        })
        return { stdout, stderr, done }
      },
    },
  })
  return { lanes: services.weirWorktreeLanes, close }
}

for (const change of ['replace parent', 'abort', 'revoke', 'none']) {
  it(`mounted writer claim under ledger contention: ${change}`, async () => {
    const old = spawnSync(process.execPath, ['-e', ''], { env: { ELECTRON_RUN_AS_NODE: '1' } })
    assert.equal(old.status, 0)
    assert.throws(() => process.kill(old.pid, 0), { code: 'ESRCH' })
    const h = harness(old.pid), parent = h.exec.agent
    const agents = new Map([[parent.id, parent]])
    const { lanes, close } = mountLanes(agents)
    try {
      const { lane } = await h.service.open(parent.session, { title: 'writer claim' })
      const binding = await h.service.prepareBind(parent.session, lane, { readOnly: false })
      await binding.commit('writer')
      const session = { id: 'writer', header: { cwd: h.repo, parentSession: parent.id, delegationDepth: 1 } }
      const guard = await lanes.guardSpecOf(session, lane, { childId: session.id, readOnly: false, cwd: h.repo })
      assert.equal(guard.laneId, lane)
      const { ledger } = await h.service.repoFor(h.repo)
      const before = await readFile(ledger.file)
      const controller = new AbortController()
      let valid = true, pending
      await ledger.update(async () => {
        pending = lanes.claimChildBinding(session, guard, session.id, parent.id, {
          parent, signal: controller.signal, isCurrent: () => valid,
        }).then(result => result === true, () => false)
        // The competing transaction cannot acquire until this callback returns.
        await new Promise(resolve => setImmediate(resolve))
        if (change === 'replace parent') agents.set(parent.id, { ...parent })
        if (change === 'abort') controller.abort()
        if (change === 'revoke') valid = false
        return {}
      })
      const accepted = await pending
      const row = await h.laneOf(lane)
      assert.equal(row.boundChild, 'writer')
      assert.equal(row.boundHostPid, change === 'none' ? process.pid : old.pid)
      assert.equal(accepted, change === 'none')
      if (!accepted) assert.deepEqual(await readFile(ledger.file), before)
      await ledger.update(() => ({})) // lock released on either outcome
    } finally {
      await close()
      h.cleanup()
    }
  })
}
