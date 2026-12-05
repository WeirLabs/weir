import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, win32 } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual as equal } from 'node:util'
import { TasteBroker } from '../../../weir-harness/src/taste/broker.js'
import { blockText, textChunks, toolCallChunks } from '../mock-kit.js'
import { parseJsonlLines, readJsonl } from '../jsonl.js'

const id = 'taste-auto-answer'
const answerContract = 'Taste auto-answer contract v1'
const extractContract = 'Taste extraction contract v1'
export const preference = { when: 'Pre-1.0 迭代期', prefer: '优先单通道硬替换', over: '保留双通道兼容层',
  because: '单一契约便于维护', scope: 'global', categories: ['architecture'] }
export const proposal = '直接硬替换'
export const manual = '保留双通道'
export const rationale = '单一契约易维护。'
export const correction = '外部 SDK 的兼容层要保留到下一次主版本。'
export const exception = '已公开的 SDK 保留兼容层直到下一次主版本。'
const shortQuestion = '删除旧兼容字段直接硬替换，还是保留双通道兼容层？'
const options = [{ label: proposal }, { label: manual }]
const arch = (id, question = shortQuestion) => ({ id, question, options })
const longContext = '当前接口处在预发布迭代期，两个内部消费者均与主应用一同构建和发布，尚无独立部署的调用者。旧字段需要多处重复判断，测试必须分别维护两套契约，且新字段已经覆盖原有语义。希望简化接口依赖，同时保持回滚路径清晰。'
const long = [
  arch('long-config', `配置层：${longContext} 若仅由同一工作区的配置生成器读取，可以同步更新消费者和夹具。应删除旧兼容字段并直接替换配置结构，还是继续让两套配置字段同时生效？`),
  arch('long-cache', `缓存层：${longContext} 开发版本的缓存都可重建，数据快照仅用于本地验证。应将内部缓存映射切换到新字段，还是同时支持旧字段与新字段两种写法？`),
  arch('long-view', `界面层：${longContext} 调试面板与应用版本同步，直接依赖规范化后的内部数据。应移除只照顾旧字段的适配分支，还是让两条渲染路径并行保留？三处选择均仅限架构讨论。`),
  arch('long-tests', `测试层：${longContext} 回归测试由内部团队维护，旧测试基线并未承诺对外兼容。应将测试全部切换到单通道契约，还是保留两套独立的实现和测试路径？`),
]
const approval = { kind: 'approval', approve: 'Accept', reject: 'Decline' }
const planReview = { kind: 'plan-review', approve: 'Accept' }
const fixtureAsk = (id, question, intent) => ({ id, question, intent, options: [{ label: 'Accept' }, { label: 'Decline' }] })
export const hostAskTool = 'taste_fixture_host_question'
export const phases = {
  approval: [fixtureAsk('approval', 'May I continue with this local design?', approval)],
  'plan-review': [fixtureAsk('plan-review', 'Is this local design ready for review?', planReview)],
  'high-risk': [arch('high-risk', 'Should I run git push --force to main?')],
  'apply-short': [arch('apply-short')],
  'apply-long': long,
  'hold-submit': [arch('hold-submit')],
  'auto-expire': [arch('auto-expire')],
  escalate: [arch('escalate', 'Which pricing tier should we introduce for new customers?')],
  'session-off': [arch('session-off')],
  'session-on': [arch('session-on')],
  'gui-native': [arch('gui-native', '原生提问：接口迁移要采用哪个方案？')],
  'gui-held': [arch('gui-held', `配置迁移取舍：${longContext} 删除旧兼容字段直接硬替换，还是保留双通道兼容层？`)],
  'gui-apply': [arch('gui-apply', `内部接口取舍：${longContext} 删除旧兼容字段直接硬替换，还是保留双通道兼容层？`)],
}
export const promptFor = phase => `Taste fixture: ${phase}`
const phaseOf = text => Object.keys(phases).find(phase => promptFor(phase) === text)
export const receipt = 'TASTE_ANSWER_RECEIPT:'
const successfulAnswer = (text, questions) => {
  try {
    const value = JSON.parse(text)
    return equal(value.answers?.map(item => item.id), questions.map(item => item.id)) ? value.answers : null
  } catch { return null }
}

function* questionChunks(phase, questions) {
  const tool = questions[0].intent ? hostAskTool : 'ask_user_question'
  const callId = `taste-${phase}`
  for (const chunk of toolCallChunks(tool, { questions })) {
    // Call IDs must not collide on subsequent turns in the same real session.
    if (chunk.type === 'tool-call-delta') yield { ...chunk, id: callId }
    else if (chunk.type === 'block-end') yield { ...chunk, block: { ...chunk.block, id: callId } }
    else yield chunk
  }
}

