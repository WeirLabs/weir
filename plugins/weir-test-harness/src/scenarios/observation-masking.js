import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { blockText, textChunks, toolCallChunks } from '../mock-kit.js'
import { shellToolName } from '../shell.js'

const id = 'observation-masking'
const prompt = 'Observation masking acceptance: run the recorded-output and active-anchor script.'
const SHELL = shellToolName()
const READER = 'reread_observation'
const PREFIX = '[Weir masked observation] '
const DONE = 'MASKING_LIVE_DONE'
const COLD = 'MASKING_COLD_DONE'
const OLD = `${id}/superseded.txt`
const ACTIVE = `${id}/active.txt`
const PHASE = `${id}/phase.txt`
const outputPath = mode => `${id}/${mode}.txt`
const CHANGED_SOURCE = 'MASKING_SOURCE_CHANGED_AFTER_CAPTURE\n'
const COMMAND_DESCRIPTION = 'Collect the one-shot observation'
const FAILURE_DESCRIPTION = 'Collect the failing check observation'
const RECENT_DESCRIPTION = 'Collect the recent observation'
const ORIGINAL = 'MASKING_ORIGINAL_ONLY: café 試験\n  exact whitespace\t✓\n'
const RECLAIM_FLOOR = 700
const TRIGGER = 0.12
const WINDOW = 64000
const readArgs = file_path => ({ file_path })
const anchor = text => /^1#[ZPMQVRWSNKTXJBYH]{2}(?=\|)/m.exec(text)?.[0]
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const pointerSeq = text => text.startsWith(PREFIX) ? Number(/\{"seq":(\d+)\}/.exec(text)?.[1]) : NaN
const stem = kind => `masking-${kind}`
const shell = (mode, description) => ({ command: SHELL === 'pwsh'
  ? `Get-Content -Raw ${outputPath(mode)}${mode === 'failure' ? ',observation-masking/missing.txt; if (!$?) { exit 1 }' : ''}`
  : `cat ${outputPath(mode)}${mode === 'failure' ? ' observation-masking/missing.txt' : ''}`, description })

function* call(name, args, index) {
  for (const chunk of toolCallChunks(name, args)) {
    const id = `masking-call-${index}`
    if (chunk.type === 'tool-call-delta') yield { ...chunk, id }
    else if (chunk.type === 'block-end') yield { ...chunk, block: { ...chunk.block, id } }
    else yield chunk
  }
}

function decide(_options, obs) {
  if (obs.lastUser.includes('cold observation masking verification') || obs.transcript.includes('cold observation masking verification')) return textChunks(COLD)
  const calls = obs.messages.flatMap(m => m.content ?? []).filter(b => b.type === 'tool-call')
  const output = index => blockText(obs.messages.find(m => m.role === 'tool' && m.toolCallId === calls[index]?.id))
  const i = calls.length
  const issue = (name, args) => call(name, args, i)
  const edit = (path, source, text) => anchor(output(source))
    ? issue('hash_edit', { file_path: path, edits: [{ op: 'replace', pos: anchor(output(source)), text }] })
    : textChunks(`MASKING_NO_ANCHOR_${source}`)
  switch (i) {
    case 0: return issue('read', readArgs(OLD))
    case 1: return edit(OLD, 0, 'superseded first line changed')
    case 2: return issue('read', readArgs(ACTIVE))
    case 3: return issue(SHELL, shell('source', COMMAND_DESCRIPTION))
    case 4: return issue(SHELL, shell('failure', FAILURE_DESCRIPTION))
    case 5: return issue(SHELL, shell('recent', RECENT_DESCRIPTION))
    case 6: case 7: case 8: case 9: case 10: return issue('read', { ...readArgs(PHASE), offset: i - 5, limit: 1 })
    case 11: case 12: {
      const seq = pointerSeq(output(3))
      return Number.isSafeInteger(seq) && obs.toolNames.includes(READER) ? issue(READER, { seq }) : textChunks('MASKING_POINTER_OR_READER_MISSING')
    }
    // Seq zero is a real, non-masked event in this Session; never accept it.
    case 13: return issue(READER, { seq: 0 })
    case 14: return edit(ACTIVE, 2, 'active first line changed')
    default: return textChunks(DONE)
  }
}

const observe = obs => ({ sessionId: obs.sessionId })

