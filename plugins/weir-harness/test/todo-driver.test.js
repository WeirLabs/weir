import assert from 'node:assert/strict'
import { onTaskExecutionChanged } from '../src/status/task-events.js'
import { inject } from '../src/todo-driver/index.js'
import { describe, expect, it } from './helpers.js'
import {
  backoffDelay,
  classifyTurnOutcome,
  createContinuationState,
  isProviderError,
  renderContinuation,
} from '../src/todo-driver/state-machine.js'
import { active, harness, rateLimit, todo } from './helpers/task-execution.js'

describe('isProviderError', () => {
  it('classifies 429/5xx and network codes as provider errors', () => {
    expect(isProviderError({ status: 429 })).toBe(true)
    expect(isProviderError({ status: 503 })).toBe(true)
    expect(isProviderError({ code: 'ECONNRESET' })).toBe(true)
    expect(isProviderError({ code: 'ETIMEDOUT' })).toBe(true)
    expect(isProviderError({ message: 'fetch failed: network timeout' })).toBe(true)
  })

  it('rejects other failures', () => {
    expect(isProviderError({ status: 400 })).toBe(false)
    expect(isProviderError({ code: 'INVALID_ARGUMENTS' })).toBe(false)
    expect(isProviderError(undefined)).toBe(false)
    expect(isProviderError({ message: 'schema validation failed' })).toBe(false)
  })
})

describe('backoffDelay', () => {
  it('doubles from the base with a cap', () => {
    expect(backoffDelay(1, 30_000, 300_000)).toBe(30_000)
    expect(backoffDelay(2, 30_000, 300_000)).toBe(60_000)
    expect(backoffDelay(3, 30_000, 300_000)).toBe(120_000)
    expect(backoffDelay(10, 30_000, 300_000)).toBe(300_000)
  })
})

describe('classifyTurnOutcome', () => {
  const cases = [
    // Row 1: durable completed.
    { name: 'durable completed', input: { reason: { kind: 'completed' } }, expected: { kind: 'completed' } },
    // Row 2: durable user abort.
    { name: 'durable user abort', input: { reason: { kind: 'aborted', reason: { kind: 'user' } } }, expected: { kind: 'user-abort' } },
    // Row 3: durable non-user abort carries the cause kind (when known).
    { name: 'durable hook abort', input: { reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'policy' } } }, expected: { kind: 'abort', causeKind: 'hook' } },
    { name: 'durable abort without a cause', input: { reason: { kind: 'aborted' } }, expected: { kind: 'abort' } },
    // Row 4: durable provider error.
    { name: 'durable provider error', input: { reason: { kind: 'error', error: { status: 503 } } }, expected: { kind: 'provider-error', failure: { status: 503 } } },
    // Row 5: durable non-provider error.
    { name: 'durable non-provider error', input: { reason: { kind: 'error', error: { status: 400 } } }, expected: { kind: 'error', failure: { status: 400 } } },
    // Row 6: durable other/unknown kinds.
    { name: 'durable blocked', input: { reason: { kind: 'blocked' } }, expected: { kind: 'other' } },
    { name: 'durable max-tokens', input: { reason: { kind: 'max-tokens' } }, expected: { kind: 'other' } },
    { name: 'durable interrupted', input: { reason: { kind: 'interrupted' } }, expected: { kind: 'other' } },
    { name: 'durable forked', input: { reason: { kind: 'forked' } }, expected: { kind: 'other' } },
    { name: 'durable unknown kind', input: { reason: { kind: 'some-unknown' } }, expected: { kind: 'other' } },
    // Row 7: signal pre-classifies a user abort.
    { name: 'signal user abort', input: { signal: { aborted: true, reason: { kind: 'user' } } }, expected: { kind: 'user-abort' } },
    // Row 8: signal pre-classifies other/missing-cause aborts.
    { name: 'signal parent abort', input: { signal: { aborted: true, reason: { kind: 'parent' } } }, expected: { kind: 'abort', causeKind: 'parent' } },
    { name: 'signal abort without a cause', input: { signal: { aborted: true } }, expected: { kind: 'abort' } },
    // Row 9: side-channel provider error.
    { name: 'pending provider error', input: { error: { code: 'ECONNRESET' } }, expected: { kind: 'provider-error', failure: { code: 'ECONNRESET' } } },
    // Row 10: side-channel non-provider error.
    { name: 'pending non-provider error', input: { error: { status: 400 } }, expected: { kind: 'error', failure: { status: 400 } } },
    // Row 11: nothing anomalous.
    { name: 'empty input', input: {}, expected: { kind: 'ok' } },
    { name: 'signal not aborted', input: { signal: { aborted: false } }, expected: { kind: 'ok' } },
    { name: 'null reason', input: { reason: null }, expected: { kind: 'ok' } },
    { name: 'non-object reason', input: { reason: 'completed' }, expected: { kind: 'ok' } },
  ]
  for (const { name, input, expected } of cases) {
    it(`${name} → ${expected.kind}`, () => {
      expect(classifyTurnOutcome(input)).toEqual(expected)
    })
  }

  it('durable reason wins over signal and side-channel error', () => {
    expect(
      classifyTurnOutcome({
        reason: { kind: 'completed' },
        signal: { aborted: true, reason: { kind: 'user' } },
        error: { status: 503 },
      }),
    ).toEqual({ kind: 'completed' })
    expect(
      classifyTurnOutcome({
        reason: { kind: 'aborted', reason: { kind: 'user' } },
        error: { status: 503 },
      }),
    ).toEqual({ kind: 'user-abort' })
  })

  it('signal pre-classifies before the side-channel error', () => {
    expect(
      classifyTurnOutcome({
        signal: { aborted: true, reason: { kind: 'user' } },
        error: { status: 503 },
      }),
    ).toEqual({ kind: 'user-abort' })
  })
})