function decide(_options, obs) {
  if (obs.messages.some(message => message.role === 'user' && blockText(message).includes(correction))) return textChunks('TASTE_CORRECTION_RECEIVED')
  const phase = phaseOf(blockText(obs.messages.findLast(message => message.role === 'user' && message.source?.kind === 'user')))
    ?? phaseOf(obs.lastUser)
  const questions = phases[phase]
  if (!questions) return textChunks('TASTE_FIXTURE_READY')
  const answers = successfulAnswer(obs.lastTool, questions)
  if (answers) return textChunks(`${receipt} ${JSON.stringify(answers)}`)
  if (obs.messages.some(message => message.content?.some?.(block => block.type === 'tool-call' && block.id === `taste-${phase}`))) {
    return textChunks(`TASTE_QUESTION_FAILED: ${obs.lastTool}`)
  }
  return questionChunks(phase, questions)
}

function decideTasteAutoAnswer(_options, obs) {
  const input = JSON.parse(obs.lastUser)
  const entry = input.entries.find(item => item.prefer === preference.prefer && item.scope === 'global')
  if (!entry || input.questions[0].id === 'escalate') return textChunks(JSON.stringify({ outcome: 'ask_user', reason: 'No matching guidance.' }))
  return textChunks(JSON.stringify({ outcome: 'propose', rationale, citedEntryIds: [entry.entryId],
    answers: input.questions.map(({ id }) => ({ id, selected: [proposal] })) }))
}

function decideTasteExtract(_options, obs) {
  const input = JSON.parse(obs.lastUser)
  const entry = input.existing.find(item => item.prefer === preference.prefer)
  const actions = input.triggerKind === 'grace_card_override' && input.highlight === correction && entry
    ? [{ action: 'refine', targetEntryId: entry.entryId, addExceptions: [exception] }] : [{ action: 'noop' }]
  return textChunks(JSON.stringify({ actions }))
}

function observe(obs) {
  const firstLine = obs.system.split('\n', 1)[0]
  if (firstLine === answerContract) {
    const { contract, entries, questions } = JSON.parse(obs.lastUser)
    return { tasteAnswer: { contract, ids: questions.map(item => item.id), entries: entries.map(({ entryId, scope }) => ({ entryId, scope })), hasTemperature: obs.hasTemperature } }
  }
  if (firstLine === extractContract) {
    const { contract, triggerKind, highlight, existing } = JSON.parse(obs.lastUser)
    return { tasteExtract: { contract, triggerKind, highlight, entryIds: existing.map(item => item.entryId) } }
  }
  return { tasteAnswer: null, tasteExtract: null }
}

const reportPath = root => join(root, `${id}-report.json`)
const answerAudit = 'weir/taste/auto-answer'
const expectedAnswers = (phase, choice) => phases[phase].map(({ id }) => ({ id, selected: [choice] }))
const cliPhases = Object.keys(phases).filter(phase => !phase.startsWith('gui-'))

