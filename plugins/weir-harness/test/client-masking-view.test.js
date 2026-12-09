import assert from 'node:assert/strict'
import test from 'node:test'
import { loadClientChunk } from './helpers/load-client-chunk.js'

const jsx = (type, props, key) => ({ type, props, key })
let expanded = false
const requireStub = name => {
  if (name === 'react') return { useState: () => [expanded, value => { expanded = value }], useId: () => 'masking-body' }
  if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx }
  throw new Error(`unexpected require ${name}`)
}
const { exports: model } = await loadClientChunk('lib/client.masking-model.js')
const { exports: view } = await loadClientChunk('lib/client.masking-view.js', requireStub)
const ui = { WeirIcon: () => null }
const read = { seq: 81, originalSeq: 37, toolName: 'read', targetPath: '/repo/src/file.js', originalCharCount: 7800, reclaimedTokens: 1900, supersededByEdit: true }
const grep = { seq: 83, originalSeq: 49, toolName: 'grep', targetPath: '/repo/src', originalCharCount: 4100, reclaimedTokens: 1000, supersededByEdit: false }
const batches = [{ firstItemSeq: 81, items: [read, grep], totalReclaimedTokens: 2900 }]
const props = { model, ui, t: key => key, cwd: '/repo', useProjection: key => {
  assert.equal(key, 'weirContextTracker')
  return { batches, rereadSeqs: [37] }
} }

function collect(node, predicate) {
  if (Array.isArray(node)) return node.flatMap(child => collect(child, predicate))
  if (!node || typeof node !== 'object') return []
  return [...(predicate(node) ? [node] : []), ...collect(node.props?.children, predicate)]
}
const textOf = node => Array.isArray(node) ? node.map(textOf).join(' ') : typeof node === 'string' ? node : textOfChildren(node)
const textOfChildren = node => node?.props ? textOf(node.props.children) : ''

test('the batch head discloses item details and the second timeline node renders nothing', () => {
  expanded = false
  const opened = []
  const render = seq => view.WeirMaskingTimelineRow({ ...props, node: { data: { seq } }, openFile: path => opened.push(path) })
  const collapsed = render(81)
  assert.match(textOf(collapsed), /2 outputs masked.*~2\.9k tokens reclaimed/)
  assert.doesNotMatch(textOf(collapsed), /#37|#49/)
  const trigger = collect(collapsed, node => node.type === 'button')[0]
  assert.equal(trigger.props['aria-expanded'], false)
  trigger.props.onClick()
  const open = render(81)
  const text = textOf(open)
  for (const detail of ['#37', '#49', 'read', 'grep', '7,800 original chars', '~1.9k tokens reclaimed', 'Superseded by edit', 'Reread']) assert.ok(text.includes(detail), detail)
  const pathButtons = collect(open, node => node.type === 'button' && node.props.className === 'weir-masking-path')
  assert.equal(pathButtons.length, 1, 'a grep directory is not a file target')
  assert.equal(textOf(pathButtons[0]), 'src/file.js')
  pathButtons[0].props.onClick()
  assert.deepEqual(opened, ['/repo/src/file.js'])
  assert.equal(render(83), null)
})

test('native reread toolview exposes metadata and restores text only on expansion', () => {
  let toggled = false
  const call = { argsRaw: '{"seq":37}' }
  const content = [{ type: 'text', text: 'a🌒z' }]
  const render = (open, isError = false) => view.WeirRereadObservationToolView({
    ...props, phase: 'result', block: { kind: 'result', call, content, isError },
    useDisclosure: () => ({ expanded: open, toggle: () => { toggled = true } }),
  })
  const collapsed = render(false)
  assert.match(textOf(collapsed), /Reread observation.*#37.*read.*src\/file\.js.*3 chars restored/)
  assert.doesNotMatch(textOf(collapsed), /a🌒z|"seq"/)
  collect(collapsed, node => node.type === 'button')[0].props.onClick()
  assert.equal(toggled, true)
  assert.equal(textOf(collect(render(true), node => node.type === 'pre')[0]), 'a🌒z')
  assert.match(textOf(render(true, true)), /Readback failed.*a🌒z/)
  assert.doesNotMatch(textOf(render(true, true)), /chars restored/)
})
