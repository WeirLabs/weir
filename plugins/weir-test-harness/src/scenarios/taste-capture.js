// Only the model and the human inputs are scripted. The installed CLI owns
// tool dispatch, turn cancellation, native session persistence and cold restore.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, win32 } from 'node:path'
import { TasteBroker } from '../../../weir-harness/src/taste/broker.js'
import { blockText, textChunks, toolCallChunks } from '../mock-kit.js'
import { parseJsonlLines, readJsonl } from '../jsonl.js'

const id = 'taste-capture'
const contract = 'Taste extraction contract v1'
const done = 'TASTE_CAPTURE_DONE'
const prompt = 'What is the largest planet in our solar system?'
const explicit = '以后都直接用单通道硬替换，不要保留双通道兼容层。'
const interrupt = 'Show me a migration plan for the internal interface.'
const correction = 'Use a single route without a compatibility shim so ownership stays clear.'
const retry = '以后都只用单通道硬替换，这个接口也不留双通道兼容层。'
const resume = 'What is the smallest planet in our solar system?'
const permanent = { action: 'create', when: '替换内部接口时', prefer: '单通道硬替换', over: '保留双通道兼容层', because: '单一契约简化维护责任', scope: 'global', categories: ['architecture'], confidence: 'medium' }
const weak = { action: 'create', when: 'Writing a handoff', prefer: 'Lead with open questions', over: 'Lead with the change summary', because: 'The next owner sees what needs judgment', scope: 'global', categories: ['writing'], confidence: 'medium' }
const procedural = { id: 'taste-confirm', question: 'Run the tests now?', options: [{ label: 'Yes' }, { label: 'No' }] }
const handoff = { id: 'taste-handoff', question: 'How should the handoff be organized?', options: [{ label: weak.prefer }, { label: weak.over }] }
const bad = { id: 'taste-degenerate', question: 'Which check should come first for this run?', options: [{ label: 'Check the snapshot now' }, { label: 'Check the summary now' }] }
export const questions = [procedural, handoff, bad]
const byPrompt = new Map([
  ['Please check whether to run the tests now.', procedural],
  ['Ask me how to organize this handoff.', handoff],
  ['Ask me about structuring the next handoff.', handoff],
  ['Ask which diagnostic to run first.', bad],
])

function decide(_options, obs) {
  const text = blockText(obs.messages.findLast(message => message.role === 'user' && message.source?.kind === 'user'))
  if (text === interrupt && obs.toolNames.includes('taste_capture_probe_stop') && !obs.lastTool) return toolCallChunks('taste_capture_probe_stop', {})
  const question = byPrompt.get(text)
  if (question && obs.toolNames.includes('ask_user_question') && !obs.lastTool) return toolCallChunks('ask_user_question', { questions: [question], timeout: -1 })
  return textChunks(`${done} ${text === prompt ? 'Jupiter' : text === resume ? 'Mercury' : ''}`.trim())
}

function decideTasteExtract(_options, obs) {
  const input = JSON.parse(obs.lastUser)
  let action = { action: 'noop' }
  if ([explicit, correction, retry].includes(input.highlight)) action = permanent
  if (input.highlight === bad.options[0].label) action = { ...weak, prefer: 'Check the snapshot now', over: 'Do nothing' }
  if (input.highlight === weak.prefer) {
    const existing = input.existing.find(entry => entry.prefer === weak.prefer)
    action = existing ? { action: 'reinforce', targetEntryId: existing.entryId } : weak
  }
  return textChunks(JSON.stringify({ actions: [action] }))
}

function observe(obs) {
  if (obs.system.split('\n', 1)[0] !== contract) return { tasteExtraction: null }
  const input = JSON.parse(obs.lastUser)
  return { tasteExtraction: { contract: input.contract, strength: input.strength, triggerKind: input.triggerKind,
    highlight: input.highlight, hasTemperature: obs.hasTemperature, existing: input.existing.map(entry => entry.entryId),
    suppressionCount: input.suppressions.length } }
}

