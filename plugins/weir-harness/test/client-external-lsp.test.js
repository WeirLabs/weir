import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientChunk } from './helpers/load-client-chunk.js'

const flush = () => new Promise(resolve => setImmediate(resolve))
async function field(channel) {
  const hooks = []
  let index
  const react = {
    Component: class {},
    useState(value) {
      const i = index++
      return hooks[i] ??= [value, next => { hooks[i][0] = typeof next === 'function' ? next(hooks[i][0]) : next }]
    },
    useEffect(fn) { hooks[index++] ??= { cleanup: fn() } },
    useRef(initial) { return hooks[index++] ??= { current: initial } },
  }
  const jsx = (type, props) => ({ type, ...props })
  const { exports: panel } = await loadClientChunk('lib/client.lsp-panel.js', name => name === 'react' ? react : { jsx, jsxs: jsx })
  const { exports: model } = await loadClientChunk('lib/client.lsp-model.js')
  const nodes = () => {
    index = 0
    const walk = node => node && typeof node === 'object' ? [node, ...[node.children].flat().flatMap(walk)] : []
    return walk(panel.LspManagerField({ t: key => key, model, channel, edit() {}, serversText: '{}' }))
  }
  const find = key => nodes().find(n => n.children === key || n.placeholder === key)
  find('chainEdit').onClick()
  return { nodes, find, dispose: () => hooks.forEach(h => h.cleanup?.()) }
}

test('slow status leaves a stable editable form, retry and close invalidate older reads', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const reads = []
  const { find, dispose } = await field((_, body, options) => new Promise(resolve => reads.push({ resolve, options })))
  assert.equal(find('lspManagerLoading').role, 'status')
  find('lspManagerFamily').onChange({ target: { value: 'zig' } })
  t.mock.timers.tick(60000)
  await flush()
  assert.equal(reads[0].options.signal.aborted, true)
  assert.equal(find('lspManagerRetry').type, 'button')
  find('lspManagerRetry').onClick()
  find('chainCancel').onClick()
  find('chainEdit').onClick()
  assert.equal(reads[1].options.signal.aborted, true)
  reads[2].resolve({ ok: true, value: { servers: [] } })
  await flush()
  reads[1].resolve({ ok: false })
  await flush()
  assert.ok(find('lspManagerEmpty'))
  assert.equal(find('lspManagerFamily').value, 'zig')
  dispose()
})

test('lost install receipt allows status verification, never a second dispatch on reopen', async () => {
  let writes = 0
  const { find, nodes, dispose } = await field(async path => {
    if (path.endsWith('/install')) { writes++; throw Error('transport') }
    return { ok: true, value: { servers: [{ family: 'lua', installed: false, installCommand: 'brew install lua' }] } }
  })
  await flush()
  find('lspManagerInstall').onClick()
  const confirm = find('lspManagerConfirmInstall')
  confirm.onClick()
  confirm.onClick()
  await flush()
  assert.equal(writes, 1)
  find('chainCancel').onClick()
  find('chainEdit').onClick()
  await flush()
  assert.ok(nodes().some(n => n.role === 'alert' && JSON.stringify(n).includes('lspManagerUnknown')))
  assert.ok(nodes().some(n => n.style?.flexWrap === 'wrap' && n.style?.overflowWrap === 'anywhere'))
  find('lspManagerVerify').onClick()
  await flush()
  assert.equal(writes, 1)
  dispose()
})
