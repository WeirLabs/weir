// Dev-only driver: script human inputs; don't call the capture scheduler.
import { setTimeout as delay } from 'node:timers/promises'
import { questions } from './scenarios/taste-capture.js'

export const name = 'weir-it-taste-capture-probe'
export const inject = ['tools', 'weirTasteBroker']

export function apply(ctx) {
  // Controlled ready-before-first-assembly leg. Only the fixture waits;
  // production agent creation and the cold/no-card leg remain nonblocking.
  if (process.env.WEIR_IT_TASTE_READY_BASELINE === '1') {
    ctx.on('agent/created', async ({ agent }) => {
      await ctx.weirTasteBroker.reconcileWorkspaces({ session: agent.session })
    })
    return
  }
  ctx.tools.register({
    name: 'taste_capture_probe_stop', description: 'Script the user stopping this turn.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'Stopped by the scripted user.' }] },
    execute(_args, { agent }) {
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      return {}
    },
  })
  ctx.on('user-questions/request', (request, next) => {
    const [item] = request.questions ?? []
    if (request.questions?.length !== 1 || !questions.some(question => question.id === item?.id)) return next()
    return { answers: [{ id: item.id, selected: [item.options[0].label] }] }
  })
  // The one-shot CLI exits immediately after its final durability checkpoint.
  // Keep that checkpoint open just long enough for the real idle-debounced
  // job's watermark to commit. Do not force it to run or reset its timers.
  ctx.on('session/flush', async session => {
    const last = session.eventAt(session.seq - 1)
    if (last?.type !== 'turn/end' || last.data.reason.kind !== 'completed' || session.header.origin === 'subagent') return
    const deadline = Date.now() + 3000
    while (((await ctx.weirTasteBroker.entries.getCaptureCursor(session.id))?.lastSeq ?? -1) < last.seq) {
      if (Date.now() >= deadline) throw new Error(`Taste capture cursor did not reach completed turn ${last.seq}`)
      await delay(20)
    }
    // The cursor and evidence now commit atomically. Observer delivery comes
    // after the receipt, not before a separate cursor write.
    await ctx.weirTasteBroker.scheduler.flush()
  })
}
