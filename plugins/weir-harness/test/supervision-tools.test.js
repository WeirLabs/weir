import assert from 'node:assert/strict'
import { createGroupCoordinator } from '../src/delegate/group-coordinator.js'
import { describe, expect, it } from './helpers.js'
import { createResumeTool, createTerminateTool, withUntrackedHint } from '../src/delegate/supervision-tools.js'
import { resumeEvidence } from './helpers/child-admission.js'

const execAt = (depth) => ({ agent: { id: 'parent-1', session: { header: { delegationDepth: depth } } } })

// Duck coordinator + coordinatorFor: records calls, resolves to canned values.
function fakeCoordinatorFor({ coordinator: overrides = {}, parent } = {}) {
  const calls = []
  const coordinator = {
    resume: async (agent, context) => {
      calls.push(['resume', agent, context])
      return { name: agent, id: 'child-1', status: 'running' }
    },
    terminate: (agent, reason) => {
      calls.push(['terminate', agent, reason])
      return { name: agent, id: 'child-1', interrupted: false }
    },
    ...overrides,
  }
  const parents = []
  return {
    calls,
    parents,
    coordinator,
    coordinatorFor: async (agent) => {
      parents.push(agent)
      return coordinator
    },
  }
}

describe('resume_agent tool', () => {
  it('rejects at delegation depth >= 1', async () => {
    const { coordinatorFor } = fakeCoordinatorFor()
    const tool = createResumeTool({ coordinatorFor })
    await expect(async () => tool.execute({ agent: 'a', context: 'c' }, execAt(1))).rejects.toThrow(/only the main agent/)
  })

  it('validates agent and context arguments', async () => {
    const { coordinatorFor } = fakeCoordinatorFor()
    const tool = createResumeTool({ coordinatorFor })
    await expect(async () => tool.execute({ agent: '', context: 'c' }, execAt(0))).rejects.toThrow(/agent must be a non-empty string/)
    await expect(async () => tool.execute({ agent: 'a', context: '  ' }, execAt(0))).rejects.toThrow(/context must be a non-empty string/)
    await expect(async () => tool.execute({ agent: 'a' }, execAt(0))).rejects.toThrow(/context must be a non-empty string/)
  })

  it('passes through to coordinator.resume', async () => {
    const { coordinatorFor, calls, parents } = fakeCoordinatorFor()
    const tool = createResumeTool({ coordinatorFor })
    const exec = execAt(0)
    const value = await tool.execute({ agent: 'worker', context: 'unblocked' }, exec)
    expect(calls).toEqual([['resume', 'worker', 'unblocked']])
    expect(parents).toEqual([exec.agent])
    expect(value).toEqual({ name: 'worker', id: 'child-1', status: 'running' })
    expect(tool.output.render({}, value)[0].text).toContain('Resumed supervised child worker (child-1)')
  })

  it('cancels in-flight resume delivery when the originating tool is cancelled', async () => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const controller = new AbortController()
    const exec = execAt(0)
    exec.agent.session.id = exec.agent.id
    const timeline = await resumeEvidence(exec.agent, 'worker', { writerBindingOf: async () => 'unbound' })
    const coordinator = createGroupCoordinator({
      schedule() {}, interruptChild() {},
      prepareResume: (...args) => timeline.prepareResume(exec.agent, ...args),
      async sendTo(id, text, signal) {
        entered.resolve(signal)
        await release.promise
        signal.throwIfAborted()
      },
    })
    coordinator.hydrate({
      children: [{ id: 'worker', name: 'worker', group: 'crew', status: 'blocked', report: 'waiting' }],
      groups: [{ name: 'crew', sealed: true, memberIds: ['worker'] }], untracked: [], confidence: 'full',
    })
    const tool = createResumeTool({ coordinatorFor: async () => coordinator })
    const result = tool.execute({ agent: 'worker', context: 'ready' }, { ...exec, signal: controller.signal })
    const signal = await entered.promise
    controller.abort()
    release.resolve()
    await assert.rejects(result, /could not deliver resume context/)
    assert.equal(signal.aborted, true)
    assert.equal(coordinator.memberOf('worker').status, 'blocked')
    assert.equal(coordinator.memberOf('worker').report, 'waiting')
  })
  it('decorates a rebuilt-registry miss with the untracked hint', async () => {
    const { coordinatorFor } = fakeCoordinatorFor({
      coordinator: {
        resume: async () => {
          throw new Error('no supervised child named "ghost"')
        },
        snapshot: () => ({ meta: { untracked: [{ id: 'u1' }, { id: 'u2' }] } }),
      },
    })
    const tool = createResumeTool({ coordinatorFor })
    await expect(async () => tool.execute({ agent: 'ghost', context: 'c' }, execAt(0))).rejects.toThrow(/2 untracked continuable child/)
  })
})

describe('terminate_agent tool', () => {
  it('rejects at delegation depth >= 1', async () => {
    const { coordinatorFor } = fakeCoordinatorFor()
    const tool = createTerminateTool({ coordinatorFor })
    await expect(async () => tool.execute({ agent: 'a' }, execAt(2))).rejects.toThrow(/only the main agent/)
  })

  it('validates the agent argument', async () => {
    const { coordinatorFor } = fakeCoordinatorFor()
    const tool = createTerminateTool({ coordinatorFor })
    await expect(async () => tool.execute({ agent: '' }, execAt(0))).rejects.toThrow(/agent must be a non-empty string/)
  })

  it('passes through to coordinator.terminate with the optional reason', async () => {
    const { coordinatorFor, calls } = fakeCoordinatorFor()
    const tool = createTerminateTool({ coordinatorFor })
    const value = await tool.execute({ agent: 'worker', reason: 'stale' }, execAt(0))
    expect(calls).toEqual([['terminate', 'worker', 'stale']])
    expect(tool.output.render({}, value)[0].text).toContain('terminated (state bookkeeping)')
    expect(tool.output.render({}, { ...value, interrupted: true })[0].text).toContain('(interrupted while running)')
  })
})

