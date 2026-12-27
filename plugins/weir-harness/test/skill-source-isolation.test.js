import { test } from 'node:test'
import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { discoverSkillInventory, resolveSkillRoots } from '../src/capabilities/skill-inventory.js'
import { createSkillSelectionProvider } from '../src/capabilities/skill-selection-provider.js'

test('a stuck directory cannot consume the whole discovery window; a shared load survives one cancellation', { skip: process.platform === 'win32', timeout: 11000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'scan-'))
  const dirs = ['a', 'b'].map(name => join(home, name))
  for (const [i, dir] of dirs.entries()) {
    await mkdir(dir)
    await writeFile(join(dir, 'ok.md'), `---\nname: test-${i}\ndescription: Example\n---\nBody`)
  }
  const launches = channel('child_process')
  const workers = []
  const track = ({ process: child }) => child.once('spawn', () => {
    if (child.spawnargs.some(arg => arg.endsWith('skill-source-entry.js'))) workers.push(child)
  })
  launches.subscribe(track)
  t.after(() => launches.unsubscribe(track))
  const roots = await resolveSkillRoots({ includeDefaultRoots: false, customSkillDirs: dirs })
  const scan = () => discoverSkillInventory({ roots, machineId: 'test' })
  const blocked = workers[0]
  assert.ok(blocked.kill('SIGSTOP'))
  const partial = await scan()
  assert.equal(partial.complete, false)
  assert.deepEqual(partial.candidates.map(c => c.name), ['test-1'])
  const snapshot = await scan()
  assert.equal(snapshot.complete, true)
  assert.equal(blocked.signalCode, 'SIGKILL')
  const [chosen] = snapshot.candidates
  const provider = createSkillSelectionProvider({ control: { invalidate() {} }, readSelection: async () => [chosen.identity], inventory: async () => snapshot })
  const [row] = (await provider.list()).candidates
  const live = workers.at(-1)
  assert.ok(live.kill('SIGSTOP'))
  try {
    const first = new AbortController()
    const cancelled = provider.get(row, { signal: first.signal })
    const other = provider.get(row)
    await new Promise(resolve => setImmediate(resolve))
    first.abort()
    assert.equal(await cancelled, undefined)
    assert.equal(workers.length, 2)
    live.kill('SIGCONT')
    assert.equal((await other).content, 'Body')
  } finally { live.kill('SIGCONT'); provider.dispose() }
})
