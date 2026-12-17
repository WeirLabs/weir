import assert from 'node:assert/strict'
import { mkdtempDisposableSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { TasteBroker } from '../../src/taste/broker.js'
import { createTasteTools } from '../../src/taste/injection/tools.js'

test('Taste fields distinguish replacement, merging and filtered listing', () => {
  const [recall, remember] = createTasteTools(() => null)
  const { categories, exceptions } = remember.parameters.properties
  assert.match(categories.description, /general.*keep.*\[\].*clear/i)
  assert.match(exceptions.description, /merge.*\[\].*keep/i)
  assert.match(recall.parameters.properties.query.description, /empty.*filter/i)
})

test('one matching workspace preference retains exceptions even when categories clear', async t => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'weir-taste-args-'))
  const broker = new TasteBroker({ profileContext: { home: temp.path, name: 'test' }, config: () => ({ tasteLearningEnabled: true }) })
  t.after(async () => { await broker.close(); temp.remove() })
  const [recall, remember] = createTasteTools(() => broker)
  const session = id => {
    const cwd = join(temp.path, id)
    mkdirSync(cwd)
    return { agent: { session: { id, header: { cwd, delegationDepth: 0 } } } }
  }
  const root = session('root'), other = session('other')
  const tuple = { when: 'Testing', prefer: 'Small fixtures', over: 'Large fixtures', because: 'Fast feedback', scope: 'workspace' }
  const list = async (exec, filters = {}) => (await recall.execute({ query: '', scope: 'workspace', ...filters }, exec)).entries
  let id
  for (const [patch, categories, exceptions] of [
    [{ exceptions: ['CI'] }, ['general'], ['CI']],
    [{ categories: ['coding'], exceptions: ['CI', 'Load tests'] }, ['coding'], ['CI', 'Load tests']],
    [{}, ['coding'], ['CI', 'Load tests']],
    [{ categories: [], exceptions: [] }, [], ['CI', 'Load tests']],
  ]) {
    const { entryId } = await remember.execute(Object.freeze({ ...tuple, ...patch }), root)
    id ??= entryId
    assert.equal(entryId, id)
    const entries = await list(root)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].entryId, id)
    assert.deepEqual(entries[0].categories, categories)
    assert.deepEqual(entries[0].exceptions, exceptions)
    assert.equal((await list(root, { category: 'coding' })).length, categories.includes('coding') ? 1 : 0)
  }
  assert.deepEqual(await list(other), [])
  assert.deepEqual(await list({ agent: { session: { id: 'unbound', header: {} } } }), [])
})
