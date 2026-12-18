import assert from 'node:assert/strict'
import test from 'node:test'
import { wire } from '../src/notify/index.js'
import { active, harness, rateLimit } from './helpers/task-execution.js'

for (const driverFirst of [true, false]) for (const task of ['leaf', 'parent']) {
  test(`reply-only pause of ${task} never announces completion (driver first: ${driverFirst})`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 })
    const h = harness(t), notes = [], listeners = {}
    const ctx = { get: key => h.services[key], on(key, fn) { listeners[key] = fn; return () => { delete listeners[key] } } }
    t.after(wire(ctx, { minTurnSeconds: 0, settleMs: 100, coalesceMs: 0 }, {
      notifier: { send({ title }) { notes.push(title); return true } },
    }))
    // Both listeners see the same committed events; reverse their order, not
    // the relative order of the host's turn and user events.
    const drive = h.handlers['session/event']
    h.handlers['session/event'] = (session, event) => {
      const notify = () => listeners['session/event'](session, { ...event, time: Date.now() })
      if (!driverFirst) notify()
      drive(session, event)
      if (driverFirst) notify()
    }
    const end = (reason = { kind: 'completed' }) => {
      t.mock.timers.tick(5000)
      h.end(reason)
      t.mock.timers.tick(2000)
    }
    h.start(); h.tree(); h.patch([active('parent'), { ...active('leaf'), parent: 'parent' }])
    end(rateLimit)
    assert.equal(h.timers.length, 1)
    assert.deepEqual(notes, [])

    const insert = () => h.insert({ id: 'official', source: { kind: 'user' } })
    if (task === 'parent') insert()
    const control = { action: 'pause', delivery: 'sending', outcome: null }
    h.view.annotations.push({ id: 'pause', target: { kind: 'task', tree: 'A', task }, control })
    h.publish()
    if (task === 'leaf') insert()
    h.start()
    control.delivery = 'accepted'; control.outcome = { status: 'answered' }; h.publish()
    await h.boundary(); end()
    h.timers[0].fire()
    assert.deepEqual(notes, [])
    assert.equal(h.status().state, 'paused')
    assert.equal(h.handoff().valid, false)
    assert.equal(h.scope().tree, null)

    h.start(); await h.boundary(); end()
    t.mock.timers.tick(90000)
    assert.deepEqual(notes, ['Task finished'])
    assert.equal(h.scope().tree, null)
    assert.equal(h.steers.length + h.followups.length, 0)
  })
}
