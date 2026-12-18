import test from 'node:test'
import assert from 'node:assert/strict'
import { createModeToolGate } from '../../src/modes/tool-gate.js'
import { resolveModePolicy } from '../../src/modes/schema.js'

test('switch one mask at a time; agent-local and historical tools are guarded', () => {
  const events = []
  let check
  const agent = { ctx: { tools: {
    view: () => ({ restrictableNames: new Set(['run_code', 'write', 'read', 'bash', 'delegate', 'resume_agent', 'terminate_agent', 'supervised_status']) }),
    restrict: ({ deny }) => { events.push(deny); return () => events.push('unmask') },
    guard: predicate => { check = predicate; return () => { check = undefined } },
  } } }
  const gate = createModeToolGate()
  const readonly = resolveModePolicy({ tools: { preset: 'readonly' } }), denied = resolveModePolicy({ orchestration: { delegation: 'deny' } })
  gate.sync(agent, readonly)
  assert.deepEqual(events, [['write', 'resume_agent']])
  assert.match(check({ name: 'lsp_rename' }), /does not allow/)
  assert.match(check({ name: 'bash', arguments: { command: 'echo hi > file.txt' } }), /read-only/)
  assert.equal(check({ name: 'bash', arguments: { command: 'git status' } }), undefined)
  gate.sync(agent, denied)
  assert.deepEqual(events, [['write', 'resume_agent'], 'unmask', ['delegate', 'resume_agent', 'terminate_agent', 'supervised_status']])
  assert.equal(check({ name: 'write' }), undefined)
  assert.match(check({ name: 'delegate' }), /does not allow/)
  gate.sync(agent, null)
  assert.equal(events.at(-1), 'unmask')
  assert.equal(check({ name: 'delegate' }), undefined) // The step guard survives a return to Default.
  gate.sync(agent, readonly)
  gate.dispose()
  assert.equal(events.at(-1), 'unmask')
  assert.equal(check, undefined)
})