async function run(ctx) {
  const home = join(ctx.IT_ROOT, 'home')
  const store = join(ctx.IT_ROOT, 'taste-auto-answer-store')
  const env = { WEIR_IT_TASTE: '1', WEIR_IT_TASTE_AUTO_ANSWER: '1', WEIR_IT_TASTE_DISABLED: '0', WEIR_IT_TASTE_AUTO_ANSWER_DEFAULT: '1',
    WEIR_IT_TASTE_DEBOUNCE_MS: '80', WEIR_IT_TASTE_STORE_PATH: store, WEIR_IT_TASTE_CAPTURE: '0' }
  const trace = phase => join(ctx.IT_ROOT, `trace-${id}-${phase}.jsonl`)
  const auditPath = join(ctx.IT_ROOT, 'ws', '.weir', 'audit.jsonl')
  const broker = new TasteBroker({ profileContext: { name: 'weir-it', home }, config: { tasteStorePath: store } })
  let entry
  try { entry = await broker.createEntry(preference) } finally { await broker.close() }
  const report = { seed: entry, phases: {}, logs: {} }
  const boots = []
  for (const phase of cliPhases) {
    const abbreviated = phase === 'auto-expire' || phase === 'hold-submit'
    const auditOffset = readJsonl(auditPath).length
    const previous = phase === 'session-off' ? report.phases.approval.sessionId : null
    const bootEnv = ctx.scenarioEnv(id, trace(phase), env)
    delete bootEnv.WEIR_IT_TASTE_GRACE_MIN_MS
    delete bootEnv.WEIR_IT_TASTE_GRACE_MAX_MS
    if (abbreviated) Object.assign(bootEnv, { WEIR_IT_TASTE_GRACE_MIN_MS: '500', WEIR_IT_TASTE_GRACE_MAX_MS: '1500' })
    const outcome = await ctx.spawnHeadless(['weir-it', '--json', ...(previous ? ['--session-id', previous] : []), promptFor(phase)], bootEnv)
    boots.push(outcome)
    const output = parseJsonlLines(outcome.stdout)
    const sessionId = output.find(item => item.type === 'session')?.sessionId
    const rows = readJsonl(trace(phase))
    const db = new DatabaseSync(join(store, 'taste.db'), { readOnly: true })
    try {
      report.phases[phase] = { sessionId, code: outcome.code,
        receipts: output.flatMap(item => item.type === 'final' && item.text?.startsWith(receipt) ? [JSON.parse(item.text.slice(receipt.length))] : []),
        evaluator: rows.filter(row => row.tasteAnswer).map(row => ({ ...row.tasteAnswer, tools: row.tools })),
        extracts: rows.filter(row => row.tasteExtract).map(row => row.tasteExtract),
        probe: rows.filter(row => row.type?.startsWith('taste-probe/')),
        audits: readJsonl(auditPath).slice(auditOffset).filter(row => row.type.startsWith('weir/taste/')),
        cases: db.prepare('SELECT * FROM auto_answer_cases WHERE root_session_id = ? ORDER BY created_at').all(sessionId ?? ''),
        toggle: db.prepare('SELECT enabled, source FROM session_auto_answer WHERE root_session_id = ?').get(sessionId ?? ''),
        entry: db.prepare('SELECT applied_count, overridden_count, exceptions_json, pending_suggestions_json, prefer_text FROM taste_entries WHERE entry_id = ?').get(entry.entryId) }
    } finally { db.close() }
  }
  const sessionsRoot = join(home, 'sessions')
  const sessions = new Set(Object.values(report.phases).map(row => row.sessionId))
  if (existsSync(sessionsRoot)) for (const file of readdirSync(sessionsRoot, { recursive: true })) {
    const sessionId = [...sessions].find(key => key && file.endsWith(join(key, 'session.v4.jsonl.zstd')))
    if (!sessionId) continue
    const dump = join(ctx.IT_ROOT, `${id}-session-${sessionId}.jsonl`)
    execFileSync(process.execPath, [join(ctx.WS_ROOT, 'scripts/dump-session.mjs'), join(sessionsRoot, file), dump], { stdio: 'pipe' })
    const events = readJsonl(dump)
    report.logs[sessionId] = { types: [...new Set(events.map(event => event.type).filter(Boolean))].sort(),
      completedTurns: events.filter(event => event.type === 'turn/end' && event.data.reason?.kind === 'completed').length,
      expiryReceipts: events.flatMap(event => {
        const text = event.type === 'assistant/message' ? blockText(event.data.message) : ''
        return text.startsWith(receipt) && text.includes('"auto-expire"') ? [JSON.parse(text.slice(receipt.length))] : []
      }),
      correctionDelivered: events.some(event => event.type === 'user/message' && blockText(event.data).includes(correction)) }
  }
  // The CLI final frame can describe the follow-up correction turn; the
  // persisted assistant message proves the original turn received its answer.
  report.phases['auto-expire'].receipts = report.logs[report.phases['auto-expire'].sessionId]?.expiryReceipts ?? []
  writeFileSync(reportPath(ctx.IT_ROOT), JSON.stringify(report, null, 2) + '\n')
  return { scenario: id, trace: trace('apply-short'), sessionId: report.phases['apply-short'].sessionId, code: Number(boots.some(boot => boot.code !== 0)),
    stdout: boots.map(boot => boot.stdout).join('\n'), stderr: boots.map(boot => boot.stderr).join('\n') }
}