describe('withUntrackedHint', () => {
  const miss = () => new Error('no supervised child named "x"')

  it('returns the error unchanged when the registry has no untracked entries', () => {
    const error = miss()
    expect(withUntrackedHint(error, { snapshot: () => ({ meta: { untracked: [] } }) })).toBe(error)
    expect(withUntrackedHint(error, { snapshot: () => ({ meta: {} }) })).toBe(error)
  })

  it('returns the error unchanged when the message is not a missing-child miss', () => {
    const error = new Error('child "x" is not blocked')
    const coordinator = { snapshot: () => ({ meta: { untracked: [{ id: 'u' }] } }) }
    expect(withUntrackedHint(error, coordinator)).toBe(error)
  })

  it('appends the untracked count when a miss meets untracked catalog entries', () => {
    const coordinator = { snapshot: () => ({ meta: { untracked: [{ id: 'u1' }, { id: 'u2' }, { id: 'u3' }] } }) }
    const decorated = withUntrackedHint(miss(), coordinator)
    expect(decorated.message).toContain('no supervised child named "x"')
    expect(decorated.message).toContain('3 untracked continuable child(ren)')
    expect(decorated.message).toContain('partial confidence')
  })
})

it('refuses ambiguous names in both tools, prefers exact ids, and never resumes completed workers', async () => {
  const sent = []
  const interrupted = []
  const coordinator = createGroupCoordinator({
    sendTo: async (id) => sent.push(id), interruptChild: (id) => interrupted.push(id), schedule: () => {},
  })
  for (const id of ['c1', 'c2']) {
    coordinator.registerMember({ id, name: 'worker', group: 'g' })
    coordinator.noteAssistantText(id, 'STATUS: blocked')
    await coordinator.onTurnEnd(id, { kind: 'completed' })
  }
  coordinator.registerMember({ id: 'worker', name: 'exact-id', group: 'g' })
  coordinator.noteAssistantText('worker', 'STATUS: completed')
  await coordinator.onTurnEnd('worker', { kind: 'completed' })
  const deps = { coordinatorFor: async () => coordinator }
  const resume = createResumeTool(deps)
  const terminate = createTerminateTool(deps)
  await assert.rejects(resume.execute({ agent: 'worker', context: 'go' }, execAt(0)), /completed, not blocked/)
  assert.equal((await terminate.execute({ agent: 'worker' }, execAt(0))).id, 'worker')
  const other = createGroupCoordinator({ sendTo: async (id) => sent.push(id), interruptChild: (id) => interrupted.push(id), schedule: () => {} })
  for (const id of ['c1', 'c2']) other.registerMember({ id, name: 'worker', group: 'g' })
  const ambiguous = { coordinatorFor: async () => other }
  const reason = /ambiguous supervised child name "worker" matches 2 children \(c1, c2\)/
  await assert.rejects(createResumeTool(ambiguous).execute({ agent: 'worker', context: 'go' }, execAt(0)), reason)
  await assert.rejects(createTerminateTool(ambiguous).execute({ agent: 'worker' }, execAt(0)), reason)
  assert.deepEqual(sent, [])
  assert.deepEqual(interrupted, [])
  assert.deepEqual(other.snapshot().children.map(({ status }) => status), ['running', 'running'])
})

it('refuses malformed supervision requests before coordinator lookup', async () => {
  const deps = fakeCoordinatorFor()
  for (const tool of [createResumeTool(deps), createTerminateTool(deps)]) {
    const invalid = [null, [], { agent: '  ', context: 'go' }, { agent: 'x', context: '', reason: null }]
    for (const args of invalid) {
      await assert.rejects(tool.execute(args, execAt(0)), error => {
        assert.match(error.message, new RegExp(`^${tool.name.toUpperCase()}_INVALID_ARGUMENTS: .*No child`, 's'))
        assert.match(error.message, !args || Array.isArray(args) ? /object/ : args.agent.trim() ? /context|reason/ : /agent/)
        return true
      })
    }
  }
  assert.deepEqual(deps.parents, [])
  assert.deepEqual(deps.calls, [])
})

for (const blocked of [false, true]) {
  it(`blank termination reason preserves the default report (blocked=${blocked})`, async () => {
    const interrupted = []
    const coordinator = createGroupCoordinator({ interruptChild: id => interrupted.push(id), schedule() {} })
    const tool = createTerminateTool({ coordinatorFor: () => coordinator })
    for (const id of ['omit', 'blank']) {
      coordinator.registerMember({ id, name: id, group: 'g' })
      if (blocked) {
        coordinator.noteAssistantText(id, 'STATUS: blocked')
        await coordinator.onTurnEnd(id, { kind: 'completed' })
      }
      const result = await tool.execute(id === 'omit' ? { agent: id } : { agent: id, reason: '  ' }, execAt(0))
      assert.equal(result.interrupted, !blocked)
    }
    const [first, second] = coordinator.snapshot().children
    assert.ok(first.report.trim())
    assert.equal(second.report, first.report)
    assert.deepEqual(interrupted, blocked ? [] : ['omit', 'blank'])
  })
}
