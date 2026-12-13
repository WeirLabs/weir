import assert from 'node:assert/strict'
import test from 'node:test'
import { installForkProvenance, peekForkSource, takeForkSource } from '../../src/shared/fork-provenance.js'

function createChild(agents, id) {
  return agents.createFromData({ header: { id, isSeeded: true } }, { mode: 'create' })
}

function host(t, agents, fork) {
  const controller = { fork }
  const runtime = {}
  const ctx = { inject: (_keys, bind) => bind({ sessionController: controller, agents }) }
  function mount() {
    const dispose = installForkProvenance(ctx, runtime)
    t.after(dispose)
    return dispose
  }
  return { controller, mount, dispose: mount() }
}

test('createFromData hooks see the source before and after await; the capture survives fork', async t => {
  const agents = {
    async createFromData(data, options) {
      assert.equal(options.mode, 'create')
      assert.equal(peekForkSource(data.header.id), 'source')
      await Promise.resolve()
      assert.equal(peekForkSource(data.header.id), 'source')
      return data.header.id
    },
  }
  const { controller } = host(t, agents, () => createChild(agents, 'child'))
  assert.equal(await controller.fork({ sessionId: 'source' }), 'child')
  assert.equal(peekForkSource('child'), 'source')
  assert.equal(takeForkSource('child'), 'source')
  assert.equal(peekForkSource('child'), undefined)
  assert.equal(takeForkSource('child'), undefined)
})

test('one creation hook can consume the capture without starving a later hook', async t => {
  const agents = {
    async createFromData({ header: { id } }) {
      assert.equal(takeForkSource(id), 'parent')
      await Promise.resolve()
      assert.equal(peekForkSource(id), 'parent')
    },
  }
  const { controller } = host(t, agents, () => createChild(agents, 'seeded'))
  await controller.fork({ sessionId: 'parent' })
  assert.equal(peekForkSource('seeded'), undefined)
})

test('a self-id is never recorded as a fork source', async t => {
  const agents = { createFromData: data => peekForkSource(data.header.id) }
  const { controller } = host(t, agents, () => createChild(agents, 'same'))
  assert.equal(await controller.fork({ sessionId: 'same' }), undefined)
  assert.equal(takeForkSource('same'), undefined)
})

test('dual mounts share one fork wrapper until the final release', async t => {
  const agents = { createFromData: data => data.header.id }
  const fork = () => createChild(agents, 'mounted')
  const { controller, mount, dispose } = host(t, agents, fork)
  const wrapped = controller.fork
  assert.notEqual(wrapped, fork)
  const second = mount()
  assert.equal(controller.fork, wrapped)
  dispose()
  assert.equal(controller.fork, wrapped)
  await controller.fork({ sessionId: 'original' })
  assert.equal(takeForkSource('mounted'), 'original')
  second()
  assert.equal(controller.fork, fork)
})

test('overlapping forks share a temporary patch but not their sources', async t => {
  const agents = Object.create({ createFromData: data => data.header.id })
  const gate = Promise.withResolvers()
  const { controller } = host(t, agents, async ({ sessionId }) => {
    if (sessionId === 'slow') await gate.promise
    return createChild(agents, `${sessionId}-child`)
  })
  assert.equal(Object.hasOwn(agents, 'createFromData'), false)
  const slow = controller.fork({ sessionId: 'slow' })
  const patched = agents.createFromData
  assert.equal(Object.hasOwn(agents, 'createFromData'), true)
  await controller.fork({ sessionId: 'fast' })
  assert.equal(agents.createFromData, patched)
  await createChild(agents, 'unrelated')
  assert.equal(takeForkSource('unrelated'), undefined)
  gate.resolve()
  await slow
  assert.equal(takeForkSource('fast-child'), 'fast')
  assert.equal(takeForkSource('slow-child'), 'slow')
  assert.equal(Object.hasOwn(agents, 'createFromData'), false)
})

for (const method of ['createFromData', 'create']) {
  test(`${method} rejection rolls back only the failed child's source`, async t => {
    const gate = Promise.withResolvers()
    const failure = new Error('creation failed')
    const agents = {
      async [method](data) {
        const id = data.header?.id ?? data.sessionId
        if (id === 'failed-child') {
          assert.equal(peekForkSource(id), 'failed')
          await gate.promise
          throw failure
        }
        return id
      },
    }
    const { controller } = host(t, agents, ({ sessionId }) => {
      const id = `${sessionId}-child`
      return method === 'createFromData' ? createChild(agents, id) : agents.create({ sessionId: id })
    })
    const rejected = assert.rejects(controller.fork({ sessionId: 'failed' }), error => error === failure)
    await controller.fork({ sessionId: 'success' })
    gate.resolve()
    await rejected
    assert.equal(peekForkSource('failed-child'), undefined)
    assert.equal(takeForkSource('failed-child'), undefined)
    assert.equal(takeForkSource('success-child'), 'success')
  })
}

test('a failed fork preserves the host error and restores the original own descriptor', async t => {
  const agents = {}
  const descriptor = { value: () => {}, writable: true, configurable: true, enumerable: false }
  Object.defineProperty(agents, 'createFromData', descriptor)
  const error = new Error('fork failed')
  const { controller } = host(t, agents, () => {
    assert.notEqual(agents.createFromData, descriptor.value)
    throw error
  })
  await assert.rejects(controller.fork({ sessionId: 'failed' }), caught => caught === error)
  assert.deepEqual(Object.getOwnPropertyDescriptor(agents, 'createFromData'), descriptor)
})