async function run(driver) {
  const ws = join(driver.IT_ROOT, 'ws')
  mkdirSync(join(ws, id), { recursive: true })
  const file = label => `${label} first line\n` + `${label} quarantine-free observation payload 71ae\n`.repeat(71)
  writeFileSync(join(ws, OLD), file('superseded'))
  writeFileSync(join(ws, ACTIVE), file('active'))
  writeFileSync(join(ws, PHASE), 'one\ntwo\nthree\nfour\nfive\n')
  for (const mode of ['source', 'failure', 'recent']) {
    const payload = (mode === 'source' ? ORIGINAL : `MASKING_${mode.toUpperCase()}_ONLY\n`) + `stable output ${mode} 75b9\n`.repeat(160)
    writeFileSync(join(ws, outputPath(mode)), payload)
  }
  const env = { WEIR_IT_WINDOW: String(WINDOW), WEIR_IT_MASKING_TRIGGER: String(TRIGGER), WEIR_IT_MASKING_FLOOR: String(RECLAIM_FLOOR),
    WEIR_IT_MASKING_CHANGED_SOURCE: CHANGED_SOURCE }
  const live = await driver.runProductionPreset({ id, prompt, env }, 'weir', 'scenarios/observation-masking-probe.mjs', [
    { id: 'compaction-basic', disabled: true },
    { id: 'command-compact', disabled: true },
  ])
  const lines = readFileSync(live.trace, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
  const sessionId = lines.find(row => row.kind === 'production-preset-selected')?.session
  if (!sessionId) return live
  const trace2 = join(driver.IT_ROOT, 'trace-observation-masking-cold.jsonl')
  // A new CLI runs an unrelated one-shot turn. The old Session is only prepared
  // by SessionQuery from its flushed log; it is not adopted as a live agent.
  const cold = await driver.spawnHeadless(['weir-it-weir', 'cold observation masking verification'], driver.scenarioEnv(id, trace2, {
    ...env, WEIR_IT_MASKING_COLD: sessionId,
  }))
  return { ...live, trace2, code: live.code || cold.code, stdout: live.stdout + cold.stdout, stderr: live.stderr + cold.stderr, sessionId }
}

function matchesResult(row, call) {
  return call && row.type === 'tool/result' && row.callId === call.callId && row.turn === call.turn && row.step === call.step
}

function assert(run) {
  const session = run.sessionId ?? run.records.find(r => r.kind === 'production-preset-selected')?.session
  const preset = run.records.find(r => r.kind === 'production-preset-selected' && r.session === session)
  const live = run.records.filter(r => r.session === session)
  const cold = run.records2.find(r => r.kind === stem('cold') && r.session === session)
  const native = live.filter(r => r.kind === stem('event'))
  const requests = run.requests.filter(r => r.sessionId === session && r.purpose === 'main')
  const at = row => run.records.indexOf(row)
  const ordered = (...items) => items.every((r, i) => at(r) >= 0 && (!i || at(items[i - 1]) < at(r)))
  const calls = native.filter(r => r.type === 'tool/call')
  const result = (call, surfaceOp = 'append') => native.find(r => matchesResult(r, call) && (r.surfaceOp?.op ?? r.surfaceOp) === surfaceOp)
  const old = result(calls[0])
  const active = result(calls[2])
  const shellOutput = result(calls[3])
  const failure = result(calls[4])
  const recent = result(calls[5])
  const edits = calls.filter(r => r.name === 'hash_edit')
  const [beforeEdit, afterEdit] = edits.map(c => result(c))
  const [initial, enabled, disabled] = live.filter(r => r.kind === stem('setting'))
  const prunes = native.filter(r => r.type === 'compaction/prune')
  const replaces = native.filter(r => r.surfaceOp?.op === 'replace')
  const batch = [...prunes, ...replaces].sort((a, b) => a.seq - b.seq)
  const [readOn, readOff, rejected] = calls.filter(r => r.name === READER)
  const onResult = result(readOn)
  const offResult = result(readOff)
  const rejectedResult = result(rejected)
  const [afterBatch] = live.filter(r => r.kind === stem('boundary'))
  const [files] = live.filter(r => r.kind === stem('files'))
  const maskAudits = run.events.filter(r => r.session === session && r.type === 'weir/observation-masking')

  run.check('production preset and native-only complete append feed', preset?.preset === 'weir' && !preset.hostTools.includes(READER)
    && native.length > 0 && native.every((r, i) => r.seq === i && !r.type.startsWith('weir/'))
    && !native.some(r => r.type === 'compaction/start' || r.type === 'compaction/summary')
    && !/did not activate|pending \(waiting for service:/.test(run.stderr), run.stderr)
  run.check('default-off at eligible pressure preserves results and advertises no reader', initial?.value === false
    && initial?.query && enabled?.before === false && enabled?.pressure >= TRIGGER
    && enabled?.reclaimable >= RECLAIM_FLOOR && requests.some(r => ordered(r, enabled))
    && requests.filter(r => ordered(r, enabled)).every(r => !r.tools.includes(READER))
    && ordered(old, beforeEdit, active, shellOutput, enabled, ...batch))
  run.check('two native prune/replace pairs publish one fully committed batch', batch.length === 4
    && [old, shellOutput].every((original, i) => {
      const [prune, replacement] = batch.slice(i * 2, i * 2 + 2)
      return original && prune.type === 'compaction/prune' && matchesResult(replacement, original)
        && prune.shadowedRange?.start === original.seq && prune.shadowedRange?.end === original.seq
        && JSON.stringify(prune.shadowedSeqs) === JSON.stringify([original.seq]) && prune.shadowedTokenCount > 0
        && replacement.surfaceOp?.startSeq === original.seq && replacement.surfaceOp?.endSeq === original.seq
        && JSON.stringify(replacement.sourceEventSeqs) === JSON.stringify([original.seq])
        && replacement.identity === original.identity && pointerSeq(replacement.text) === original.seq
    }) && batch.every((r, i) => r.seq === batch[0].seq + i && r.publication === r.seq && r.tail === batch[3].seq + 1
      && replaces.every(x => r.surface?.includes(x.seq)) && [old, shellOutput].every(x => !r.surface?.includes(x.seq))))
  run.check('real TokenMeter falls immediately at the first publication', enabled?.value === true && batch.length === 4
    && batch[0]?.tokens < afterBatch?.tokensBefore && batch.every(r => r.tokens === batch[0].tokens)
    && afterBatch?.tokens === batch[0].tokens && afterBatch.tokensBefore - batch[0].tokens >= RECLAIM_FLOOR,
  `before=${afterBatch?.tokensBefore}, first publication=${batch[0]?.tokens}, next boundary=${afterBatch?.tokens}`)
  run.check('single content-free audit follows the batch', maskAudits.length === 1 && ordered(batch.at(-1), maskAudits[0])
    && Object.keys(maskAudits[0].data).sort().join(',') === 'estimatedReclaimedTokens,maskedCount'
    && maskAudits[0].data.maskedCount === 2 && maskAudits[0].data.estimatedReclaimedTokens >= RECLAIM_FLOOR)
  run.check('old active anchor, latest shell failure and recent observation remain intact', active?.text?.includes('active first line')
    && Number(failure?.exitCode) > 0 && failure?.text?.startsWith('MASKING_FAILURE_ONLY') && recent?.text?.startsWith('MASKING_RECENT_ONLY')
    && batch[0]?.surface?.includes(active.seq) && batch[0]?.surface?.includes(failure.seq) && batch[0]?.surface?.includes(recent.seq)
    && edits.length === 2 && !beforeEdit?.isError && !afterEdit?.isError && afterEdit?.text?.startsWith('hash_edit applied')
    && edits[1]?.args?.edits?.[0]?.pos === anchor(active.text) && calls.filter(c => c.name === 'read' && c.args?.file_path === ACTIVE).length === 1
    && files?.activeFirstLine === 'active first line changed')
  run.check('the model follows the recorded pointer once on and again after live disable', shellOutput?.text?.startsWith(ORIGINAL)
    && disabled?.before === true && disabled?.value === false && ordered(batch.at(-1), readOn, disabled, onResult, readOff, offResult)
    && readOn?.args?.seq === shellOutput.seq && readOff?.args?.seq === shellOutput.seq
    && requests.some(r => ordered(batch.at(-1), r, readOn) && r.tools.includes(READER) && r.emittedNames.includes(READER))
    && requests.some(r => ordered(disabled, r, readOff) && r.tools.includes(READER) && r.emittedNames.includes(READER)))
  run.check('readback text blocks are byte-exact; only one source execution', shellOutput?.contentHash
    && onResult?.isError === false && offResult?.isError === false && onResult.contentHash === shellOutput.contentHash
    && offResult.contentHash === shellOutput.contentHash && files?.sourceNow === CHANGED_SOURCE
    && live.filter(r => r.kind === stem('source-execution') && r.name === SHELL && r.command === calls[3]?.args?.command).length === 1
    && calls.filter(c => c.name === SHELL && c.args?.command === calls[3]?.args?.command).length === 1)
  run.check('non-masked sequence is refused without disclosing source text', rejected?.args?.seq === 0
    && rejectedResult?.isError && rejectedResult?.text?.includes('not a masked observation') && !rejectedResult.text.includes('MASKING_ORIGINAL_ONLY'))
  run.check('fresh process cold-reopens the same canonical bytes and active pointers', cold?.source === 'prepared' && cold?.wasLive === false
    && cold?.eventCount === native.length && cold?.eventHash === files?.eventHash && cold?.surfaceHash === files?.surfaceHash
    && cold?.tokens === files?.tokens && cold?.resultHashes?.[shellOutput?.seq] === shellOutput?.contentHash
    && cold?.surface?.includes(active?.seq) && replaces.length === 2 && replaces.every(r => cold.surface?.includes(r.seq))
    && !cold?.surface?.includes(shellOutput?.seq), JSON.stringify(cold && { source: cold.source, error: cold.error, eventCount: cold.eventCount, tokens: cold.tokens }))
  run.check('both isolated installed CLI processes completed', run.code === 0 && run.stdout.trim().split(/\s+/).join(' ') === `${DONE} ${COLD}`, run.stdout)
}

export default { id, prompt, decide, observe, run, assert }
