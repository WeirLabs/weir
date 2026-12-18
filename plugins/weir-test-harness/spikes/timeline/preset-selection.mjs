// WEIR_IT_NODE="$DSH_NODE_EXECUTABLE" WEIR_IT_DSH="$DSH_INSTALL_DIR/lib/bin.js" node plugins/weir-test-harness/spikes/timeline/preset-selection.mjs
import assert from 'node:assert/strict'
import test from 'node:test'
import { boot } from './boot.mjs'

const timeline = ['timeline_pull', 'timeline_read', 'timeline_reply', 'timeline_tasks', 'timeline_tree']
const calls = ['timeline_tree', 'timeline_tasks', 'timeline_tasks', 'timeline_read', 'timeline_pull']
const cases = [
  ['weir'], ['weir-creative'], ['plain'],
  ['weir', 'weir-creative'], ['weir-creative', 'weir'], ['weir', 'plain'],
]

for (const [source, select] of cases) {
  test(select ? `${source} → ${select} before first turn` : `direct ${source}`, t => {
    const target = select ?? source
    const { root, row } = boot(source, 'selection', { select })
    const { selection, selected, composed, versions, results, requests, final } = row
    const saved = final.values.timeline
    t.diagnostic(`${root}/trace.json`)
    t.diagnostic(JSON.stringify({ selection, selected, composed, versions, tools: requests[0]?.tools,
      calls: results.map(r => [r.name, r.error ? r.failure : 'ok']), activeTree: saved.activeTreeId }))

    for (const name of ['@deepseek-ai/dsh', '@deepseek-ai/dsh-timeline']) {
      assert.equal(versions.find(v => v.name === name)?.version, '0.3.0-rc.4')
    }
    assert.ok(row.started.includes('@deepseek-ai/dsh-timeline'))
    assert.ok(row.started.includes('weir-harness'))
    assert.equal(selection.composed, source)
    assert.equal(selection.selected, source)
    assert.equal(selection.committed, select)
    assert.equal(selected, target)
    assert.equal(composed, target)
    assert.deepEqual(row.turns, ['completed'])
    assert.equal(requests.length, calls.length + 1)
    const tools = target === 'plain' ? timeline : ['stop_continuation', ...timeline]
    for (const request of requests) {
      assert.deepEqual(request.tools, tools)
      assert.deepEqual(request.scoped, tools)
    }
    assert.deepEqual(results.map(r => [r.id, r.name, r.error]), calls.map((name, i) => [`fixture-${i}`, name, false]))

    const [start, active, done, read, pull] = results
    const id = JSON.parse(start.value.content).activeTree
    assert.ok(id)
    assert.equal(active.value.receipt.tasks[0].status, 'active')
    assert.equal(done.value.receipt.tasks[0].status, 'done')
    assert.equal(saved.activeTreeId, id)
    assert.equal(saved.trees.length, 1)
    for (const tree of [JSON.parse(read.value.content).tree, saved.trees[0]]) {
      assert.equal(tree.id, id)
      assert.equal(tree.title, 'Fixture goal')
      assert.deepEqual(tree.tasks.map(task => [task.id, task.status, task.note]), [['a', 'done', 'Verified']])
    }
    assert.equal(JSON.parse(pull.value.content).tree.progress.status, 'done')
  })
}
