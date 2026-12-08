import { blockText, textChunks, toolCallChunks } from '../mock-kit.js'

const KEY = 'handoff.recovery'
const SUMMARY = 'The migration checkpoint is in the workspace.'
const BODY = 'BOARD-BODY-ONLY: resume with checksum copper-709.'
const fixturePath = mode => `handoff-${mode}-migration.txt`
const FILE_BODY = 'FILE-BODY-ONLY: checkpoint data.'
const TODO = 'Finish the migration'
const NEXT = 'Compare the checkpoint'
const DONE = 'HANDOFF_BOARD_CONSUMED'
const MISSING = 'HANDOFF_NOT_PRESENT'
const PADDING = 'HANDOFF_PRESSURE_'
const CARD = 'Structured Handoff Card\n'
const FIELDS = [
  ['goal', 'Goal', 'migration-goal-', 'g', 300],
  ['next_step', 'Next step', 'migration-next-', 'n', 300],
  ['decisions', 'Decisions', 'migration-decision-', 'd', 600],
]
const OVERFLOW = '-over-cap-must-not-appear'
const bounded = (prefix, char, cap) => prefix + char.repeat(cap - prefix.length)
const modelArgs = Object.fromEntries(FIELDS.map(([key, , prefix, char, cap]) => [key, bounded(prefix, char, cap) + OVERFLOW]))
export const isHandoff = (message) => message?.role === 'user' && blockText(message).startsWith(CARD)

function toolCalls(obs) {
  return obs.messages.flatMap(m => m.content ?? []).filter(b => b.type === 'tool-call')
}

function* pressureRead(file, number) {
  // Large assistant text is priced by the real meter and is not a tool result
  // that the native pruner could trim away. Each call also leaves a balanced
  // recent tail, so the native selector can compact the earlier prefix.
  const filler = `${PADDING}${number}\n` + 'repeatable history block '.repeat(1800)
  for (const chunk of textChunks(filler)) if (chunk.index === 0) yield chunk
  for (const chunk of toolCallChunks('read', { file_path: file, limit: number })) {
    yield chunk.index === 0 ? { ...chunk, index: 1 } : chunk
  }
}

