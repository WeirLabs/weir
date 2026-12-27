// Scenario: lane-resumable — a lane-bound continuable worker end to end
// (resumable-lane-workers): the continuable x worktree dispatch runs as the
// implicit supervised group lane:<laneId>; the worker reports STATUS: blocked
// and the lane STAYS working/bound (no host check — proven by the audit
// order); resume_agent continues it in place; the worker commits in the lane
// and reports completed; the terminal report settles the lane through the
// normal childSettled path and the host check concludes landable.
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { IT_ROOT, lastOfRole, textChunks, toolCallChunks, transcript, waitForMarker } from '../mock-kit.js'
import { parseJsonlLines, readJsonl } from '../jsonl.js'
import { resetWorkspaceRepo } from '../git-repo.js'
import { encodeRecord } from '../../../weir-harness/src/capabilities/store/record.js'

const id = 'lane-resumable'
const prompt = 'lane-resumable-probe'
const WS = join(IT_ROOT, 'ws')
const LANE = 'lane-resumable-001' // worktree_open({ title: 'Lane resumable', scope: ['note.txt'] })
const resumePrompt = `${prompt}-resume`
const refusalPrompt = `${resumePrompt}-without-authority`
const refusalReport = 'parent observed the cold resume refusal and the worker is still blocked'
const REFUSAL_CASES = ['missing', 'legacy', 'malformed', 'aged-out', 'contradictory', 'no-lane-contradiction']
const INHERITANCE_CASES = ['unreadable-inherited', 'other-parent-inherited', 'missing-inherited']
const REFUSAL_EVIDENCE = 'lane-resume-refusals'
const LANE_PATH = join(WS, '.weir', 'worktrees', LANE)
const BLOCKED_MARKER = 'lane worker needs the go-ahead'
const DONE_MARKER = 'lane worker committed and done'
const SHELL = process.platform === 'win32' ? 'pwsh' : 'bash'
const CONTROL_EVIDENCE = 'cold-resume-controls'
const CONTROL_RESULT = 'parent observed the cold resume control result'

