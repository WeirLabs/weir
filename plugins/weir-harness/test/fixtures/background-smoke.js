import { writeFileSync } from 'node:fs'
import { channel } from 'node:diagnostics_channel'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

async function smoke() {
  const manifest = createRequire(join(process.env.DSH_PROFILE_DIR, 'package.json')).resolve('weir-harness/package.json')
  const { createBackground } = await import(new URL('src/background/index.js', pathToFileURL(manifest)))
  const children = []
  channel('child_process').subscribe(({ process }) => children.push(process))
  const host = createBackground({ profileContext: { home: process.env.DSH_HOME, name: 'weir-bg' } })
  assert.deepEqual(await host.run('sqliteReady'), { ok: true, value: true })
  if (process.env.WEIR_BG_DROP) {
    // Parent exits while a non-cooperative CPU operation is in progress.
    const input = { text: 'a'.repeat(60) + '!', matchers: ['^(a+)+$'], suppressedMatchers: [] }
    const task = host.run('intentMatch', input)
    await new Promise(resolve => setTimeout(resolve, 180))
    assert.equal(children.length, 2)
    void task
  }
  const [child] = children
  assert.ok(child?.pid)
  assert.equal(child.spawnargs.some(arg => arg.includes(process.env.DSH_HOME + '/weir/')), false)
  if (!process.env.WEIR_BG_DROP) await host.close()
  writeFileSync(process.env.WEIR_BG_MARKER, JSON.stringify({ node: process.versions.node, pids: children.map(c => c.pid) }))
  if (process.env.WEIR_BG_DROP) process.exit(0)
}

export const name = 'weir-bg-probe'
export const apply = smoke
if (process.env.WEIR_BG_DIRECT) await smoke()