const captureFact = 'weir/taste/capture'
const sessionOf = output => parseJsonlLines(output.stdout).find(row => row.type === 'session')?.sessionId
const reportPath = root => join(root, `${id}-report.json`)

async function run(ctx) {
  const home = join(ctx.IT_ROOT, 'home')
  const store = join(ctx.IT_ROOT, 'taste-capture-store')
  const env = { WEIR_IT_TASTE: '1', WEIR_IT_TASTE_DISABLED: '0', WEIR_IT_TASTE_CAPTURE: '1', WEIR_IT_TASTE_DEBOUNCE_MS: '80', WEIR_IT_TASTE_STORE_PATH: store }
  const trace = phase => join(ctx.IT_ROOT, `trace-${id}-${phase}.jsonl`)
  const boots = [], report = {}
  const inspect = async fn => {
    const broker = new TasteBroker({ profileContext: { name: 'weir-it', home }, config: { tasteStorePath: store } })
    try { return await fn(broker) } finally { await broker.close() }
  }
  const boot = async (phase, message, previous) => {
    const output = await ctx.spawnHeadless(['weir-it', '--json', ...(previous ? ['--session-id', previous] : []), message], ctx.scenarioEnv(id, trace(phase), env))
    boots.push({ ...output, phase })
    const sessionId = sessionOf(output)
    const rows = readJsonl(trace(phase))
    const record = { sessionId, code: output.code, done: parseJsonlLines(output.stdout).some(row => row.type === 'final' && row.text?.startsWith(done)),
      extracts: rows.filter(row => row.tasteExtraction).map(row => ({ ...row.tasteExtraction, tools: row.tools })),
      turns: rows.filter(row => row.type === 'turn/end' && row.session === sessionId).map(row => ({ seq: row.eventSeq, reason: row.reason })),
      audits: rows.filter(row => row.type === captureFact && row.session === sessionId).map(row => row.data) }
    report[phase] = record
    if (sessionId && existsSync(join(store, 'taste.db'))) {
      await inspect(async broker => {
        record.entries = (await broker.entries.list()).map(({ entryId, prefer, status, reinforcements, userLocked }) => ({ entryId, prefer, status, reinforcements, userLocked }))
        record.evidence = (await Promise.all(record.entries.map(entry => broker.listEvidence(entry)))).flat()
        record.cursor = await broker.entries.getCaptureCursor(sessionId)
        record.suppressions = (await broker.listSuppressions()).map(({ entryId }) => entryId)
      })
    }
    return record
  }
  await boot('qa', prompt)
  const direct = await boot('explicit', explicit)
  const strong = direct.entries?.find(entry => entry.prefer === permanent.prefer)
  // Withdraw before the interrupt/re-creation cases, leaving the real fingerprint.
  if (strong) await inspect(broker => broker.setStatus({ entryId: strong.entryId, status: 'rejected' }))
  const stopped = await boot('interrupt', interrupt)
  if (stopped.sessionId) await boot('correction', correction, stopped.sessionId)
  await boot('retry', retry)
  await boot('procedural', 'Please check whether to run the tests now.')
  await boot('degenerate', 'Ask which diagnostic to run first.')
  const s1 = await boot('s1', 'Ask me how to organize this handoff.')
  await boot('s2', 'Ask me about structuring the next handoff.')
  if (s1.sessionId) await boot('resume', resume, s1.sessionId)

  const sessionsRoot = join(home, 'sessions')
  const ids = new Set(Object.values(report).map(item => item.sessionId).filter(Boolean))
  report.logs = {}
  if (existsSync(sessionsRoot)) {
    for (const file of readdirSync(sessionsRoot, { recursive: true })) {
      const session = [...ids].find(sessionId => file.endsWith(join(sessionId, 'session.v4.jsonl.zstd')))
      if (!session) continue
      const dump = join(ctx.IT_ROOT, `capture-session-${session}.jsonl`)
      execFileSync(process.execPath, [join(ctx.WS_ROOT, 'scripts', 'dump-session.mjs'), join(sessionsRoot, file), dump], { stdio: 'pipe' })
      const events = parseJsonlLines(readFileSync(dump, 'utf8'))
      report.logs[session] = { types: [...new Set(events.map(event => event.type).filter(Boolean))].sort(),
        userInterrupted: events.some(event => event.type === 'turn/end' && event.data.reason?.kind === 'aborted' && event.data.reason?.reason?.kind === 'user'),
        answered: events.some(event => event.type === 'tool/result' && !event.data.message?.isError && event.data.message?.content?.some(block => block.text?.includes('"answers"'))) }
    }
  }
  report.diskAudit = readJsonl(join(ctx.IT_ROOT, 'ws', '.weir', 'audit.jsonl')).filter(row => row.type === captureFact && ids.has(row.session))
  writeFileSync(reportPath(ctx.IT_ROOT), JSON.stringify(report, null, 2) + '\n')
  const unexpectedExit = boots.some(({ phase, code }) => code !== (phase === 'interrupt' ? 1 : 0))
  return { scenario: id, trace: trace('explicit'), sessionId: s1.sessionId, code: Number(unexpectedExit),
    stdout: boots.map(boot => boot.stdout).join('\n'), stderr: boots.map(boot => boot.stderr).join('\n') }
}

