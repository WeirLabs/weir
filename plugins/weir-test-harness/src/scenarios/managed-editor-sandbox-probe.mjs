import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { userTextMessage } from '../../../weir-harness/src/shared/user-message.js'
import { textOf } from '../message-text.js'

export const name = 'weir-it-managed-editor-sandbox'
export const inject = ['agentPresets', 'agents', 'tools', 'sandboxPolicy', 'approval']

export function apply(ctx) {
  const registry = ctx.agentPresets
  ctx.tools.register({ name: 'run_editor_probe', description: 'Exercise an isolated production editor.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'Finished' }] },
    async execute(_args, exec) {
      const preset = registry.composedPreset(exec.agent.ctx)
      const cwd = mkdtempSync(join(exec.agent.session.header.cwd, 'editor-'))
      writeFileSync(join(cwd, 'edit.txt'), 'alpha\nkeep\n')
      // Selecting after agent/created would miss the managed writer installation.
      const handle = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd, agentPreset: preset },
        agentOptions: { provider: 'mock', model: 'mock-1' },
        setup: agentCtx => registry.mount(agentCtx, preset).then(() => undefined) })
      const { agent } = handle
      const { session } = agent
      try {
        const policy = ctx.sandboxPolicy.resolve({ session })
        const approval = ctx.approval.effectivePolicy(session)
        const start = session.seq
        agent.followup(userTextMessage('managed-editor-sandbox:exercise', 'user'))
        await agent.whenIdle()
        const events = session.snapshotEvents()
        const bytes = file => existsSync(join(cwd, file)) ? readFileSync(join(cwd, file), 'utf8') : null
        const row = { kind: 'editor', session: session.id, preset: registry.composedPreset(agent.ctx),
          selected: registry.presetForSession(session), mode: policy.mode, approval,
          scoped: policy.sessionId === session.id && policy.workspaceRoot === cwd,
          policyEvents: events.filter(e => e.type === 'approval/asked' || e.type === 'approval/decided' ||
            (e.seq >= start && ['sandbox/mode', 'approval/policy'].includes(e.type))).map(e => e.type),
          tools: events.filter(e => e.type === 'tool/call' || e.type === 'tool/result').map(({ type, data }) => type === 'tool/call'
            ? { type, callId: data.callId, name: data.name, args: JSON.parse(data.arguments) }
            : { type, callId: data.message.toolCallId, text: textOf(data.message), error: !!data.message.isError }),
          turns: events.filter(e => e.type === 'turn/end').map(e => e.data.reason.kind),
          created: bytes('create.txt'), edited: bytes('edit.txt'), echo: bytes('echo.txt') }
        appendFileSync(process.env.WEIR_IT_TRACE, JSON.stringify(row) + '\n')
        return {}
      } finally { await handle.dispose() }
    },
  })
}