it('classifies before eligibility and commits budget only on delivery', () => {
  const state = createContinuationState({ maxConsecutive: 2 })
  assert.equal(state.decideAtTurnStopping({ eligible: false }).kind, 'none')
  for (const error of [{ status: 503 }, { status: 400 }]) {
    assert.equal(state.decideAtTurnStopping({ eligible: true, error }).kind, 'none')
  }
  assert.equal(state.decideAtTurnStopping({ eligible: true }).kind, 'continue')
  assert.equal(state.consecutive, 0)
  state.delivered(false)
  assert.equal(state.decideTurnEnd(rateLimit, true).delayMs, 30000)
  assert.equal(state.errorStreak, 0)
  state.delivered(true)
  assert.equal(state.decideTurnEnd(rateLimit, true).kind, 'blocked')
  assert.equal(state.decideTurnEnd({ kind: 'completed' }, true).kind, 'none')
  assert.equal(state.consecutive, 2)
  assert.equal(state.errorStreak, 0)
  state.onUserMessage()
  assert.equal(state.consecutive, 0)
  for (const kind of ['parent', 'user']) {
    assert.equal(state.decideAtTurnStopping({ eligible: false, signal: { aborted: true, reason: { kind } } }).kind, 'none')
    assert.equal(state.armed, kind !== 'user')
  }
  assert.equal(state.stopReason, 'user interrupt')
})

describe('renderContinuation', () => {
  it('lists remaining todos in the English template with original text', () => {
    const text = renderContinuation(['修复登录按钮', 'add tests'])
    expect(text).toContain('<todo_continuation>')
    expect(text).toContain('- 修复登录按钮')
    expect(text).toContain('- add tests')
    expect(text).toContain('stop_continuation')
  })
})

function list(t, config) {
  const h = harness(t, { timeline: false, list: true, config })
  h.write()
  return h
}

it('one complete UserMessage per ordinary boundary, not on durable completion; total cap eight', async t => {
  const h = list(t)
  for (let i = 0; i < 9; i++) {
    h.write([...todo, { content: '另一个', status: 'in_progress' }, { content: 'closed', status: 'completed' }])
    await h.boundary()
    h.agent.inbox.nextStep = []
  }
  h.end({ kind: 'completed' })
  assert.equal(h.steers.length, 8)
  assert.equal(h.timers.length, 0)
  const [message] = h.steers
  assert.ok(message.id && message.role === 'user' && message.source.kind === 'weir-todo-driver')
  assert.match(message.content[0].text, /pending task\n- 另一个/)
  assert.doesNotMatch(message.content[0].text, /closed/)
  h.start(); h.write([{ content: 'x', status: 'completed' }]); await h.boundary()
  assert.equal(h.steers.length, 8)
  assert.equal(h.status().state, 'done')
})

