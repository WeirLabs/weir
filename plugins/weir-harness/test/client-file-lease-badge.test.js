import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientChunk } from './helpers/load-client-chunk.js'

let expanded = false
const react = { useState: () => [expanded, value => { expanded = value }], useMemo: make => make(), useSyncExternalStore: (_, get) => get() }
const jsx = (type, props) => ({ type, ...props })
const { exports: lease } = await loadClientChunk('lib/client.file-lease-badge.js', id => id === 'react' ? react : { jsx, jsxs: jsx })
const t = (key, args) => lease.dictionaries.zh[key].replace('{n}', args?.n)
const flush = () => new Promise(resolve => setImmediate(resolve))
const render = (state, options = {}) => lease.FileLeaseRow({ t, ui: { SessionRow: 'row' }, reader: { get: () => state }, live: true, cwd: '/a', sessionId: 's', ...options }).children
const file = path => ({ path, pathFull: `/a/${path}` })

test('inline lease row distinguishes loading, empty, degraded, stale and exact project ownership', () => {
  expanded = true
  const view = { mine: [], others: [], arbiter: 'ok' }
  assert.match(render()[0].label, /加载/)
  assert.equal(render({ view })[0].label, '编辑锁')
  assert.match(JSON.stringify(render({ view })), /暂无文件占用/)
  assert.match(render({ view, failed: true })[0].label, /过期/)
  assert.match(render({ failed: true })[0].label, /未知/)
  view.arbiter = 'degraded'
  assert.match(render({ view })[0].label, /保护暂不可用/)
  assert.doesNotMatch(JSON.stringify(render({ view })), /暂无文件占用/)
  view.arbiter = 'ok'
  view.others.push({ ...file('lib/x'), holder: { label: 'worker' } }, { path: 'secret', pathFull: '/ab/secret' }, file('../outside'))
  const text = options => JSON.stringify(render({ view }, options))
  assert.match(text(), /lib\/x · worker/)
  assert.doesNotMatch(text(), /secret|outside|你正在编辑/)
  for (const options of [{ live: false }, { cwd: undefined }, { cwd: '/' }]) assert.doesNotMatch(text(options), /worker|secret/)
  view.mine = [{ ...file('src/y'), holdUntil: Date.now() + 119000 }, file('readme'), file('tests')]
  assert.match(text(), /本会话持有 3 个文件.*保留 2 分钟/)
  for (const row of render({ view })[1].children) {
    assert.equal(row.type, 'div'); assert.equal(row.onClick, undefined)
  }
})

test('withheld leases are unknown, not empty, until live project scope is verified', () => {
  expanded = true
  const empty = { mine: [], others: [], arbiter: 'ok' }
  for (const options of [{ live: false }, { live: undefined }, { cwd: undefined }]) {
    const confirmed = render({ view: empty }, options)
    assert.equal(confirmed[0].label, '编辑锁')
    assert.match(JSON.stringify(confirmed[1]), /暂无文件占用/)
    for (const key of ['mine', 'others']) {
      const row = render({ view: { ...empty, [key]: [file('private')] } }, options)
      assert.doesNotMatch(JSON.stringify(row), /private|暂无文件占用/)
      assert.match(row[0].label, /未知/)
      assert.match(JSON.stringify(row[1]), /未知/)
    }
  }
})
test('reopening refreshes without polling and old generations cannot overwrite a remount', async ctx => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = [], document = new EventTarget()
  const reader = lease.createLeaseReader({ document, fetchView: (id, signal) => new Promise(resolve => pending.push({ resolve, signal })) })
  const off = reader.subscribe('s', () => {})
  off(); const stop = reader.subscribe('s', () => {})
  assert.equal(pending[0].signal.aborted, true)
  const fresh = { mine: [], others: [], arbiter: 'ok' }
  pending[1].resolve(fresh); pending[0].resolve({ ...fresh, mine: [file('late')] }); await flush()
  assert.equal(reader.get('s').view, fresh)
  ctx.mock.timers.tick(60000); assert.equal(pending.length, 2)
  expanded = false
  render(null, { reader })[0].action(); assert.equal(pending.length, 3)
  render(null, { reader })[0].action(); assert.equal(pending.length, 3)
  stop(); assert.equal(reader.get('s'), undefined)
})

test('a cold or stale panel cannot seed lease claims for a later live scope', () => {
  const calls = []
  const reader = { get: () => undefined, refresh: id => calls.push(id) }
  expanded = false
  const cold = render(null, { reader, live: false })
  cold[0].action()
  assert.deepEqual(calls, [])
  assert.match(cold[0].label, /未知/)
  const live = render(null, { reader })
  assert.match(live[0].label, /加载/)
})