function decide(mode, obs) {
  const file = fixturePath(mode)
  const { messages, transcript } = obs
  const calls = toolCalls(obs)
  const called = (name) => calls.some(call => call.name === name)
  const checkpoint = messages.some(m => m.source?.kind === 'compact-checkpoint')
  if (checkpoint) {
    const card = messages.find(isHandoff)
    if (!card) return textChunks(MISSING)
    if (transcript.includes(BODY) && called('blackboard_read')) {
      if (!calls.some(call => call.name === 'todo_write' && call.arguments.includes('completed'))) {
        return toolCallChunks('todo_write', { todos: [{ content: TODO, status: 'completed' }, { content: NEXT, status: 'completed' }] })
      }
      return textChunks(DONE)
    }
    // Drive the actual key carried by the card, not a fixture-side default.
    const key = /^- `([^`]+)` \(contract\):/m.exec(blockText(card))?.[1]
    return key && !called('blackboard_read') ? toolCallChunks('blackboard_read', { keys: [key] }) : textChunks('HANDOFF_KEY_UNREADABLE')
  }
  if (!called('blackboard_write')) return toolCallChunks('blackboard_write', { key: KEY, entryType: 'contract', summary: SUMMARY, content: BODY })
  if (!called('todo_write')) return toolCallChunks('todo_write', { todos: [{ content: TODO, status: 'in_progress' }, { content: NEXT, status: 'pending' }] })
  if (!called('write')) return toolCallChunks('write', { file_path: file, content: FILE_BODY })
  if (!called('read')) return toolCallChunks('read', { file_path: file })
  if (mode === 'manual') return toolCallChunks('compact_context', modelArgs)
  const padded = messages.filter(m => m.role === 'assistant' && blockText(m).startsWith(PADDING)).length
  return padded < 10 ? pressureRead(file, padded + 1) : textChunks('NATIVE_PRESSURE_NOT_TRIGGERED')
}

function observe(obs) {
  return {
    sessionId: obs.sessionId,
    handoffMessages: obs.messages.filter(isHandoff).map(m => ({ id: m.id, source: m.source?.kind, text: blockText(m) })),
    handoffCheckpoints: obs.messages.filter(m => m.source?.kind === 'compact-checkpoint').map(m => m.id),
    // Include non-text blocks (tool arguments), not just the rendered transcript.
    handoffBodyInRequest: (obs.system + JSON.stringify(obs.messages)).includes(BODY),
  }
}

// Closed set for these deliberately small sessions; anything new must be
// examined rather than filtered away as though it were not a Session event.
const NATIVE_TYPES = new Set(`agent-preset/selected agent/inbox/spliced approval/policy assistant/attempt assistant/message
  compaction/start compaction/summary compaction/end compaction/prune developer/message model/selection
  request/context request/header permission/preset sandbox/mode session/end-seed session/title session/title-llm-request
  step/start step/end system/message todo/write tool/call tool/result turn/start turn/end user/message`.split(/\s+/))

function assertHandoff(mode, run) {
  const manual = mode === 'manual'
  const file = fixturePath(mode)
  const root = run.records.find(r => r.kind === 'production-preset-selected' && r.preset === 'weir')
  const subject = root?.session
  const rows = run.records
  const at = row => rows.indexOf(row)
  const events = rows.filter(r => r.kind === 'handoff-session-event' && r.session === subject)
  const of = type => events.filter(r => r.type === type)
  const calls = name => of('tool/call').filter(r => r.name === name)
  const resultFor = call => of('tool/result').find(r => call && r.callId === call.callId && r.turn === call.turn && r.step === call.step && r.seq > call.seq)
  const requests = run.requests.filter(r => r.sessionId === subject)
  const ordered = (...items) => items.every((r, i) => at(r) >= 0 && (!i || at(items[i - 1]) < at(r)))
  const [start] = of('compaction/start')
  const [summary] = of('compaction/summary')
  const [end] = of('compaction/end')
  const checkpoints = of('user/message').filter(r => r.source === 'compact-checkpoint')
  const [checkpoint] = checkpoints
  const cardEvents = of('user/message').filter(r => r.text?.startsWith(CARD))
  const [card] = cardEvents
  const inbox = run.inboxInserted.filter(r => r.session === subject)
  const inboxCards = inbox.filter(r => r.text.startsWith(CARD))
  const [compact] = calls('compact_context')
  const receipt = resultFor(compact)
  const requestId = /^Compaction request (\S+) queued, not completed\./.exec(receipt?.text ?? '')?.[1]
  const audits = run.events.filter(r => r.session === subject && r.type === 'weir/compaction')
  const applied = audits.filter(r => r.data?.kind === 'applied')
  const [settled] = applied
  const turnStarts = of('turn/start')
  const turnEnds = of('turn/end')
  const after = requests.find(r => r.purpose === 'main' && ordered(end, r))
  const [seen] = after?.handoffMessages ?? []
  const [read] = calls('blackboard_read')
  const readResult = resultFor(read)
  const compactionCalls = requests.filter(r => r.purpose === 'compaction')
  const types = [...new Set(events.map(r => r.type).filter(type => !NATIVE_TYPES.has(type)))]
  const steps = rows.filter(r => r.kind === 'handoff-pre-step' && r.session === subject)
  const [delivery] = steps.filter(r => r.messageIds?.includes(card?.messageId))
  const stepStart = of('step/start').find(r => r.turn === delivery?.turn && r.step === delivery?.step)
  const span = summary?.data?.shadowedRange

  run.check('production Weir preset selected without host tool fallback', typeof subject === 'string'
    && Array.isArray(root.hostTools) && ['compact_context', 'blackboard_read', 'blackboard_write'].every(name => !root.hostTools.includes(name)))
  run.check('headless profile loaded without pending rows', !/did not activate|\bpending \(waiting for service:/.test(run.stderr), run.stderr)
  run.check('entire subject append feed has zero custom Session events', events.length > 0 && events[0].seq === 0
    && events.every((r, i) => r.seq === i) && types.length === 0, JSON.stringify(types))
  run.check('exactly one successful native bracket and its cited replacement checkpoint', ordered(start, summary, checkpoint, end)
    && [of('compaction/start'), of('compaction/summary'), checkpoints, of('compaction/end')].every(list => list.length === 1)
    && typeof start.data.compactionId === 'string' && [summary.data.compactionId, checkpoint.compactionId, end.data.compactionId].every(id => id === start.data.compactionId)
    && end.data.error === undefined && checkpoint.surfaceOp?.op === 'replace'
    && checkpoint.surfaceOp.startSeq === span?.start && checkpoint.surfaceOp.endSeq === span?.end
    && Array.isArray(checkpoint.sourceEventSeqs) && start.seq < summary.seq && summary.seq < checkpoint.seq && checkpoint.seq < end.seq
    && [start.seq, summary.seq, ...(summary.data.shadowedSeqs ?? [])].every(seq => checkpoint.sourceEventSeqs.includes(seq)))
  run.check('one native summarizer call and no model sidecar for the card', compactionCalls.length === 1
    && ordered(start, compactionCalls[0], summary) && requests.every(r => ['main', 'compaction', 'session-title'].includes(r.purpose)))
  if (manual) {
    run.check('manual receipt, completed turn and matched native settlement precede continuation', calls('compact_context').length === 1
      && requestId && !receipt.isError && ordered(compact, receipt, turnEnds[0], start, end, settled)
      && turnEnds[0].reason === 'completed' && start.data.turn === null && end.data.turn === null
      && [start.data.sourceCommandId, summary.data.sourceCommandId, checkpoint.sourceCommandId, end.data.sourceCommandId, settled.data.requestId].every(id => id === requestId)
      && settled.data.compactionId === start.data.compactionId && settled.data.summarySeq === summary.seq && applied.length === 1)
    run.check('queued receipt echoes only the bounded handoff fields', FIELDS.every(([key, , prefix, char, cap]) =>
      receipt?.text?.split('\n').includes(`${key}: ${JSON.stringify(bounded(prefix, char, cap))}`)) && !receipt?.text?.includes(OVERFLOW))
  } else {
    run.check('native auto settled in the original turn with no Weir request pending', calls('compact_context').length === 0 && audits.length === 0
      && ordered(turnStarts[0], start, end, after, turnEnds[0]) && start.data.turn === turnStarts[0].turn && end.data.turn === start.data.turn
      && [start.data.sourceCommandId, summary.data.sourceCommandId, checkpoint.sourceCommandId, end.data.sourceCommandId].every(id => id === undefined))
  }
  run.check('first post-settlement main request sees the same checkpoint and one committed handoff', cardEvents.length === 1
    && ordered(end, card, after) && typeof checkpoint?.messageId === 'string' && after?.handoffCheckpoints?.includes(checkpoint.messageId)
    && after.handoffMessages.length === 1 && typeof card.messageId === 'string' && seen?.id === card.messageId
    && seen.source === 'weir-context-guard' && card.source === seen.source && seen.text === card.text && card.surfaceOp === 'append')
  run.check('one handoff, with exactly the expected wake behavior', turnStarts.length === (manual ? 2 : 1)
    && turnEnds.length === turnStarts.length && inbox.length === turnStarts.length && inboxCards.length === (manual ? 1 : 0)
    && steps.length === 1 && delivery?.messageIds?.length === 1 && ordered(end, delivery, stepStart, card, after)
    && (manual ? ordered(settled, inboxCards[0], turnStarts[1], delivery) && inboxCards[0].messageId === card?.messageId
      : delivery?.turn === start?.data.turn && delivery?.beforeSeq <= start?.seq))
  const text = seen?.text ?? ''
  const lines = text.split('\n')
  const sections = text.split('\n\n')
  run.check('card carries both active and pending todos from the settled session',
    sections.includes(`Todos:\n- in_progress: "${TODO}"\n- pending: "${NEXT}"`),
    `settlement wire=${JSON.stringify(end?.projectedTodos)}; card has Todos=${lines.includes('Todos:')}`)
  run.check('bounded card carries modified/read paths and board pointer', text.startsWith(CARD) && text.length <= 6000
    && ['Modified paths:', 'Recently read paths:'].every(title => sections.some(s => s.startsWith(title + '\n')
      && s.split('\n').some(l => l === `- "${file}"` || l.endsWith(`/${file}"`) || l.endsWith(`\\\\${file}"`))))
    && lines.includes('Blackboard pointers (read on demand with blackboard_read):') && lines.includes(`- \`${KEY}\` (contract): "${SUMMARY}"`), text.slice(0, 750))
  run.check('no file body, board body or invented verification in the card', text.length > 0
    && !text.includes(FILE_BODY) && !text.includes(BODY) && !after.handoffBodyInRequest && !/^Verification:/mi.test(text) && !/UNVERIFIED/i.test(text))
  run.check('only the matching manual settlement carries the bounded model fields', text.length > 0 && !text.includes(OVERFLOW)
    && (manual ? lines.includes('Model handoff (model-supplied):') && FIELDS.every(([, label, prefix, char, cap]) => lines.includes(`- ${label}: "${bounded(prefix, char, cap)}"`))
      : !lines.includes('Model handoff (model-supplied):') && FIELDS.every(([, label, prefix]) => !lines.some(l => l.startsWith(`- ${label}:`)) && !text.includes(prefix))))
  run.check('model consumes that pointer after the handoff via one real successful blackboard_read', calls('blackboard_read').length === 1
    && after?.emittedNames?.includes('blackboard_read') && ordered(after, read, readResult)
    && read.turn === delivery?.turn && read.step === delivery?.step
    && read.arguments === JSON.stringify({ keys: [KEY] }) && !readResult.isError && readResult.text.includes(BODY))
  run.check('headless subject completed only after the body was available to the model', run.code === 0 && run.stdout.trim() === DONE
    && ordered(readResult, requests.find(r => r.purpose === 'main' && r.handoffBodyInRequest && ordered(readResult, r)), turnEnds.at(-1))
    && turnEnds.at(-1)?.reason === 'completed', run.stdout.slice(-150))
}

export function handoffScenario(id, mode) {
  const prompt = `${id}: seed a migration checkpoint and continue after compaction.`
  return {
    id, prompt,
    decide: (_options, obs) => decide(mode, obs),
    observe,
    run: driver => driver.runProductionPreset({ id, prompt, env: {
      WEIR_IT_HANDOFF: mode,
      WEIR_IT_WINDOW: mode === 'manual' ? '1000000' : '128000',
    } }, 'weir', 'preset-delegation-surface-probe.js', [
      // The real preset owns the only native compactor and the only handoff
      // producer. Disable unrelated sources of wakes in this testing profile.
      { id: 'compaction-basic', disabled: true },
      { id: 'command-compact', disabled: true },
      { id: 'weir-settings', name: 'weir-harness/settings', config: { todoEnabled: false, tasteLearningEnabled: false } },
    ]),
    assert: run => assertHandoff(mode, run),
  }
}