const atWatermark = phase => phase?.cursor?.lastSeq === phase?.turns.at(-1)?.seq && Number.isSafeInteger(phase?.cursor?.lastSeq)
const oneExtraction = (phase, trigger, outcome) => phase?.extracts.length === 1 && phase.extracts[0].triggerKind === trigger &&
  phase.extracts[0].contract === 'taste-extract-contract/1' && !phase.extracts[0].hasTemperature && phase.extracts[0].tools.length === 0 &&
  phase.audits.length === 1 && phase.audits[0].outcome === outcome
const attemptFor = (phase, prefer) => phase?.entries?.find(entry => entry.prefer === prefer)

function assert(run) {
  const { check } = run
  const { qa, explicit: direct, interrupt: stop, correction: corrected, retry: repeat, procedural: trivial, degenerate, s1, s2, resume: cold, logs, diskAudit } =
    JSON.parse(readFileSync(reportPath(join(run.ws, '..')), 'utf8'))
  const phases = [qa, direct, corrected, repeat, trivial, degenerate, s1, s2, cold]
  check('all nine non-aborted CLI boots completed and committed their scan watermarks', run.code === 0 && phases.every(phase => phase?.done && phase.code === 0 && atWatermark(phase)),
    JSON.stringify(phases.map(phase => phase && ({ code: phase.code, done: phase.done, turns: phase.turns, cursor: phase.cursor }))))
  check('ordinary Q&A scanned through turn end without a single extraction', qa.extracts.length === 0 && qa.audits.length === 0 && qa.entries?.length === 0, JSON.stringify(qa))
  const trial = attemptFor(direct, permanent.prefer)
  check('explicit preference runs the tool-free extraction contract and creates an unlocked trial with source evidence',
    oneExtraction(direct, 'explicit_preference', 'success') && direct.audits[0].created === 1 && direct.entries?.length === 1 &&
    trial?.status === 'trial' && trial.userLocked === false && direct.evidence?.some(row => row.entryId === trial.entryId && row.sessionId === direct.sessionId && row.excerpt === explicit), JSON.stringify(direct))
  check('native aborted{user} followed by a correction triggers capture through the real session listener',
    stop.code === 1 && stop.turns.at(-1)?.reason === 'aborted' && logs[stop.sessionId]?.userInterrupted &&
    stop.sessionId === corrected?.sessionId && oneExtraction(corrected, 'user_interrupt_correction', 'noop') && corrected.extracts[0].highlight === correction, JSON.stringify({ stop, corrected }))
  check('withdrawal prevents a matching later create, retaining the same rejected entry and evidence',
    oneExtraction(repeat, 'explicit_preference', 'noop') && repeat.extracts[0].suppressionCount === 1 && repeat.audits[0].filtered === 1 && repeat.entries?.length === 1 &&
    attemptFor(repeat, permanent.prefer)?.status === 'rejected' && repeat.suppressions.includes(trial?.entryId) && JSON.stringify(repeat.evidence) === JSON.stringify(direct.evidence), JSON.stringify(repeat))
  check('native procedural confirmation does not trigger extraction', logs[trivial.sessionId]?.answered && trivial.extracts.length === 0 && trivial.audits.length === 0 && trivial.entries?.length === 1, JSON.stringify(trivial))
  check('degenerate counterfactual is filtered to noop instead of being stored',
    logs[degenerate.sessionId]?.answered && oneExtraction(degenerate, 'question_answer', 'noop') && degenerate.audits[0].filtered === 1 && degenerate.entries?.length === 1, JSON.stringify(degenerate))
  const candidate = attemptFor(s1, weak.prefer)
  check('one medium native answer in S1 creates only a candidate with one reinforcement',
    logs[s1.sessionId]?.answered && oneExtraction(s1, 'question_answer', 'success') && s1.extracts[0].strength === 'medium' && candidate?.status === 'candidate' && candidate.reinforcements === 1 &&
    s1.evidence?.filter(row => row.entryId === candidate?.entryId && row.sessionId === s1.sessionId).length === 1, JSON.stringify(s1))
  const reinforced = attemptFor(s2, weak.prefer)
  check('a matching native answer in distinct S2 reinforces the same entry, promotes it and preserves both sources',
    s1.sessionId !== s2.sessionId && logs[s2.sessionId]?.answered && oneExtraction(s2, 'question_answer', 'success') && s2.audits[0].reinforced === 1 &&
    s2.extracts[0].existing.includes(candidate?.entryId) && reinforced?.entryId === candidate?.entryId && reinforced?.status === 'trial' && reinforced.reinforcements === 2 &&
    new Set(s2.evidence.filter(row => row.entryId === reinforced.entryId && row.excerpt === weak.prefer).map(row => row.sessionId)).size === 2, JSON.stringify(s2))
  check('cold S1 resume advances the persisted cursor without replaying old extraction or evidence', cold?.sessionId === s1.sessionId &&
    cold?.cursor?.lastSeq > s1.cursor?.lastSeq && cold.cursor.lastExtractedAt === s1.cursor.lastExtractedAt && cold.extracts.length === 0 && cold.audits.length === 0 &&
    JSON.stringify(cold.evidence) === JSON.stringify(s2.evidence), JSON.stringify(cold))
  const auditKeys = ['action', 'triggerKind', 'outcome', 'created', 'reinforced', 'refined', 'docSuggested', 'filtered'].sort().join(',')
  const strings = value => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : []
  const prose = [explicit, correction, retry, ...[permanent, weak].flatMap(entry => [entry.when, entry.prefer, entry.over, entry.because])]
  check('durable capture audit contains only permitted facts, no prose or local paths', diskAudit.length === 6 && diskAudit.every(row =>
    Object.keys(row.data).sort().join(',') === auditKeys && !prose.some(text => JSON.stringify(row).includes(text)) &&
    strings(row).every(text => !isAbsolute(text) && !win32.isAbsolute(text) && !text.includes(run.ws))), JSON.stringify(diskAudit))
  const nativeTypes = new Set(['agent/inbox/spliced', 'approval/policy', 'assistant/message', 'permission/preset', 'request/context',
    'request/header', 'sandbox/mode', 'session', 'session/end-seed', 'session/title', 'session/title-llm-request', 'step/end', 'step/start',
    'system/message', 'tool/call', 'tool/result', 'turn/end', 'turn/start', 'user/message'])
  check('every durable session has native turn events and no custom records', Object.keys(logs).length === phases.length - 1 &&
    Object.values(logs).every(log => log.types.includes('turn/end') && log.types.every(type => nativeTypes.has(type))), JSON.stringify(logs))
}

export default { id, prompt, decide, decideTasteExtract, observe, run, assert }