function decide(options, obs) {
  const history = obs?.transcript ?? transcript(options)
  const lastTool = lastOfRole(options, 'tool')
  const control = process.env.WEIR_IT_COLD_RESUME_CONTROL
  if (control) {
    if (history.includes('COLD_CONTROL_PARKED') && !history.includes('cold-control-parent')) {
      if (!history.includes('COLD_CONTROL_FOLLOWUP')) return history.includes('line three')
        ? textChunks('COLD_CONTROL_PARKED') : toolCallChunks('read', { file_path: 'fixture.txt' })
      if (!history.slice(history.lastIndexOf('COLD_CONTROL_FOLLOWUP')).includes('line three')) return toolCallChunks('read', { file_path: 'fixture.txt' })
      return textChunks('COLD_CONTROL_RESUMED')
    }
    if (lastTool.includes('is unavailable')) return textChunks('control delivery refused')
    if (control === 'foreign') {
      if (!history.includes('control')) return textChunks('unexpected control')
      const dispatched = (options.messages ?? []).some(message => message.role === 'assistant' &&
        message.content?.some?.(block => block.type === 'tool-call' && block.name === 'subagent'))
      if (!dispatched) {
        return toolCallChunks('subagent', { name: 'control', description: 'foreign worker', prompt: 'COLD_CONTROL_PARKED\nFirst report COLD_CONTROL_PARKED. After follow-up, read fixture.txt.' })
      }
    } else if (!history.includes('continuable child(ren); each result arrives in a built-in settlement notice')) {
      const target = control === 'shell-disabled' ? { agent: 'finder' } : { category: 'quick' }
      return toolCallChunks('delegate', { ...target, name: 'control', mode: 'continuable', prompt: 'COLD_CONTROL_PARKED\nFirst report COLD_CONTROL_PARKED. After follow-up, read fixture.txt.' })
    }
    if (!history.includes('COLD_CONTROL_PARKED')) {
      const verdict = waitForMarker(history, 'COLD_CONTROL_PARKED')
      return verdict.state === 'wait' ? verdict.chunks : textChunks('control child did not park')
    }
    if (!history.includes('cold-control-parent-resume')) return textChunks('control child parked for restart')
    if (history.includes('cannot resume Weir child')) return textChunks('control delivery refused')
    if (!history.includes('message delivered to agent')) return toolCallChunks('send_message', { agent: 'control', message: 'COLD_CONTROL_FOLLOWUP' })
    const verdict = waitForMarker(history, 'COLD_CONTROL_RESUMED')
    return verdict.state === 'wait' ? verdict.chunks : textChunks(verdict.state === 'advance' ? CONTROL_RESULT : 'control child did not resume')
  }
  // The lane-bound worker (its history carries the assignment marker but never
  // the parent prompt). First turn: stand by blocked. After the resume context:
  // commit inside the lane (workdir is mandatory per the lane contract), then
  // report the terminal status.
  if (history.includes('LANE_RESUMABLE_WORKER') && !history.includes(prompt)) {
    if (history.includes('Your parent cleared your blocker')) {
      if (history.includes('LANE_WORKER_COMMITTED')) return textChunks(`STATUS: completed\nREPORT: ${DONE_MARKER}`)
      if (!history.includes('must pass workdir')) return toolCallChunks(SHELL, { command: 'git status --short', description: 'Check required lane workdir' })
      return toolCallChunks(SHELL, {
        command: 'echo lane-note > note.txt && git add note.txt && git commit -qm "lane note" && echo LANE_WORKER_COMMITTED',
        workdir: LANE_PATH,
        description: 'commit the lane note inside the lane',
      })
    }
    if (!history.includes('LANE_WORKER_DRAFT_COMMITTED')) return toolCallChunks(SHELL, {
      command: 'echo lane-draft > note.txt && git add note.txt && git commit -qm "lane draft" && echo LANE_WORKER_DRAFT_COMMITTED',
      workdir: LANE_PATH,
      description: 'Commit draft before blocking',
    })
    if (process.env.WEIR_IT_LANE_NUDGE && !history.includes('You ended without the required status report')) return textChunks('Worker has prepared the draft.')
    return textChunks(`STATUS: blocked\nREPORT: ${BLOCKED_MARKER}`)
  }
  const refusalTurn = process.env.WEIR_IT_LANE_REFUSAL
  if (refusalTurn && history.includes(refusalTurn)) {
    const attempt = history.slice(history.lastIndexOf(refusalTurn))
    if (!attempt.includes('Re-delegate through the normal supervision or worktree flow')) {
      if (attempt.includes('go-ahead granted')) return textChunks('resume failed without re-delegation guidance')
      if (refusalTurn.startsWith('blocked-message-')) return toolCallChunks('send_message', { agent: 'worker', message: 'go-ahead granted' })
      return toolCallChunks('resume_agent', { agent: 'worker', context: 'go-ahead granted' })
    }
    if (!attempt.includes('Supervised registry of this session')) return toolCallChunks('supervised_status', {})
    return textChunks(lastTool.includes('WAITING FOR ADJUDICATION') ? refusalReport : 'refused worker no longer appears blocked')
  }
  // Parent: resumed — wait for the settle-triggered host check to conclude.
  if (history.includes('Resumed supervised child')) {
    const verdict = waitForMarker(history, `lane ${LANE} landable`)
    if (verdict.state === 'wait') return verdict.chunks
    if (verdict.state === 'advance') return textChunks('parent observed the landable lane after the resume')
    return textChunks('lane-resumable landable wait exhausted')
  }
  // Parent: the implicit group started — wait for the blocked settlement
  // notice (built-in channel), then resume the worker in place.
  if (history.includes('implicit supervised group')) {
    const verdict = waitForMarker(history, BLOCKED_MARKER)
    if (verdict.state === 'wait') return verdict.chunks
    if (verdict.state === 'advance') return history.includes(resumePrompt)
      ? toolCallChunks('resume_agent', { agent: 'worker', context: 'go-ahead granted' })
      : textChunks('lane worker parked for restart')
    return textChunks('lane-resumable blocked wait exhausted')
  }
  if (lastTool.includes(`lane ${LANE}: ready`)) {
    return toolCallChunks('delegate', {
      worktree: LANE,
      tasks: [{ category: 'quick', name: 'worker', mode: 'continuable', prompt: 'LANE_RESUMABLE_WORKER\nTASK: do the lane work\nDELIVERABLE: a committed note\nSCOPE: the lane\nVERIFY: done\nSTOP WHEN: done' }],
    })
  }
  if (lastTool !== '') return textChunks(`unhandled lane-resumable tool turn: ${lastTool.slice(0, 160)}`)
  if (history.includes(prompt)) return toolCallChunks('worktree_open', { title: 'Lane resumable', scope: ['note.txt'] })
  return textChunks('unhandled lane-resumable turn')
}