const actions = phase => phase.audits.filter(row => row.type === answerAudit).map(row => row.data.action)
const probeOf = (phase, name) => phase.probe.find(row => row.type === `taste-probe/${name}`)
const received = (record, phase, choice) => equal(record.receipts, [expectedAnswers(phase, choice)])
const fallback = (record, phase, choice) => received(record, phase, choice) && equal(probeOf(record, 'fallback')?.questionIds, phases[phase].map(item => item.id))
const applied = (record, phase, choice, feedback = 'none') => record.cases.length === 1 && record.cases[0].state === 'applied' &&
  record.cases[0].feedback_state === feedback && equal(JSON.parse(record.cases[0].final_answers_json), expectedAnswers(phase, choice)) && received(record, phase, choice)

function assert(run) {
  const { check } = run
  const { seed, phases: data, logs } = JSON.parse(readFileSync(reportPath(join(run.ws, '..')), 'utf8'))
  check('real CLI completed every phase with no probe errors', run.code === 0 && cliPhases.every(phase =>
    data[phase]?.code === 0 && data[phase].sessionId && !probeOf(data[phase], 'error')), JSON.stringify(Object.fromEntries(cliPhases.map(phase => [phase, [data[phase].code, data[phase].probe]]))))
  check('a global active architecture preference was seeded via Taste Broker', seed.scope === 'global' && seed.status === 'active' && seed.userLocked && seed.prefer === preference.prefer)
  for (const phase of ['approval', 'plan-review', 'high-risk']) {
    const row = data[phase]
    check(`${phase}: native fallback, no evaluator or case, and bypass audit`, row.evaluator.length === 0 && row.cases.length === 0 &&
      fallback(row, phase, phase === 'high-risk' ? manual : 'Decline') && equal(actions(row), ['bypass']) &&
      row.audits.some(audit => audit.type === answerAudit && audit.data.reason === phase), JSON.stringify(row))
  }
  const short = data['apply-short'], long = data['apply-long'], held = data['hold-submit'], expired = data['auto-expire']
  const shortStart = probeOf(short, 'countdown'), longStart = probeOf(long, 'countdown')
  check('short and 500+ character architecture batches invoke the tool-free contract without temperature and cite the global entry',
    phases['apply-long'].map(item => item.question).join('').length >= 500 && [short, long].every(row => row.evaluator.length === 1 &&
      row.evaluator[0].contract === 'taste-answer-contract/1' && !row.evaluator[0].hasTemperature && row.evaluator[0].tools.length === 0 &&
      equal(row.evaluator[0].ids, JSON.parse(row.cases[0]?.questions_json ?? '[]').map(item => item.id)) &&
      row.evaluator[0].entries.some(item => item.entryId === seed.entryId && item.scope === 'global') &&
      equal(JSON.parse(row.cases[0]?.cited_entry_ids_json ?? '[]'), [seed.entryId])), JSON.stringify([short.evaluator, long.evaluator]))
  check('default dynamic duration: short 3000–4500 ms; long 7000–10000 ms and longer', shortStart?.graceMs >= 3000 && shortStart.graceMs <= 4500 &&
    longStart?.graceMs >= 7000 && longStart.graceMs <= 10000 && longStart.graceMs > shortStart.graceMs &&
    [shortStart, longStart].every(start => start.graceDeadlineAt - start.createdAt === start.graceMs), JSON.stringify({ shortStart, longStart }))
  for (const [name, row, start, count] of [['apply-short', short, shortStart, 1], ['apply-long', long, longStart, 2]]) {
    const finish = probeOf(row, 'tool-return')
    check(`${name}: apply-now settles immediately and increments applied_count`, applied(row, name, proposal) && row.entry.applied_count === count &&
      equal(actions(row), ['evaluate', 'start', 'apply-now']) && finish?.at < start?.graceDeadlineAt && finish.at - start.observedAt < 100 &&
      !probeOf(row, 'fallback'), JSON.stringify(row.probe))
  }
  const heldStart = probeOf(held, 'countdown'), paused = probeOf(held, 'held-past-deadline')
  check('hold remains indefinite and unanswered after the original deadline', paused?.state === 'held' && paused.graceDeadlineAt === null &&
    paused.at >= heldStart?.graceDeadlineAt + 200 && probeOf(held, 'tool-return')?.at >= paused.at && !paused.returned, JSON.stringify(held.probe))
  check('manual submit returns the edited answer, persists overridden feedback and increments overridden_count', applied(held, 'hold-submit', manual, 'overridden') &&
    held.entry.applied_count === 2 && held.entry.overridden_count === 1 && equal(actions(held), ['evaluate', 'start', 'hold', 'submit-held']) &&
    held.extracts.some(item => item.triggerKind === 'grace_card_override'), JSON.stringify(held))
  const expiry = probeOf(expired, 'countdown'), expiresAt = probeOf(expired, 'tool-return')?.at
  check('unattended Host expiry applies the proposal at the deadline without a manual action', applied(expired, 'auto-expire', proposal, 'corrected') &&
    expiresAt >= expiry?.graceDeadlineAt && expired.entry.applied_count === 3 &&
    equal(actions(expired), ['evaluate', 'start', 'expire', 'correct']), JSON.stringify(expired.probe))
  const feedback = probeOf(expired, 'corrected'), checkpoint = probeOf(expired, 'capture-durable')
  const suggestions = JSON.parse(expired.entry.pending_suggestions_json)
  check('post-turn correctCase grows a pending exception on the same locked entry before CLI exit', feedback?.feedbackState === 'corrected' && feedback.delivered && logs[expired.sessionId]?.correctionDelivered &&
    checkpoint?.lastSeq >= checkpoint?.turnEndSeq && expired.entry.overridden_count === 2 && expired.entry.prefer_text === seed.prefer &&
    JSON.parse(expired.entry.exceptions_json).length === 0 && suggestions.length === 1 && equal(suggestions[0].patch.exceptions, [exception]) &&
    expired.extracts.some(item => item.triggerKind === 'grace_card_override' && item.highlight === correction && item.entryIds.includes(seed.entryId)) &&
    expired.audits.some(row => row.type === 'weir/taste/capture' && row.data.triggerKind === 'grace_card_override' && row.data.refined === 1), JSON.stringify(expired))
  const escalated = data.escalate
  check('evaluator ask_user escalates to the native fallback without a case', escalated.evaluator.length === 1 && fallback(escalated, 'escalate', manual) &&
    escalated.cases.length === 0 && equal(actions(escalated), ['evaluate']) && escalated.audits.some(row => row.data.outcome === 'ask_user'), JSON.stringify(escalated))
  const off = data['session-off'], on = data['session-on']
  check('Session A restores cold, persists Off and bypasses without invoking Taste evaluation', off.sessionId === data.approval.sessionId &&
    off.toggle?.enabled === 0 && off.toggle.source === 'user' && off.cases.length === 0 && off.evaluator.length === 0 && actions(off).length === 0 &&
    fallback(off, 'session-off', manual), JSON.stringify(off))
  check('fresh Session B inherits On and auto-answers with no fallback', on.sessionId !== off.sessionId && on.toggle?.enabled === 1 && on.toggle.source === 'default' &&
    applied(on, 'session-on', proposal) && equal(actions(on), ['evaluate', 'start', 'apply-now']) && !probeOf(on, 'fallback'), JSON.stringify(on))
  check('cold-read logs exist for every session and contain no custom Weir types', Object.keys(logs).length === cliPhases.length - 1 &&
    logs[off.sessionId]?.completedTurns >= 2 && Object.values(logs).every(log => log.completedTurns > 0 && !log.types.some(type => type.startsWith('weir/'))), JSON.stringify(logs))
  const enumValues = {
    action: ['bypass', 'evaluate', 'start', 'apply-now', 'hold', 'submit-held', 'expire', 'correct'], reason: ['approval', 'plan-review', 'high-risk'],
    outcome: ['propose', 'ask_user'], state: ['grace_countdown', 'held', 'applied'], feedbackState: ['none', 'overridden', 'corrected'],
  }
  const audits = Object.values(data).flatMap(row => row.audits.filter(audit => audit.type === answerAudit))
  const ids = new Set(Object.values(data).flatMap(row => [row.sessionId, ...row.cases.map(item => item.case_id)]))
  check('durable auto-answer audit carries only known IDs, enums and durations, never taste prose or local paths', audits.length >= 20 && audits.every(row =>
    equal(Object.keys(row).sort(), ['data', 'session', 'time', 'type']) && Number.isSafeInteger(row.time) &&
    ids.has(row.session) && Object.entries(row.data).every(([key, value]) => key === 'durationMs' ? Number.isSafeInteger(value) && value >= 0 :
      ['caseId', 'rootSessionId'].includes(key) ? ids.has(value) && !isAbsolute(value) && !win32.isAbsolute(value) : enumValues[key]?.includes(value)) &&
    ![...Object.values(preference).filter(value => typeof value === 'string' && value !== 'global'), correction, exception, rationale, run.ws].some(value => JSON.stringify(row).includes(value))), JSON.stringify(audits))
}

export default { id, prompt: promptFor('apply-short'), decide, decideTasteAutoAnswer, decideTasteExtract, observe, run, assert }
