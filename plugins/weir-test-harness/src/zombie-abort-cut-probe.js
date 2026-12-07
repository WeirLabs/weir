// Test-only replacement for the delegate row in the isolated seed boot. Drop
// only the supervision consumer's parent-aborted turn, not the host's append or
// persistence, then stop the seed host at that exact durable cut.
import { appendFileSync } from 'node:fs'
import { name, inject, apply as applyDelegate } from '../../weir-harness/src/delegate/index.js'

export { name, inject }

export function apply(ctx, config) {
  if (process.env.WEIR_IT_ZOMBIE_ABORT_CUT !== '1') throw new Error('zombie abort cut is test-only')
  let root
  let worker
  let interrupted = false
  ctx.on('agent/created', ({ agent }) => {
    if (agent.session.header.delegationDepth === 1) worker = agent
    else if (!agent.session.header.delegationDepth) root = agent
  })
  ctx.on('session/event', (session, event) => {
    if (session !== worker?.session || !root) return
    if (!interrupted && event.type === 'tool/result' && event.data.message.content.some(block => block.type === 'text' && block.text.includes('ABORT_DRAFT_COMMITTED'))) {
      interrupted = true
      setTimeout(() => ctx.subagents.interrupt(worker.id, { kind: 'ancestor', agent: root }), 100)
    }
    if (event.type !== 'turn/end' || event.data.reason.kind !== 'aborted' || event.data.reason.reason?.kind !== 'parent') return
    void (async () => {
      const sessions = ctx.get('sessions')
      const flushed = await sessions.flush(session) && await sessions.flush(root.session)
      appendFileSync(process.env.WEIR_IT_TRACE, JSON.stringify({ kind: 'zombie-abort-cut', parent: root.id, child: worker.id,
        pid: process.pid, flushed, reason: event.data.reason, seq: event.seq }) + '\n')
      process.exit(flushed ? 76 : 77)
    })().catch(error => {
      console.error('zombie abort cut flush failed', error)
      process.exit(77)
    })
  })
  return applyDelegate(new Proxy(ctx, {
    get(target, key, receiver) {
      if (key !== 'on') return Reflect.get(target, key, receiver)
      return (name, listener, ...options) => target.on(name, name === 'session/event' ? function (session, event) {
        if (session === worker?.session && event.type === 'turn/end' && event.data.reason.kind === 'aborted' && event.data.reason.reason?.kind === 'parent') return
        return listener.call(this, session, event)
      } : listener, ...options)
    },
  }), config)
}