function observe(obs) {
  const child = obs.transcript.includes('LANE_RESUMABLE_WORKER') && !obs.transcript.includes(prompt)
  return {
    laneResumableProbe: obs.transcript.includes(prompt),
    implicitGroupSeen: obs.transcript.includes('implicit supervised group'),
    workerBlockedSeen: obs.transcript.includes(BLOCKED_MARKER),
    coldLaneGuardSeen: obs.transcript.includes('must pass workdir'),
    resumeContextSeen: obs.transcript.includes('Your parent cleared your blocker'),
    resumeRefusalSeen: obs.transcript.includes('Re-delegate through the normal supervision or worktree flow'),
    controlChildSeen: obs.transcript.includes('COLD_CONTROL_PARKED') && !obs.transcript.includes('cold-control-parent'),
    ...(process.env.WEIR_IT_COLD_RESUME_CONTROL === 'foreign' ? { sessionId: obs.sessionId } : {}),
    workerCommittedSeen: obs.transcript.includes('LANE_WORKER_COMMITTED'),
    workerDoneSeen: obs.transcript.includes(DONE_MARKER),
    childSawLaneContract: child && obs.transcript.includes(`<lane id="${LANE}">`),
  }
}

// Run every refusal against the same real blocked worker before allowing the
// positive restart. Only the disposable profile's receipt/audit is varied.
async function exerciseRefusals(ctx, sessionId, seedTrace, boot) {
  const auditFile = join(WS, '.weir', 'audit.jsonl')
  const originalAudit = readFileSync(auditFile, 'utf8')
  const records = parseJsonlLines(originalAudit)
  const childId = records.find(r => r.type === 'weir/supervision/settle' && r.data?.report === BLOCKED_MARKER)?.data?.childId
  const home = join(ctx.IT_ROOT, 'home')
  const permissions = join(home, 'weir', 'profiles', 'weir-it', 'delegate-children', `${childId}.json`)
  const originalReceipt = readFileSync(permissions)
  const inheritance = join(home, 'weir', 'profiles', 'weir-it', 'capabilities', 'sessions', childId, 'inherited.json')
  const original = readFileSync(inheritance)
  const { revision, payload, receipts } = JSON.parse(original)
  if (payload.parent.sessionId !== sessionId) throw new Error('wrong inherited child')
  const bytes = path => existsSync(path) ? readFileSync(path).toString('base64') : null
  const parent = join(home, 'sessions')
  const childDirs = readdirSync(parent).map(entry => join(parent, entry, childId)).filter(existsSync)
  if (childDirs.length !== 1) throw new Error('expected exactly one persisted child directory')
  const ledger = join(WS, '.weir', 'worktrees', 'lanes.json')
  // Compare every generation and every frame, including native end-seed.
  const childHistory = () => Object.fromEntries(readdirSync(childDirs[0]).sort().filter(f => /^session\.v\d+\.jsonl(?:\.zstd)?$/.test(f)).map(f => {
    const bytes = readFileSync(join(childDirs[0], f))
    return [f, bytes.toString('base64')]
  }))
  const laneState = () => JSON.parse(readFileSync(ledger, 'utf8')).lanes.find(lane => lane.id === LANE)
  const gitHead = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: LANE_PATH, encoding: 'utf8' }).trim()
  const gitSubject = () => execFileSync('git', ['log', '-1', '--format=%s'], { cwd: LANE_PATH, encoding: 'utf8' }).trim()
  const spawn = records.find(r => r.type === 'weir/delegate/spawn' && r.data?.childId === childId)
  if (!spawn) throw new Error('expected a workspace spawn audit mirror')
  const remaining = records.filter(r => r !== spawn).map(r => JSON.stringify(r)).join('\n')
  const receipt = JSON.parse(originalReceipt)
  const rows = []
  try {
    for (const kind of [...REFUSAL_CASES, ...INHERITANCE_CASES, 'blocked-message']) {
      // Check the exact deletion target is this test's child receipt.
      if (receipt.childId !== childId || receipt.parentId !== sessionId || !existsSync(permissions)) throw new Error('unexpected child receipt target')
      if (kind === 'legacy') writeFileSync(permissions, JSON.stringify(spawn.data))
      else if (kind === 'malformed') writeFileSync(permissions, '{')
      else if (kind === 'contradictory') writeFileSync(permissions, JSON.stringify({
        ...receipt, readOnly: true, toolFilter: { allow: ['read'] }, worktree: { ...receipt.worktree, readOnly: true },
      }))
      else if (kind === 'no-lane-contradiction') writeFileSync(permissions, JSON.stringify({ ...receipt, worktree: null }))
      else if (kind === 'unreadable-inherited') writeFileSync(inheritance, '{')
      else if (kind === 'other-parent-inherited') writeFileSync(inheritance, JSON.stringify(encodeRecord(revision,
        { ...payload, parent: { ...payload.parent, sessionId: 'another-parent' } }, receipts)))
      else if (kind === 'missing-inherited') {
        if (bytes(inheritance) !== original.toString('base64')) throw new Error('unexpected inheritance target')
        rmSync(inheritance)
      }
      else if (kind !== 'blocked-message') rmSync(permissions)
      const audit = kind === 'aged-out'
        ? `${JSON.stringify(spawn)}\n${JSON.stringify({ padding: 'x'.repeat(256 * 1024) })}\n${remaining}\n`
        : originalAudit
      writeFileSync(auditFile, audit)
      const history = childHistory()
      const before = [bytes(permissions), bytes(inheritance)]
      const binding = laneState()
      const head = gitHead()
      const hadDraftCommit = gitSubject() === 'lane draft'
      // Each attempt's unique prompt prevents the mock from replaying the
      // previous parental verdict or previous tool result.
      const trace = join(ctx.IT_ROOT, `trace-${id}-${kind}.jsonl`)
      const input = `${kind}-${refusalPrompt}`
      const result = await boot(trace, ['--session-id', sessionId, input], { WEIR_IT_LANE_REFUSAL: input })
      const attempts = readJsonl(trace)
      rows.push({
        kind,
        originalProof: before[0] === bytes(permissions) && before[1] === bytes(inheritance),
        refused: result.code === 0 && result.stdout.includes(refusalReport) && attempts.some(r => r.resumeRefusalSeen),
        noChildWork: attempts.length > 0 && !attempts.some(r => r.resumeContextSeen || r.childSawLaneContract || r.session === childId && ['agent-created', 'inbox-inserted'].includes(r.kind)),
        historyPreserved: Object.keys(history).length > 0 && JSON.stringify(history) === JSON.stringify(childHistory()),
        lanePreserved: hadDraftCommit && binding?.state === 'working' && binding?.boundChild === childId && JSON.stringify(binding) === JSON.stringify(laneState()) && head === gitHead(),
        noHostCheck: !readJsonl(auditFile).some(r => r.type === 'weir/worktree/checked' && r.data?.lane === LANE),
        blockedFactPreserved: readJsonl(auditFile).filter(r => r.data?.childId === childId && r.type.startsWith('weir/supervision/')).at(-1)?.data?.report === BLOCKED_MARKER,
      })
      writeFileSync(permissions, originalReceipt, { mode: 0o600 })
      writeFileSync(inheritance, original, { mode: 0o600 })
      if (!Object.values(rows.at(-1)).every(Boolean)) throw new Error(`Cold refusal: ${JSON.stringify(rows.at(-1))}`)
    }
  } finally {
    writeFileSync(permissions, originalReceipt, { mode: 0o600 })
    writeFileSync(inheritance, original, { mode: 0o600 })
    writeFileSync(auditFile, originalAudit)
  }
  appendFileSync(seedTrace, JSON.stringify({ kind: REFUSAL_EVIDENCE, rows }) + '\n')
}
// Live traces only: historical controls predate the native subagent fixture.
function nativeChild(records, profile, expectedCalls) {
  const calls = records.flatMap(r => r.emittedNames ?? []).filter(name => name === 'subagent')
  const children = records.filter(r => r.kind === 'agent-created' && r.origin === 'subagent')
  const childId = children[0]?.session
  if (calls.length !== expectedCalls || children.length !== 1 || children[0].depth !== 1 || !childId) {
    throw new Error(`Expected ${expectedCalls} subagent calls and one native child; got ${calls.length} calls and ${JSON.stringify(children)}`)
  }
  if (existsSync(join(profile, 'delegate-children', `${childId}.json`)) ||
      existsSync(join(profile, 'capabilities', 'sessions', childId, 'inherited.json'))) {
    throw new Error(`Unexpected Weir receipt or inheritance for native child ${childId}`)
  }
  return childId
}
async function exerciseControls(ctx, seedTrace, boot, setPatch) {
  const rows = []
  for (const control of ['shell-disabled', 'foreign', 'non-lane-writer']) {
    const opts = { WEIR_IT_COLD_RESUME_CONTROL: control, ...(control === 'foreign' ? { WEIR_IT_COLD_RESUME_PRESET: 'it-foreign' } : {}) }
    const startTrace = join(ctx.IT_ROOT, `trace-${id}-${control}-start.jsonl`)
    const resumeTrace = join(ctx.IT_ROOT, `trace-${id}-${control}-resume.jsonl`)
    const start = await boot(startTrace, ['--json', 'cold-control-parent'], opts)
    const session = parseJsonlLines(start.stdout).find(row => row.type === 'session')?.sessionId
    if (start.code !== 0 || !session) { rows.push({ control, code: start.code }); continue }
    const started = readJsonl(startTrace)
    const profile = join(ctx.IT_ROOT, 'home', 'weir', 'profiles', 'weir-it')
    const nativeId = control === 'foreign' ? nativeChild(started, profile, 1) : null
    if (control === 'shell-disabled') setPatch([{ id: 'weir-it-settings', config: { robashEnabled: false } }])
    try {
      const resumed = await boot(resumeTrace, ['--session-id', session, 'cold-control-parent-resume'], opts)
      const restarted = readJsonl(resumeTrace)
      if (nativeId) {
        const delivered = restarted.findIndex(r => r.session === nativeId && r.type === 'user/message' &&
          r.source === 'agent-message' && r.text?.includes('COLD_CONTROL_FOLLOWUP'))
        if (nativeChild(restarted, profile, 0) !== nativeId || delivered < 0 ||
            !restarted.slice(delivered + 1).some(r => r.sessionId === nativeId && r.emittedNames?.includes('read'))) {
          throw new Error(`Expected original native child ${nativeId} to receive the follow-up and read`)
        }
      }
      const child = records => records.filter(r => r.controlChildSeen && r.tools?.length && (!nativeId || r.sessionId === nativeId))
      const initial = child(started)
      const after = child(restarted)
      rows.push({ control, resumed: resumed.code === 0 && resumed.stdout.includes(CONTROL_RESULT),
        initialShell: initial.some(r => r.tools.includes(SHELL)),
        resumedShell: after.some(r => r.tools.includes(SHELL)),
        resumedRead: after.some(r => r.tools.includes('read') && r.emittedNames?.includes('read')), })
    } finally { setPatch([]) }
  }
  appendFileSync(seedTrace, JSON.stringify({ kind: CONTROL_EVIDENCE, rows }) + '\n')
}
async function run(ctx) {
  resetWorkspaceRepo(WS)
  const trace = join(ctx.IT_ROOT, `trace-${id}.jsonl`)
  const trace2 = join(ctx.IT_ROOT, `trace-${id}-phase2.jsonl`)
  const patch = join(ctx.IT_ROOT, 'home', 'profiles', 'weir-it', 'cordis.patch.yml')
  const originalPatch = readFileSync(patch)
  const probe = fileURLToPath(new URL('../cold-resume-preset-probe.js', import.meta.url))
  const setPatch = (extra) => writeFileSync(patch, JSON.stringify([{ id: 'agent-preset-registry', disabled: false }, { insert: [{ name: probe }] }, ...extra]))
  setPatch([])
  const boot = (output, args, env = {}) => ctx.spawnHeadless(['weir-it', ...args], ctx.scenarioEnv(id, output, { WEIR_IT_COLD_RESUME_PRESET: 'weir', ...env }))
  try {
    const p1 = await boot(trace, ['--json', prompt])
    const sessionId = parseJsonlLines(p1.stdout).find(row => row.type === 'session')?.sessionId
    if (p1.code !== 0 || !sessionId) return { scenario: id, trace, ...p1 }
    await exerciseRefusals(ctx, sessionId, trace, boot)
    const p2 = await boot(trace2, ['--session-id', sessionId, resumePrompt])
    if (p2.code === 0) await exerciseControls(ctx, trace, boot, setPatch)
    if (p2.code === 0 && process.env.WEIR_IT_LANE_NUDGE) {
      const calls = readJsonl(trace).filter(row => row.kind === 'inbox-inserted' && row.text?.includes('You ended without the required status report'))
      const report = readJsonl(join(WS, '.weir', 'audit.jsonl')).find(r => r.data?.report === BLOCKED_MARKER)
      if (calls.length !== 1 || calls[0].session !== report?.data?.childId) throw new Error('Missing or repeated automatic nudge')
    }
    return { scenario: id, trace, trace2, sessionId, ...p2 }
  } finally { writeFileSync(patch, originalPatch) }
}

