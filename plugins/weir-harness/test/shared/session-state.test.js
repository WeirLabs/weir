import assert from 'node:assert/strict'
import test from 'node:test'
import { liveProjection, observeRequestRoute } from '../../src/shared/session-state.js'

const session = { seq: 8 }
const values = { title: 'Current title' }
const healthy = { seq: 7, registered: true, error: false }
const current = { asOfSeq: 7, values, meta: { title: healthy } }

test('liveProjection requests just the selected key at the last committed sequence', () => {
  const projections = {
    getProjections(target, keys) {
      assert.equal(target, session)
      assert.deepEqual(keys, ['title'])
      return current
    },
    snapshot: () => assert.fail('legacy read'),
  }
  assert.equal(liveProjection(projections, session, 'title'), values.title)
})

test('liveProjection rejects unusable cuts without reviving values from legacy readers', () => {
  for (const [reason, cut] of [
    ['cut error', { ...current, error: 'failed' }],
    ['stale cut', { ...current, asOfSeq: 6, meta: { title: { ...healthy, seq: 6 } } }],
    ['stale unit', { ...current, meta: { title: { ...healthy, seq: 6 } } }],
    ['stopped', { ...current, meta: { title: { ...healthy, error: true } } }],
    ['unregistered', { ...current, meta: { title: { ...healthy, registered: false } } }],
  ]) {
    const projections = { getProjections: () => cut, snapshot: () => ({ values }) }
    assert.equal(liveProjection(projections, session, 'title'), undefined, reason)
  }
})

test('liveProjection supports legacy snapshot and stateOf readers in that order', () => {
  const snapshot = (target, keys) => {
    assert.equal(target, session)
    assert.deepEqual(keys, ['title'])
    return { values }
  }
  const stateOf = (target, key) => {
    assert.equal(target, session)
    assert.equal(key, 'title')
    return 'legacy title'
  }
  assert.equal(liveProjection({ snapshot, stateOf }, session, 'title'), values.title)
  assert.equal(liveProjection({ stateOf }, session, 'title'), 'legacy title')
})

async function observe(getState) {
  const { signal } = new AbortController()
  let releases = 0
  const query = {
    async observeSession(id, options) {
      assert.equal(id, 'source')
      assert.equal(options.projectionMode, 'none')
      assert.equal(options.signal, signal)
      return { data: { getState }, [Symbol.dispose]() { releases++ } }
    },
  }
  try {
    return await observeRequestRoute(query, 'source', signal)
  } finally {
    assert.equal(releases, 1)
  }
}

const route = { provider: 'p', model: 'm' }
const header = { value: { config: { ...route, reasoningEffort: 'high', temperature: 0.5 } } }

test('observeRequestRoute selects only route fields from the healthy header', async () => {
  const result = await observe(key => {
    assert.equal(key, 'requestHeader')
    return header
  })
  assert.deepEqual(result, { ...route, reasoningEffort: 'high' })
})

test('observeRequestRoute omits empty reasoning effort', async () => {
  const empty = { value: { config: { ...route, reasoningEffort: '' } } }
  assert.deepEqual(await observe(key => key === 'requestHeader' ? empty : undefined), route)
})

test('missing or stopped headers fall back to healthy requestContext only', async () => {
  const fallback = { provider: 'backup', model: 'other' }
  for (const requestHeader of [undefined, { ...header, meta: { error: true } }]) {
    const states = { requestHeader, requestContext: { value: fallback } }
    assert.deepEqual(await observe(key => states[key]), fallback)
  }
  const stopped = { requestContext: { value: fallback, meta: { error: true } } }
  assert.equal(await observe(key => stopped[key]), undefined)
})

test('incomplete routes return undefined and still release the lease', async () => {
  for (const config of [{ model: 'm' }, { provider: 'p', model: '' }]) {
    assert.equal(await observe(() => ({ value: { config } })), undefined)
  }
})

test('getState failures propagate after releasing the lease', async () => {
  const error = new Error('state unavailable')
  await assert.rejects(observe(() => { throw error }), caught => caught === error)
})
