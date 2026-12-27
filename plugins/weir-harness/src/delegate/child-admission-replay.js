import { AsyncLocalStorage } from 'node:async_hooks'
import { attachLaneGuard } from '../worktree/guard.js'
import { ChildResumeError } from './child-resume-error.js'
import { delegationSelectionFor } from '../capabilities/lifecycle-admission.js'

const identity = value => value?.[Symbol.for('cordis.original')] ?? value

// Only explicit resume has a pre-delivery window here. The serial creation
// announcement for other cold contacts must await its own proof.
export function replayAdmission({ ctx, lanes, checkOwner, valid, retired }) {
  const resuming = new AsyncLocalStorage()

  async function prepare(parent, session, receipt, signal, validate, agent) {
    const { childId, parentId, worktree, readOnly } = receipt
    const service = lanes?.()
    let spec
    const check = () => {
      signal?.throwIfAborted()
      validate()
      checkOwner(parent)
      if (retired.has(parent) || identity(lanes?.()) !== identity(service) ||
          !valid(receipt, childId, parentId) || spec && spec.current() !== true) {
        throw new Error('child replay authority changed')
      }
      return true
    }
    check()
    if (worktree) {
      const { laneId, lanePath, scope } = worktree
      spec = await service?.guardSpecOf(session, laneId, { readOnly, childId, cwd: session.header.cwd })
      if (!spec || spec.laneId !== laneId || spec.lanePath !== lanePath || spec.readOnly !== readOnly || JSON.stringify(spec.scope) !== JSON.stringify(scope)) {
        throw new Error(`lane ${laneId}: no matching live guard spec for this child`)
      }
      check()
      if (agent) attachLaneGuard(agent, spec)
      if (!readOnly && await service.claimChildBinding(session, spec, childId, parentId, { parent, signal, isCurrent: check }) !== true) {
        throw new Error(`lane ${laneId}: the writer binding could not be claimed by this host`)
      }
    } else if (!readOnly) {
      if (await service?.writerBindingOf(session, childId) !== 'unbound') throw new Error('cannot exclude an authoritative lane binding')
    }
    check()
    return { spec, check }
  }

  async function prepareResume(parent, receipt, signal, validate) {
    const { childId } = receipt
    const session = parent.session, cwd = session.header.cwd
    const live = ctx.get('agents').get(childId)
    let created, open = false
    let previous
    const active = () => {
      validate()
      if (!created) previous?.check()
      const child = ctx.get('agents').get(childId)
      if (parent.session !== session || session.header.cwd !== cwd || child !== (created ?? live) ||
          child && (retired.has(child) || child.session.header.parentSession !== parent.id)) throw new Error('resume owner changed')
    }
    try {
      active()
      previous = await delegationSelectionFor(ctx, parent).previousInheritance(childId, { signal })
      const { check, spec } = await prepare(parent, session, receipt, signal, active)
      return { check, async deliver(send) {
        check()
        open = true
        const attempt = { receipt, spec, check, accept(agent) {
          if (!open || created || live || agent.id !== childId || agent.session.header.cwd !== cwd) throw new Error('stale resume attempt')
          created = agent
          check()
        } }
        const window = { attempt }
        try { return await resuming.run(window, send) } finally {
          open = false
          window.attempt = undefined // descendant timers must not retain an old delivery
        }
      } }
    } catch (cause) { throw new ChildResumeError(childId, cause) }
  }
  return { prepare, prepareResume, attempt: () => resuming.getStore()?.attempt }
}