it('five delivered provider retries, no sixth; each expiry can fire only once', t => {
  const h = list(t)
  for (const [index, delay] of [30000, 60000, 120000, 240000, 300000].entries()) {
    h.end()
    assert.equal(h.status().retryCount, index)
    assert.equal(h.status().state, 'retrying')
    assert.equal(h.followups.length, index)
    const timer = h.timers[index]
    assert.equal(timer.delay, delay)
    timer.fire(); timer.fire()
    assert.equal(h.status().retryCount, index + 1)
    assert.equal(h.followups.length, index + 1)
    h.start('weir-todo-driver'); h.write()
  }
  h.end()
  assert.equal(h.timers.length, 5)
  assert.equal(h.status().armed, false)
  assert.equal(h.status().state, 'failed')
  assert.equal(h.audit[0].type, 'weir/continuation-blocked')
  assert.match(h.audit[0].data.notice, /5 consecutive/)
  h.start(); assert.equal(h.status().consecutive, 0)
  assert.equal(h.status().retryCount, 0)
})

it('one steer plus one retry spends the entire mixed limit without extra wakes', async t => {
  const h = list(t, { maxConsecutive: 2, errorBackoffBaseMs: 13, errorBackoffCapMs: 17 })
  await h.boundary(); h.agent.inbox.nextStep = []; h.end()
  assert.equal(h.timers[0].delay, 13)
  h.timers[0].fire(); h.start('runtime'); h.write(); await h.boundary()
  h.end({ kind: 'completed' })
  assert.equal(h.status().consecutive, 2)
  assert.equal(h.status().retryCount, 0)
  assert.equal(h.steers.length, 1)
  assert.equal(h.followups.length, 1)
})

it('non-provider errors and non-normal outcomes do not continue', async t => {
  for (const reason of [{ kind: 'error', error: { status: 400 } }, { kind: 'aborted', reason: { kind: 'hook' } }, { kind: 'forked' }, { kind: 'interrupted' }, { kind: 'max-tokens' }]) {
    const h = list(t)
    h.handlers['agent/error']({ agent: h.agent, error: { status: 503 } })
    await h.boundary(); h.end(reason)
    assert.equal(h.steers.length + h.timers.length, 0)
    assert.equal(h.status().armed, true)
  }
})

for (const status of ['running', 'stopping']) it(`${status} Jobs yield before both decisions and at expiry without advancing backoff`, async t => {
  const h = list(t)
  let busy = true
  h.services.jobs.list = id => { assert.equal(id, h.session.id); return busy ? [{ status }] : [{ status: 'completed' }] }
  await h.boundary(); h.end()
  assert.equal(h.timers.length + h.steers.length, 0)
  busy = false; h.start('runtime'); h.write(); h.end(); busy = true
  h.timers[0].fire()
  assert.equal(h.followups.length, 0)
  assert.equal(h.status().consecutive, 0)
  busy = false; h.start('runtime'); h.write(); h.end()
  assert.equal(h.timers[1].delay, 30000)
  h.timers[1].fire()
  assert.equal(h.followups.length, 1)
})

it('schedules a 429 through the injected std:timer and charges only one delivery', t => {
  const h = list(t)
  h.end(rateLimit)
  assert.equal(h.timers.length, 1)
  assert.ok(inject.includes('std:timer'))
  assert.ok(!inject.includes('timer'))
  assert.equal(h.status().consecutive, 0)
  h.timers[0].fire()
  h.timers[0].fire()
  assert.equal(h.followups.length, 1)
  assert.equal(h.status().consecutive, 1)
})

it('Todo alone tolerates missing and failing Jobs discovery', async t => {
  const h = list(t)
  delete h.services.jobs; await h.boundary()
  h.agent.inbox.nextStep = []; h.end()
  h.services.jobs = { list() { throw Error('jobs failure') } }
  h.timers[0].fire()
  assert.equal(h.steers.length, 1); assert.equal(h.followups.length, 1)
  assert.match(h.warnings[0], /jobs failure/)
})

it('invalid reasons preserve the exact deadline and stop fact, a valid reason audits only once', async t => {
  const h = list(t)
  h.end()
  const before = h.status()
  assert.ok(before.retrying && before.retryAt && before.consecutive === 0)
  for (const reason of [' ', null, undefined, 0, true, '', [], {}]) {
    await assert.rejects(h.stop(reason), /STOP_CONTINUATION_INVALID_REASON: .*reason.*concrete blocker.*did not stop continuation/s)
    assert.deepEqual(h.status(), before)
  }
  const seen = []
  t.after(onTaskExecutionChanged(agent => { if (agent === h.agent) seen.push(h.status()?.retrying) }))
  assert.deepEqual(await h.stop('   Need approval  '), { stopped: true, reason: 'Need approval' })
  await h.stop('Need approval')
  assert.deepEqual(h.audit, [{ type: 'weir/continuation-stop', data: { reason: 'Need approval' } }])
  assert.equal(h.timers[0].cancelled, true)
  assert.deepEqual(seen, [false])
  h.timers[0].fire(); h.start('runtime'); h.write(); await h.boundary()
  assert.equal(h.followups.length + h.steers.length, 0)
  assert.equal(h.status().pausedReason, 'Need approval')
  h.start(); h.write(); await h.boundary()
  assert.equal(h.steers.length, 1)
})

