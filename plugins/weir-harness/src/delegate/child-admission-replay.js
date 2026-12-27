import { AsyncLocalStorage } from 'node:async_hooks'
import { ChildResumeError } from './child-resume-error.js'
import { delegationSelectionFor } from '../capabilities/lifecycle-admission.js'
import { verifyRun } from './child-contact.js'
import { limited } from '../process/deadline.js'
const slices = { active: 0, max: 16 }
const contacts = { active: 0, max: 32 }

const identity = value => value?.[Symbol.for('cordis.original')] ?? value

// Only a verified delivery can install a one-use cold composition.
export function replayAdmission({ ctx, lanes, checkOwner, valid, retired, readTasteSlice }) {
  const resuming = new AsyncLocalStorage()

  async function prepare(parent, session, receipt, signal, validate, confirm) {
    const { childId, parentId, worktree, readOnly } = receipt
    const service = lanes?.()
    let spec
    const check = () => {
      signal?.throwIfAborted()
      validate()
      checkOwner(parent)
      if (retired.has(parent) || identity(lanes?.()) !== identity(service) ||
          !worktree && !readOnly && service?.modeOf?.(session) === true ||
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
    } else if (!readOnly && await service?.writerBindingOf(session, childId) !== 'unbound') {
      throw new Error('cannot exclude an authoritative lane binding')
    }
    check()
    await confirm()
    if (worktree && !readOnly) {
      check()
      if (await service.claimChildBinding(session, spec, childId, parentId, { parent, signal, isCurrent: check }) !== true) {
        throw new Error(`lane ${worktree.laneId}: the writer binding could not be claimed by this host`)
      }
      // Claim and host delivery are separate effects, not a transaction.
      check()
      await confirm()
    }
    check()
    return { spec, check }
  }

  async function prepareResume(parent, receipt, signal, validate, options = {}) {
    const until = Math.min(options.until ?? Infinity, performance.now() + 5000)
    try {
      return await limited(contacts, until, signal, cancelled =>
        prepareContact(parent, receipt, signal, cancelled, validate, until, options))
    } catch (cause) { throw new ChildResumeError(receipt.childId, cause) }
  }

  async function prepareContact(parent, receipt, signal, cancelled, validate, until, { purpose = 'resume', confirm }) {
    const { childId } = receipt
    const session = parent.session, cwd = session.header.cwd
    const live = ctx.get('agents').get(childId)
    let created, used = false, previous, run, slice
    const role = JSON.stringify(receipt)
    let reserved = false, delivering = false
    const active = () => {
      signal?.throwIfAborted()
      cancelled.throwIfAborted()
      if (performance.now() >= until) throw new Error('Child contact expired')
      validate()
      if (!reserved) previous?.check()
      if (JSON.stringify(receipt) !== role) throw new Error('Child role changed')
      const child = ctx.get('agents').get(childId)
      if (delivering && !live && child && !created) created = child
      run?.check(child)
      if (parent.session !== session || session.header.cwd !== cwd || child !== (created ?? live) ||
          child && (retired.has(child) || child.session.header.parentSession !== parent.id)) throw new Error('resume owner changed')
    }
    {
      active()
      if (receipt.parentId !== parent.id || receipt.lane === 'one-shot' || !valid(receipt, childId, parent.id)) {
        throw new Error('trusted evidence does not establish the original role and lane restrictions')
      }
      const owner = delegationSelectionFor(ctx, parent)
      run = await verifyRun(ctx, parent, receipt, live, cancelled, purpose)
      active()
      if (!live && receipt.tasteSliceId === childId) {
        try { slice = await limited(slices, performance.now() + 500, signal, () => readTasteSlice?.(childId)) } catch { /* Optional. */ }
      }
      active()
      previous = await owner.previousInheritance(childId, { signal, until })
      const { check, spec } = await prepare(parent, session, receipt, cancelled, active, async () => {
        active()
        await run.confirm()
        active()
        await confirm?.(cancelled, until)
        active()
        const now = await owner.previousInheritance(childId, { signal, until })
        if (previous.revision !== now.revision || previous.digest !== now.digest) throw new Error('Previous inheritance changed')
      })
      // No yield between the last old-owner check and reservation. The new
      // attempt compares the old digest again BEFORE CAS and at consumption.
      check()
      reserved = !live || purpose === 'resume'
      const attempt = reserved ? await owner.prepareInherited(childId,
        { previousChildId: childId, expectedPrevious: previous, signal, until }, check) : undefined
      if (attempt) {
        check()
        await run.confirm()
        check()
        await confirm?.(cancelled, until)
        await attempt.confirm()
      }
      check()
      const confirmed = candidate => check() && candidate === attempt.candidate && candidate.sessionId === childId &&
        candidate.revision === previous.revision + 1 && Boolean(candidate.digest) &&
        candidate.parent.sessionId === parent.id && candidate.parent.revision === owner.snapshot.revision &&
        candidate.previous?.sessionId === childId && candidate.previous.revision === previous.revision &&
        candidate.previous.digest === previous.digest
      return { check, async deliver(send) {
        if (used) throw new Error('Spent child contact')
        used = true
        check()
        const window = { attempt: live ? undefined : { receipt, spec, check, slice, accept(agent) {
          if (!window.attempt || created && created !== agent || agent.id !== childId || agent.session.header.cwd !== cwd) throw new Error('stale resume attempt')
          window.attempt = undefined
          created = agent
          check()
        } } }
        const start = () => {
          delivering = true
          return resuming.run(window, send)
        }
        try {
          if (!attempt) return await start()
          return await attempt.activate(attempt.candidate, confirmed, start)
        } finally { window.attempt = undefined }
      } }
    }
  }
  return { prepareResume, attempt: () => resuming.getStore()?.attempt }
}