function assert(view) {
  // Replay-safe: every path is resolved against the VIEW's workspace.
  const ledgerFile = join(view.ws, '.weir', 'worktrees', 'lanes.json')
  const ledger = existsSync(ledgerFile) ? JSON.parse(readFileSync(ledgerFile, 'utf8')) : null
  const lane = ledger?.lanes?.find((entry) => entry.id === LANE)
  const refusals = view.records.find(record => record.kind === REFUSAL_EVIDENCE)?.rows ?? []
  for (const kind of REFUSAL_CASES) {
    const row = refusals.find(entry => entry.kind === kind)
    view.check(`${kind} evidence: refused with guidance before child work, preserving history, lane and Git HEAD`,
      row?.refused && row.noChildWork && row.historyPreserved && row.lanePreserved && row.noHostCheck && row.blockedFactPreserved, JSON.stringify(row))
  }
  const controls = view.records.find(record => record.kind === CONTROL_EVIDENCE)?.rows ?? []
  for (const control of ['shell-disabled', 'foreign', 'non-lane-writer']) {
    const row = controls.find(entry => entry.control === control)
    view.check(`${control} control: resumed read; shell stays absent only when disabled for the Weir specialist`,
      row?.resumed && row.resumedRead && row.initialShell && row.resumedShell === (control !== 'shell-disabled'), JSON.stringify(row))
  }
  // Key the worker by unique report text, never by shared audit record order.
  const audit = readJsonl(join(view.ws, '.weir', 'audit.jsonl'))
  const blockedIdx = audit.findIndex((record) => record?.type === 'weir/supervision/settle' && record?.data?.status === 'blocked' && record?.data?.report === BLOCKED_MARKER)
  const childId = blockedIdx >= 0 ? audit[blockedIdx]?.data?.childId : null
  const completedIdx = audit.findIndex((record) => record?.type === 'weir/supervision/settle' && record?.data?.status === 'completed' && record?.data?.childId === childId)
  const checkedIdxs = audit.flatMap((record, index) => (record?.type === 'weir/worktree/checked' && record?.data?.lane === LANE ? [index] : []))

  view.check('the lane settled landable and unbound after the terminal report', lane?.state === 'landable' && lane?.boundChild === null, JSON.stringify(lane))
  view.check('the lane-bound continuable dispatch rendered as the implicit supervised group', view.requests.some((r) => r.implicitGroupSeen), JSON.stringify(view.requests.map((r) => r.implicitGroupSeen)))
  view.check('the worker received the lane contract', view.requests.some((r) => r.childSawLaneContract), '')
  view.check('the blocked report reached the parent through the built-in settlement notice', view.requests.some((r) => r.workerBlockedSeen), '')
  view.check('the resume context reached the blocked worker', view.requests2.some((r) => r.resumeContextSeen), '')
  view.check('cold lane guard refused a read-only shell call missing workdir', view.requests2.some(r => r.resumeContextSeen && r.coldLaneGuardSeen))
  view.check('the worker committed inside the lane and reported completed', view.requests2.some((r) => r.workerCommittedSeen) && view.requests2.some((r) => r.workerDoneSeen), '')
  view.check(
    'the blocked report triggered NO host check: every checked audit follows the completed settle',
    blockedIdx >= 0 && completedIdx > blockedIdx && checkedIdxs.length >= 1 && checkedIdxs.every((index) => index > completedIdx),
    JSON.stringify({ blockedIdx, completedIdx, checkedIdxs }),
  )
  view.check(
    'the resume fact is audited',
    childId != null && audit.some((record) => record?.type === 'weir/supervision/resume' && record?.data?.childId === childId),
    JSON.stringify(childId),
  )
  view.check('parent observed the landable lane after the resume', view.stdout.includes('parent observed the landable lane after the resume'), view.stdout.slice(-400))
  view.check('headless run exited cleanly', view.code === 0 || view.code === null, `code=${view.code} stderr=${view.stderr.slice(-400)}`)
}

export default { id, prompt, decide, observe, run, assert }
