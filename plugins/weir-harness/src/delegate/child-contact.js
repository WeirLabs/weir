import { limited } from '../process/deadline.js'
import { latestCommittedTurn } from '../shared/terminal-evidence.js'
import { ChildResumeError } from './child-resume-error.js'

const readers = { active: 0, max: 32 }
const read = (signal, work) => limited(readers, performance.now() + 1000, signal, work)
const identity = value => value?.[Symbol.for('cordis.original')] ?? value
const foreign = preset => Boolean(preset && preset !== 'weir' && preset !== 'weir-creative')

export function presetFor(ctx, agent) {
  const registry = ctx.get('agentPresets')
  const values = [agent.session.header.agentPreset, registry?.presetForSession?.(agent.session), registry?.composedPreset?.(agent.ctx)].filter(Boolean)
  if (new Set(values).size > 1) throw new Error('Conflicting preset identities')
  return values[0]
}

// A directory row alone (or a pair of prepared files) does not prove a run.
// Acquire AND dispose inside the bounded work so even a late lease is released.
export async function verifyRun(ctx, parent, receipt, live, signal, purpose) {
  const { childId: id, label } = receipt
  const session = live?.session, header = session?.header
  const preset = presetFor(ctx, parent)
  const directory = async () => {
    const rows = await read(signal, () => ctx.subagents.listDescendants(parent.id))
    if (!Array.isArray(rows) || rows.length > 4096) throw new Error('Child directory unavailable')
    const matches = rows.filter(row => row?.id === id)
    const row = matches[0]
    if (matches.length !== 1 || row.kind !== 'child' || row.parentId !== parent.id || row.depth !== 1 ||
        row.mode !== 'continuable' || (row.label ?? '') !== label ||
        !(live ? ['running', 'inactive'].includes(row.activity) : row.activity === 'inactive')) {
      throw new Error('Unverified direct child')
    }
    return row.name
  }
  const name = await directory()
  function verifyHeader(h) {
    if (h?.id !== id || h.parentSession !== parent.id || h.delegationDepth !== 1 || h.origin !== 'subagent' ||
        h.cwd !== parent.session.header.cwd || (h.agentPreset ?? undefined) !== preset) throw new Error('Child session mismatch')
  }
  function check(child) {
    if (presetFor(ctx, parent) !== preset || (live && (child !== live || live.session !== session || session.header !== header))) {
      throw new Error('Child incarnation changed')
    }
    if (!child) return
    verifyHeader(child.session.header)
    if (child.id !== id || child.session.id !== id || presetFor(ctx, child) !== preset) throw new Error('Wrong child')
    const registry = ctx.get('agentPresets')
    for (const key of ['weirMcpManager', 'weirTaskExecution', 'weirWorktreeLanes', 'weirSupervisionEvidence']) {
      if (identity(registry.serviceFor(parent, key)) !== identity(registry.serviceFor(child, key))) throw new Error('Wrong child mount')
    }
  }
  check(live)
  const observe = () => read(signal, async cancelled => {
    const lease = await ctx.get('sessionQuery').observeSession(id, { projectionMode: 'none', signal: cancelled })
    try {
      cancelled.throwIfAborted()
      verifyHeader(lease.header)
      const { events, inheritedEventCount: offset } = lease
      if (!Array.isArray(events) || events.length > 65536 || lease.cursor !== events.at(-1)?.seq) throw new Error('Incomplete child history')
      const descriptor = events[offset]
      const turn = latestCommittedTurn(lease, { includeUserInput: true })
      if (descriptor?.type !== 'subagent/descriptor' || descriptor.data?.provider !== 'spawn' || descriptor.data.mode !== 'continuable' ||
          (descriptor.data.label ?? '') !== label || !turn?.reason?.kind || turn.laterInput ||
          receipt.lane === 'supervised' && (turn.terminal?.status === 'completed' ||
            purpose !== 'resume' && (turn.terminal || turn.reason.kind === 'aborted'))) throw new Error('Unverified child run')
      return JSON.stringify([lease.header.createdAt, offset, lease.cursor, events.at(-1).time])
    } finally { lease[Symbol.dispose]() }
  })
  const observed = live ? null : await observe()
  return { check, async confirm() {
    if (await directory() !== name) throw new Error('Child address changed')
    if (!live && observed !== await observe()) throw new Error('Child history changed')
  } }
}

// Resolve with the exact live caller. A display label, a catalog path and a
// session ID are not interchangeable. Leave unrelated tools and presets alone.
export function interceptMessages(ctx, contact) {
  return ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== 'send_message' || !exec.agent) return next()
    const parent = exec.agent, address = exec.arguments?.agent, signal = exec.signal
    if (foreign(presetFor(ctx, parent))) return next()
    const until = performance.now() + 5000
    const resolve = () => read(signal, () => ctx.subagents.resolveName(parent, address))
    let id
    try {
      id = await resolve()
      if (!id || typeof id !== 'string') throw new Error('Unknown address')
    } catch { throw new ChildResumeError('unknown', new Error('Cannot confirm agent address')) }
    if (id === parent.id || parent.session.header.delegationDepth > 0 && id === parent.session.header.parentSession) return next()
    return contact(parent, id, signal, next, { until, check() {
      if (exec.agent !== parent || exec.arguments?.agent !== address || exec.signal !== signal) throw new Error('Message target changed')
    }, async confirm() {
      if (await resolve() !== id) throw new Error('Message address changed')
    } })
  })
}
