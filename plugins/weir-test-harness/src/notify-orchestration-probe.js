// Scenario-only lifecycle adapter. Use a real preset selection and observe
// committed events without changing the parent, child, or notification flow.
import { setTimeout as delay } from 'node:timers/promises'
import { textOf } from './message-text.js'
import { snapshotSidebarBatch } from '../../weir-harness/src/status/aggregator.js'

export function installNotifyOrchestrationProbe(ctx, tap) {
  if (process.env.WEIR_IT_NOTIFY_ORCHESTRATION !== '1') return
  let root
  let rootTurnsEnded = 0
  ctx.on('agent/created', async ({ agent }) => {
    if (root || agent.session.header.origin === 'subagent') return
    root = agent.id
    const preset = await ctx.get('agentPresets').select(agent, 'weir')
    tap({ kind: 'notify-orchestration-preset', session: root, preset, platform: process.platform })
  })
  ctx.on('session/event', (session, event) => {
    if (session.id !== root && session.header.parentSession !== root) return
    const { type, seq, time, data } = event
    const record = { kind: 'notify-orchestration-event', session: session.id, type, seq, time }
    switch (type) {
      case 'turn/end':
        if (session.id === root) rootTurnsEnded++
        tap({ ...record, reason: data.reason.kind })
        break
      case 'turn/start':
        tap(record)
        break
      case 'tool/call':
        if (data.name === 'delegate') tap({ ...record, name: data.name, background: JSON.parse(data.arguments).run_in_background === true })
        break
      case 'assistant/message': {
        const text = textOf(data.message, { limit: 300 })
        if (text) tap({ ...record, text })
        break
      }
      case 'tool/result':
        tap({ ...record, text: textOf(data.message, { limit: 300 }), isError: data.message.isError === true })
        if (session.id !== root) {
          // Observe the real aggregator while the child is still in its turn.
          tap({ kind: 'notify-orchestration-status', time, ...snapshotSidebarBatch(ctx, [root])[root] })
        }
        break
      case 'user/message':
        if (session.id === root && ['user', 'tool-jobs'].includes(data.source?.kind)) {
          tap({ ...record, text: textOf(data, { limit: 300 }), source: data.source.kind })
        }
        break
    }
  })
  // Headless waits for child tree work, but exits after its final durability
  // flush. Hold that awaited checkpoint beyond the 1.5s settle window (with
  // time for the OS stub to run), without starting a turn or delaying disposal.
  // Other checkpoints may start first; the final flush must join the same hold.
  let settleWindow
  ctx.on('session/flush', session => {
    if (session.id !== root || rootTurnsEnded < 2) return
    return settleWindow ??= delay(2000)
  })
}
