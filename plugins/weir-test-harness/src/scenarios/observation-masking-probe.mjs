// Host-only recorder. The preset, tool executor, persistence and token meter
// are the installed product. Only the model script and toggle timing are fixed.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { textOf } from '../message-text.js'
import { apply as selectPreset, inject as presetInject } from '../preset-delegation-surface-probe.js'
import { digest } from './observation-masking.js'

export const name = 'weir-it-observation-masking-probe'
export const inject = [...presetInject, 'sessionQuery', 'tokenMeter', 'configEditor', 'weirSettings']
const key = 'guardObservationMaskingEnabled'
const prefix = 'observation-masking'
const hashes = events => Object.fromEntries(events.filter(e => e.type === 'tool/result').map(e => [e.seq, digest(e.data.message.content)]))
const tap = (kind, session, fields = {}) => appendFileSync(process.env.WEIR_IT_TRACE,
  JSON.stringify({ kind: `masking-${kind}`, session, ...fields }) + '\n')

export function apply(ctx) {
  const coldId = process.env.WEIR_IT_MASKING_COLD
  const meter = ctx.tokenMeter
  const query = ctx.sessionQuery
  const measure = session => meter.measure(session).totalTokens
  const readSetting = () => ctx.weirSettings.get('contextGuard').observationMaskingEnabled
  if (coldId) {
    ctx.on('agent/created', async () => {
      try {
        const wasLive = Boolean(ctx.get('agents').get(coldId))
        using lease = await query.observeSession(coldId, { projectionMode: 'none' })
        const surface = await query.readSurface(coldId)
        const tokens = await query.inspectSession(coldId, measure)
        tap('cold', coldId, { source: lease.source, wasLive, eventCount: lease.events.length,
          eventHash: digest(lease.events), surfaceHash: digest(surface.events), tokens,
          resultHashes: hashes(lease.events), surface: surface.events.map(e => e.seq) })
      } catch (error) {
        tap('cold', coldId, { error: String(error) })
      }
    })
    return
  }
  selectPreset(ctx)
  let subject
  let shellOriginal
  let staleRead
  let enabled = false
  let disabled = false
  let published = false
  let boundary = false
  const tokenFloor = Number(process.env.WEIR_IT_MASKING_FLOOR)
  const config = ctx.configEditor
  ctx.on('agent/created', ({ agent }) => {
    subject ??= agent.id
    if (agent.id === subject) tap('setting', subject, { value: readSetting(), query: typeof query.observeSession === 'function' })
    if (agent.id === subject) for (const { type, seq } of agent.session.snapshotEvents()) tap('event', subject, { type, seq })
  })
  // The loop resolves its per-step tool set *before* agent/pre-step. Save
  // between tool dispatches and the next step, never inside the append feed.
  ctx.on('tools/post-execute', async (exec, outcome, next) => {
    if (exec.agent?.id !== subject) return next()
    const { session } = exec.agent
    const snapshot = session.snapshotEvents()
    const calls = snapshot.filter(e => e.type === 'tool/call')
    const nativeResult = index => snapshot.find(e => e.type === 'tool/result' && e.surfaceOp === 'append' && e.data.message.toolCallId === calls[index]?.data.callId)
    if (exec.name === 'bash' || exec.name === 'pwsh') {
      const command = exec.arguments.command
      if (command === `cat ${prefix}/source.txt` || command === `Get-Content -Raw ${prefix}/source.txt`) {
        // The stock shell has already captured stdout. A re-execution would
        // now produce different text; trace every dispatch of this command.
        writeFileSync(join(session.header.cwd, prefix, 'source.txt'), process.env.WEIR_IT_MASKING_CHANGED_SOURCE)
        tap('source-execution', subject, { name: exec.name, command, failed: outcome.isError })
      }
    }
    if ((!enabled && calls.length === 11) || (!disabled && calls.length === 12)) {
      const before = readSetting()
      const value = !enabled
      const tokens = measure(session)
      const pressure = tokens / session.requestContext().contextWindow
      staleRead ??= nativeResult(0)
      shellOriginal ??= nativeResult(3)
      // Conservative bound for the two outputs, independent of the planner.
      const reclaimable = [staleRead, shellOriginal].reduce((n, e) => e ? n + meter.estimateMessage(e.data.message) - 128 : n, 0)
      const entry = config.entries().find(row => row.options.id === 'weir-settings')
      await config.edit(entry, current => ({ ...current, [key]: value,
        guardMaskTriggerThreshold: Number(process.env.WEIR_IT_MASKING_TRIGGER), guardMaskMinReclaimTokens: tokenFloor }))
      tap('setting', subject, { before, value: readSetting(), tokens, pressure, reclaimable })
      if (value) enabled = true
      else disabled = true
    }
    return next()
  })

  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const tokensBefore = agent.id === subject && enabled && !published ? measure(agent.session) : undefined
    const result = await next()
    if (published && !boundary) {
      boundary = true
      tap('boundary', subject, { tokens: measure(agent.session), tokensBefore })
    }
    return result
  }, { prepend: true })

  ctx.on('session/event', (session, event) => {
    if (session.id !== subject) return
    const { type, seq, data, surfaceOp, sourceEventSeqs } = event
    let fields = {}
    if (type === 'tool/call') fields = { name: data.name, callId: data.callId, turn: data.turn, step: data.step, args: JSON.parse(data.arguments) }
    if (type === 'tool/result') {
      const { content, ...identity } = data.message
      const text = textOf(data.message)
      fields = { callId: data.message.toolCallId, turn: data.turn, step: data.step,
        isError: data.message.isError === true, contentHash: digest(content), text: text.slice(0, 300),
        exitCode: /\[exit code: (-?\d+)\]\s*$/.exec(text)?.[1],
        identity: digest({ ...data, message: identity }), surfaceOp, sourceEventSeqs }
    }
    if (type === 'compaction/prune' || surfaceOp?.op === 'replace') {
      published = true
      Object.assign(fields, { tail: session.seq, publication: session.currentBatchPublication?.seq,
        surface: session.surface.nodes, tokens: measure(session) })
      if (type === 'compaction/prune') Object.assign(fields, data)
    }
    tap('event', subject, { type, seq, ...fields })
    if (type === 'turn/end') {
      const events = session.snapshotEvents()
      const cwd = session.header.cwd
      const source = join(cwd, prefix)
      const surface = session.surface.nodes.map(seq => session.eventAt(seq))
      tap('files', subject, { activeFirstLine: readFileSync(join(source, 'active.txt'), 'utf8').split('\n')[0],
        sourceNow: readFileSync(join(source, 'source.txt'), 'utf8'),
        eventHash: digest(events), surfaceHash: digest(surface), tokens: measure(session) })
      // Raw installed-native cut for the opt-in browser replay; not a mock of
      // Session events. Kept under the isolated run root, not the user profile.
      writeFileSync(join(process.env.WEIR_IT_ROOT, 'observation-masking-native.json'), JSON.stringify({ header: session.header, events }))
    }
  })
}
