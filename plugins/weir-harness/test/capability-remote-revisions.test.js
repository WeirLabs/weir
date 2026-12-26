import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'

const source = new URL('../src/', import.meta.url)
const legacy = '04c946e6205cf5ebe4652e64e47d1addaa9d78c7' // published v2.7.3
const remotePath = '/capabilities/capability-remote.js'
const gitOptions = { cwd: fileURLToPath(source), encoding: 'utf8' }
const legacyPath = pathname => `${legacy}:plugins/weir-harness/src${pathname}`

// Keep the released receiver and its bridge in their own ESM tree, just as
// they are when the bundle is updated in place. Do not reconstruct either.
async function releasedRemote() {
  const scheme = 'weir-released:'
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith(scheme)) return { url: specifier, shortCircuit: true }
      if (context.parentURL?.startsWith(scheme) && specifier.startsWith('.')) {
        return { url: new URL(specifier, context.parentURL).href, shortCircuit: true }
      }
      return next(specifier, context)
    },
    load(url, context, next) {
      if (!url.startsWith(scheme)) return next(url, context)
      const text = execFileSync('git', ['show', legacyPath(new URL(url).pathname)], gitOptions)
      return { format: 'module', source: text, shortCircuit: true }
    },
  })
  try { return await import(`${scheme}//v2.7.3${remotePath}`) }
  finally { hooks.deregister() }
}

const skip = !process.versions.electron || !process.env.DSH_INSTALL_DIR
  ? 'requires the installed DSH runtime with ELECTRON_RUN_AS_NODE=1 and DSH_INSTALL_DIR'
  : spawnSync('git', ['cat-file', '-e', legacyPath(remotePath)], gitOptions).status !== 0
    ? 'published v2.7.3 source is not present (e.g. a shallow checkout)'
    : false

function addFeed(remote, name) {
  return remote.feedCapabilityReadBridge({
    readPresetId: 'weir',
    provider: { status: () => ({}), list: async () => ({ candidates: [{ name, selected: true }], complete: true }) },
  })
}

test('an idle update restores fresh capability reads after the released definition withdraws', { skip }, async t => {
  const packages = new URL('../', pathToFileURL(`${process.env.DSH_INSTALL_DIR}/`))
  const load = name => import(new URL(`${name}/lib/index.js`, packages).href)
  const { Context } = await load('cordis')
  const { TypertRegistry } = await load('dsh-typert-registry')
  const { TypertGatewayService } = await load('dsh-api-gateway')
  const ctx = new Context()
  await ctx.plugin(TypertRegistry)
  ctx.reflect.provide('remoteAccess', { decide: () => ({ kind: 'deny', reason: 'test-denial' }) })
  await ctx.plugin(TypertGatewayService)
  let sessionId = 'old'
  ctx.reflect.provide('sessionQuery', {
    async observeSession(id) {
      assert.equal(id, sessionId)
      return { header: { id }, projections: { values: { agentPreset: 'weir' } }, events: [], [Symbol.dispose]() {} }
    },
  })
  const signal = new AbortController().signal
  const peer = { principal: { kind: 'owner' }, interactions: 'none', signal }
  const receipt = () => ctx.get('typertGateway').dispatchRpc('weirCapabilities/receipt', { args: { sessionId } }, signal, peer)
  const mount = async (remote, scope = ctx) => {
    const fiber = scope.plugin(remote)
    t.after(() => fiber.dispose())
    await fiber
    return fiber
  }

  const published = await releasedRemote()
  const current = await import('../src/capabilities/capability-remote.js')
  // RC5 no longer exposes ctx.root. Supply the real root only to the
  // released plugin to reproduce its already-installed, root-owned receiver.
  const old = await mount(published, ctx.extend({ root: ctx }))
  const rootReceiver = ctx.get(published.CAPABILITY_READ_SERVICE_KEY)
  const releaseOld = addFeed(published, 'published')
  try {
    const before = await receipt()
    assert.deepEqual(before.value?.effective.skills, ['published'], JSON.stringify(before))
  } finally { releaseOld() }

  await mount(current)
  t.after(addFeed(current, 'current'))
  sessionId = 'fresh'
  const stale = await receipt()
  assert.match(stale.error?.message, /no feed for preset weir/)
  await old.dispose()
  assert.strictEqual(ctx.get(published.CAPABILITY_READ_SERVICE_KEY), rootReceiver)
  const after = await receipt()
  assert.deepEqual(after.value?.effective.skills, ['current'], JSON.stringify(after))
})
