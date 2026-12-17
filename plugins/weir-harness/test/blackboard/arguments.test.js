import assert from 'node:assert/strict'
import test from 'node:test'
import { createBlackboardPlugin } from '../../src/blackboard/index.js'
import { createBlackboardKernel } from '../../src/blackboard/kernel.js'

function mount(t) {
  const tools = new Map()
  const exec = { agent: { id: 'root', session: { header: {} } } }
  const dispose = createBlackboardPlugin({ kernel: createBlackboardKernel })({
    tools: { register(def) { tools.set(def.name, def) }, include() { return () => {} } },
    systemPrompt: { section() {}, variable() {} }, reflect: { provide() {} }, on() {},
  })
  t.after(dispose)
  return { tools, call: (verb, args) => tools.get(`blackboard_${verb}`).execute(Object.freeze(args), exec) }
}

const entry = { key: 'a', entryType: 'map', summary: 'original', content: '  evidence  ' }

test('read checks the entire batch before counting; valid unknown keys stay missing', async t => {
  const { call } = mount(t)
  await call('write', entry)
  await assert.rejects(call('read', { keys: Object.freeze(['a', ' ']) }))
  assert.equal((await call('list', {})).entries[0].readCount, 0)
  await assert.rejects(call('read', { keys: [] }), /non-empty array/)
  await assert.rejects(call('read', { keys: ['a', '!PRIVATE', null] }), error => {
    assert.match(error.message, /BLACKBOARD_READ_INVALID_ARGUMENTS.*keys\[1\].*keys\[2\].*160.*No read counts/)
    assert.doesNotMatch(error.message, /PRIVATE/)
    return true
  })
  assert.deepEqual((await call('read', { keys: ['unknown'] })).missing, ['unknown'])
  assert.equal((await call('list', {})).entries[0].readCount, 0)
  await call('read', { keys: ['a'] })
  assert.equal((await call('list', {})).entries[0].readCount, 1)
})

test('rejected writes preserve content, links and authority through correction', async t => {
  const { call } = mount(t)
  await call('write', { ...entry, key: 'old', entryType: 'why' })
  await call('write', { ...entry, supersedes: ['old'] })
  const key = { key: 'a' }
  await call('apply', key)
  const summary = '😀'.repeat(250)
  for (const [patch, path] of [
    [{ summary: ` ${summary}x ` }, /summary.*500.*UTF-16.*trim/],
    [{ summary: ' ', content: '\n' }, /summary.*content/],
    [{ content: ' ' }, /content.*non-blank/],
    [{ entryType: 'PRIVATE' }, /entryType/],
    [{ supersedes: ['old', 'PRIVATE!'] }, /supersedes\[1\]/],
    [{ supersedes: ['PRIVATE'] }, /supersedes\[0\]/],
  ]) {
    await assert.rejects(call('write', { ...entry, summary: 'PRIVATE', content: 'PRIVATE', ...patch }), error => {
      assert.match(error.message, /BLACKBOARD_WRITE_INVALID_ARGUMENTS.*No .*token.*consumed/)
      assert.match(error.message, path)
      assert.doesNotMatch(error.message, /PRIVATE/)
      return true
    })
  }
  const read = async () => (await call('read', { keys: ['a'] })).found[0]
  const before = await read()
  assert.equal(before.summary, entry.summary)
  assert.equal(before.content, entry.content)
  assert.deepEqual(before.supersedes, ['old'])
  await call('write', { ...entry, summary: ` ${summary} ` })
  const after = await read()
  assert.equal(after.summary, summary)
  assert.deepEqual(after.supersedes, ['old'])
  await call('apply', key)
  await call('write', { ...entry, supersedes: [] })
  assert.deepEqual((await read()).supersedes ?? [], [])
  const { entries } = await call('list', { query: '', entryType: 'why' })
  assert.deepEqual(entries.map(row => row.key), ['old'])
  assert.equal(entries[0].summary, entry.summary)
})

test('key declarations and tool refusals agree on exact ASCII syntax', async t => {
  const { tools, call } = mount(t)
  const fields = verb => tools.get(`blackboard_${verb}`).parameters.properties
  const write = fields('write')
  assert.equal(fields('read').keys.minItems, 1)
  assert.match(write.summary.description, /500.*UTF-16.*trim/)
  assert.equal(write.summary.maxLength, undefined)
  assert.match(write.content.description, /non-blank/)
  assert.match(write.supersedes.description, /ASCII.*160/)
  for (const schema of [write.key, fields('apply').key, fields('delete').key, fields('read').keys.items]) {
    const pattern = new RegExp(schema.pattern)
    assert.match('1A._-/'.padEnd(160, 'z'), pattern)
    for (const key of ['_first', 'a'.repeat(161), 'a b', 'ñ', '']) assert.doesNotMatch(key, pattern)
  }
  for (const verb of ['apply', 'delete', 'read', 'list', 'write']) {
    await assert.rejects(call(verb, null), new RegExp(`BLACKBOARD_${verb.toUpperCase()}_INVALID_ARGUMENTS.*object`))
  }
  for (const verb of ['apply', 'delete', 'write']) {
    await assert.rejects(call(verb, { ...entry, key: '!PRIVATE' }), error => {
      assert.match(error.message, new RegExp(`BLACKBOARD_${verb.toUpperCase()}_INVALID_ARGUMENTS.*key.*160`))
      assert.doesNotMatch(error.message, /PRIVATE|mark_promoted/)
      return true
    })
  }
  await assert.rejects(call('list', { query: null }), /query.*string/)
  await assert.rejects(call('read', { keys: Array(10).fill('!') }), /keys\[3\] \(more omitted\)/)
})
