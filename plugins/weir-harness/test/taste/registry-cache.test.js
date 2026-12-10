import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const promptUrl = new URL('../../src/taste/injection/prompt.js', import.meta.url).href
// Exact public 2.7.3 prompt bytes; keep the test independent of the registry and Git tags.
const releasedPrompt = new URL('./fixtures/prompt-v2.7.3.js', import.meta.url)

async function preloadReleasedPrompt() {
  const hooks = registerHooks({
    load(url, context, next) {
      if (url !== promptUrl) return next(url, context)
      return { format: 'module', source: readFileSync(releasedPrompt), shortCircuit: true }
    },
  })
  try { return await import(promptUrl) }
  finally { hooks.deregister() }
}

test('the current Taste broker links and delivers a delta with the 2.7.3 prompt cached at its file URL', async t => {
  const retained = await preloadReleasedPrompt()
  assert.equal(typeof retained.renderTasteCard, 'function')
  assert.equal(Object.hasOwn(retained, 'renderTasteDelta'), false)
  assert.equal(Object.hasOwn(retained, 'selectTasteCardSnapshot'), false)
  assert.equal(await import(promptUrl), retained, 'the old module remains cached after normal loading resumes')

  const { apply } = await import('../../src/taste/broker-plugin.js')
  const home = mkdtempSync(join(tmpdir(), 'weir-taste-cache-'))
  let dispose
  t.after(async () => {
    await dispose?.()
    rmSync(home, { recursive: true, force: true })
  })
  const services = new Map([['profileContext', { home, name: 'test' }]])
  apply({
    get: name => services.get(name),
    reflect: { provide: (name, value) => services.set(name, value) },
    effect: factory => { dispose = factory() },
    emit() {},
  })
  const broker = services.get('weirTasteBroker')
  const session = { id: 'fresh', header: { cwd: home } }
  const context = { agent: { session } }
  const { entryId } = await broker.createEntry({ when: 'Choosing output', prefer: 'Short lists', over: 'Long lists', because: 'Less noise' })
  const baseline = broker.renderTier1(context)
  assert.match(baseline, /Prefer Short lists over Long lists/)
  assert.equal(broker.peekSessionTasteDelta(session), null)

  await broker.updateEntry({ entryId, patch: { prefer: 'A short paragraph' } })
  assert.equal(broker.renderTier1(context), baseline)
  const delta = broker.peekSessionTasteDelta(session)
  assert.match(delta?.text, /Added or updated preferences:\n- .*Prefer A short paragraph over Long lists/)
  broker.commitSessionTasteDelta(session, delta.nextDelivered)
  assert.equal(broker.peekSessionTasteDelta(session), null)
})