it('user interruption wins during compaction, including repeated abort channels and runtime inputs', async t => {
  const h = list(t)
  const abort = new AbortController()
  h.services.weirCompactionCoordinator = { evaluateBoundary() { abort.abort({ kind: 'user' }) }, blocksContinuation: () => true }
  await h.boundary(abort.signal)
  const epoch = h.scope().epoch
  h.end({ kind: 'aborted', reason: { kind: 'user' } })
  assert.equal(h.scope().epoch, epoch)
  await assert.rejects(h.stop(' '), /INVALID_REASON/)
  assert.equal(h.status().pausedReason, 'user interrupt')
  h.start('weir-todo-driver'); h.write(); await h.boundary()
  assert.equal(h.status().armed, false)
  assert.equal(h.steers.length, 0)
})

for (const gate of ['queue', 'unknown', 'question', 'plan', 'approval', 'compaction', 'revoked']) {
  it(`${gate} prevents ordinary, reserved and due sends without rewriting queued messages`, async t => {
    for (const phase of ['boundary', 'reserve', 'fire']) {
      const h = list(t)
      if (phase === 'fire') h.end()
      const inbox = h.agent.inbox
      if (gate === 'queue') {
        inbox.nextTurn.push({ id: 'T1', source: { kind: 'user' } }, { id: 'T2', source: { kind: 'user' } })
        inbox.nextStep.push({ id: 'S', source: { kind: 'user' } })
      } else if (gate === 'unknown') delete inbox.nextTurn
      else if (gate === 'question') h.values.userQuestions.active.push({ state: 'continued' })
      else if (gate === 'plan') h.values.plan.pending = true
      else if (gate === 'approval') h.event('approval/asked', { id: 'A' })
      else if (gate === 'compaction') h.services.weirCompactionCoordinator = { evaluateBoundary() {}, blocksContinuation: () => true }
      else h.tools.delete('todo_write')
      const before = structuredClone(inbox)
      if (phase === 'boundary') await h.boundary()
      if (phase === 'reserve') h.end()
      if (phase === 'fire') h.timers[0].fire()
      assert.deepEqual(inbox, before)
      assert.equal(h.status().retrying, false)
      assert.equal(h.status().consecutive + h.followups.length + h.steers.length, 0)
    }
  })
}

it('fresh input and a Plan round trip invalidate old callbacks without deleting a newer ticket', t => {
  const h = list(t)
  h.end(); h.insert({ id: 'replacement', source: { kind: 'user' } })
  assert.equal(h.timers[0].cancelled, true)
  h.start(); h.write(); h.end()
  h.timers[0].fire(); assert.equal(h.status().retrying, true)
  h.values.plan.pending = true; h.publish('plan')
  h.values.plan.pending = false; h.publish('plan'); h.timers[1].fire()
  assert.equal(h.timers[1].cancelled, true)
  assert.equal(h.followups.length, 0)
})

it('unknown steer result freezes; successful insertion followed by exception counts only once', async t => {
  const h = list(t)
  h.agent.steer = () => { throw Error('lost acknowledgement') }
  await h.boundary(); h.end()
  assert.equal(h.status().reason, 'delivery')
  assert.equal(h.status().consecutive, 0)
  assert.equal(h.timers.length, 0)
  assert.match(h.warnings[0], /lost acknowledgement/)
  h.start(); h.write()
  h.agent.steer = message => { h.insert(message, 'nextStep'); throw Error('late') }
  await h.boundary()
  assert.equal(h.status().consecutive, 1)
})

it('native Plan preserves delivery budget; a full cap cannot reserve a retry', async t => {
  const h = harness(t, { timeline: false, list: true, config: { maxConsecutive: 2 } })
  h.write(); await h.boundary()
  h.values.plan.active = true; h.publish('plan')
  h.start('runtime'); h.write(); await h.boundary(); h.end()
  assert.equal(h.steers.length, 1)
  assert.equal(h.timers.length, 0)
  h.values.plan.active = false; h.publish('plan')
  h.start('runtime'); h.write(); await h.boundary(); h.agent.inbox.nextStep = []; h.end()
  assert.equal(h.steers.length, 2)
  assert.equal(h.timers.length, 0)
  assert.equal(h.status().consecutive, 2)
})
