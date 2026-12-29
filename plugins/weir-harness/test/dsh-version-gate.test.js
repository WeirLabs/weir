import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import manifest from '../package.json' with { type: 'json' }

const range = '>=0.4.0-rc.1 <0.5.0-0'
const peer = '@deepseek-ai/dsh'

test('both DSH declarations pin the same 0.4 candidate range', () => {
  assert.equal(manifest.engines.dsh, range)
  assert.equal(manifest.peerDependencies[peer], range)
})

// Point at the target's dsh-app-boot/lib/index.js; never resolve a local DSH install.
const boot = process.env.WEIR_TEST_DSH_APP_BOOT
test('DSH checks the 0.4 boundaries via engines and peer fallback', {
  skip: !boot && 'requires WEIR_TEST_DSH_APP_BOOT from the target runtime',
}, async () => {
  const { evaluatePluginCompatibility, pluginCompatibilityWarning } = await import(pathToFileURL(boot).href)
  const { engines, ...peerOnly } = manifest
  const accepted = ['0.4.0-rc.1', '0.4.0', '0.4.1-alpha.1']
  const rejected = [
    '0.2.1', '0.2.2-rc.5', '0.2.3-alpha.4',
    '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.5', '0.3.0',
    '0.4.0-alpha.1', '0.4.0-rc.0',
    '0.5.0-0', '0.5.0-alpha.1', '0.5.0-rc.1', '0.5.0',
  ]
  for (const [field, pkg] of [['engines.dsh', manifest], [peer, peerOnly]]) {
    for (const version of accepted) {
      assert.equal(evaluatePluginCompatibility(pkg, {}, version), undefined, `${field}: ${version}`)
    }
    for (const version of rejected) {
      const issue = evaluatePluginCompatibility(pkg, {}, version)
      assert.deepEqual(issue?.requirements, { [field]: range }, `${field}: ${version}`)
      assert.equal(issue.exempted, false)
      assert.ok(pluginCompatibilityWarning(issue).includes(range))
    }
  }
})
