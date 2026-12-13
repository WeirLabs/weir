import test from 'node:test'
import assert from 'node:assert/strict'
import { apply as applyModes } from '../../src/modes/index.js'
import { apply as applyHashline } from '../../src/hashline-edit/index.js'
import { apply as applyLsp } from '../../src/lsp/index.js'

async function setup(t) {
  const services = new Map(), commands = new Map(), listeners = new Map(), effects = []
  let projection, state, changed, guard
  const scoped = new Map(), includes = new Set(), masked = new Set()
  const inherited = new Map(['write', 'edit'].map(name => [name, { name }]))
  const agent = { id: 'root', session: {}, ctx: { tools: {
    ...registry(scoped, includes),
    getAll: () => [...inherited.values(), ...[...includes].flatMap(src => src.getAll(agent))],
    restrict({ deny }) {
      for (const name of deny) masked.add(name)
      return () => { for (const name of deny) masked.delete(name) }
    },
    guard(fn) { guard = fn; return () => { guard = undefined } },
  } } }
  function registry(entries, includeSet) {
    return {
      register(definition, options) {
        entries.set(definition.name, { definition, options })
        return () => entries.delete(definition.name)
      },
      include(source) {
        includeSet.add(source)
        return () => includeSet.delete(source)
      },
    }
  }
  const ctx = {
    get: key => services.get(key),
    reflect: { provide: (key, service) => services.set(key, service) },
    agents: { turnBoundaryOf: () => ({ openTurnStartSeq: null }) },
    commands: { register(command) { commands.set(command.name, command); return () => commands.delete(command.name) } },
    sessionProjections: {
      register(spec) { projection = spec; state = spec.init(); return { stateOf: () => state } },
      onChanged(fn) { changed = fn },
    },
    systemPrompt: { section() {}, variable() {} },
    on(event, fn) { listeners.set(event, [...listeners.get(event) ?? [], fn]) },
    effect(fn) { effects.push(fn()) },
    tools: {
      ...registry(new Map(), new Set()),
      get: (name, scope) => {
        for (const src of includes) {
          const hit = src.get(name, scope ?? agent)
          if (hit) return hit
        }
        return scoped.get(name)?.definition ?? (masked.has(name) ? undefined : inherited.get(name))
      },
    },
    fs: {},
  }
  await applyModes(ctx)
  applyHashline(ctx, { hideStockEdit: true })
  services.set('commands', ctx.commands)
  effects.push(applyLsp(ctx, { enabled: true }))
  t.after(() => effects.reverse().forEach(dispose => dispose()))
  for (const fn of listeners.get('agent/created')) fn({ agent })
  const emit = (type, data) => {
    state = projection.apply(state, { type, data })
    changed(agent.session, projection.key)
  }
  const command = async (name, rawInput) => {
    const commandId = `${name}-${rawInput}`
    emit('command/run', { commandId, name, args: rawInput })
    const result = await commands.get(name).handler({ agent, rawInput })
    assert.equal(result.kind, 'success', result.text)
    emit('command/done', { commandId, ...result })
  }
  const visible = name => {
    for (const src of includes) if (src.get(name, agent)) return true
    return scoped.has(name) && (scoped.get(name).options?.when?.({ agent }) ?? true)
  }
  const denied = name => guard?.({ agent, name }) !== undefined
  return { agent, command, visible, denied, modes: services.get('weirModes') }
}

test('Review hides and guards the managed writer until /mode off', async t => {
  const { agent, command, visible, denied, modes } = await setup(t)
  assert.equal(visible('write'), true)
  await command('mode', 'review')
  assert.equal(modes.toolAllowedFor(agent, 'write'), false)
  assert.equal(denied('write'), true)
  assert.equal(visible('write'), false)
  await command('mode', 'off')
  assert.equal(modes.toolAllowedFor(agent, 'write'), true)
  assert.equal(denied('write'), false)
  assert.equal(visible('write'), true)
})

test('Review hides and guards LSP rename without disabling LSP reads', async t => {
  const { command, visible, denied } = await setup(t)
  await command('lsp', 'on')
  assert.equal(visible('lsp_rename'), true)
  await command('mode', 'review')
  assert.equal(denied('lsp_rename'), true)
  assert.equal(visible('lsp_rename'), false)
  assert.equal(visible('lsp_definition'), true)
  await command('mode', 'off')
  assert.equal(denied('lsp_rename'), false)
  assert.equal(visible('lsp_rename'), true)
})
