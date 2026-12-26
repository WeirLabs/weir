// The real CLI owns the tools, prompt assembly, delegation and cold reads.
// Only the model decisions are scripted. The off phase reads the same populated store.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, win32 } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { blockText, textChunks, toolCallChunks } from '../mock-kit.js'
import { parseJsonlLines, readJsonl } from '../jsonl.js'

const id = 'taste-injection'
const prompt = 'TASTE_SEED: Remember these three scripted preferences.'
const follow = 'TASTE_FOLLOW: Verify the stored preferences.'
const disabled = 'TASTE_DISABLED: Verify that learning is off.'
const heading = '# User Preferences & Taste (Active)'
const entries = [
  { when: 'Designing neutral panels', prefer: 'Hairline neutral borders', over: 'Heavy boxes', because: 'Subtle dividers preserve visual hierarchy', categories: ['ui'], tier: 'hot' },
  { when: 'Replacing an internal interface', prefer: 'Single-channel hard replacement', over: 'Dual-channel compatibility', because: 'One contract simplifies ownership', categories: ['architecture'], tier: 'auto', scope: 'workspace' },
  { when: 'Documenting a border token', prefer: 'A hairline example in the appendix', over: 'An example in the main text', because: 'Keep the introduction short', categories: ['ui'], tier: 'warm' },
]
const searches = [
  { query: 'hairline', expected: [entries[0].prefer, entries[2].prefer] },
  { query: 'ownership', expected: [entries[1].prefer] },
]
const childMarker = category => `TASTE_CHILD_${category.toUpperCase()}`

// Native records expected from this fixture's root turns and delegated sessions.
const nativeLogTypes = new Set([
  'agent/inbox/spliced', 'approval/policy', 'model/selection', 'permission/preset', 'sandbox/mode',
  'session', 'session/end-seed', 'session/title', 'session/title-llm-request', 'subagent/catalog', 'subagent/descriptor',
  'request/context', 'request/header', 'turn/start', 'turn/end', 'step/start', 'step/end',
  'system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/call', 'tool/result',
])

function childOf(obs) {
  if (obs.transcript.includes(prompt) || obs.system.includes('You classify a user prompt')) return null
  return ['visual', 'deep'].find(category => obs.transcript.includes(childMarker(category))) ?? null
}

function recallResults(obs) {
  return obs.messages.filter(m => m.role === 'tool').flatMap(message => {
    try {
      const found = JSON.parse(blockText(message))
      return Array.isArray(found) && found.every(entry => typeof entry.prefer === 'string')
        ? [found.map(entry => entry.prefer).sort()] : []
    } catch { return [] }
  })
}

const systemMessages = obs => [obs.system, ...obs.messages.filter(m => m.role === 'system').map(blockText)]

function recordSeedRequest(obs) {
  const path = process.env.WEIR_IT_TASTE_SEED_WIRE
  if (!path || !obs.messages.some(message => message.role === 'user' && blockText(message) === prompt)) return
  // Only the scenario's model steps reach decide(); mock sidecars are handled separately.
  appendFileSync(path, JSON.stringify({
    systemDigest: createHash('sha256').update(JSON.stringify(systemMessages(obs))).digest('hex'),
    tasteDeltaCount: obs.messages.filter(m => m.role === 'user' && m.source?.kind === 'weir-taste-delta').length,
  }) + '\n')
}

function decide(_options, obs) {
  const child = childOf(obs)
  if (child) return textChunks(`${childMarker(child)}_DONE`)
  const history = obs.transcript
  if (history.includes(disabled)) return textChunks('TASTE_DISABLED_DONE')
  if (history.includes(follow)) return textChunks('TASTE_FOLLOW_DONE')
  recordSeedRequest(obs)
  const saved = history.match(/tool:\nPreference saved \(/g)?.length ?? 0
  if (saved < entries.length) {
    if (obs.lastTool && !obs.lastTool.startsWith('Preference saved (')) return textChunks('TASTE_SEED_FAILED')
    return toolCallChunks('taste_remember', entries[saved])
  }
  const recalled = recallResults(obs).length
  if (recalled < searches.length) {
    if (!obs.lastTool.startsWith('Preference saved (') && recalled === 0) return textChunks('TASTE_RECALL_FAILED')
    const { query } = searches[recalled]
    return toolCallChunks('taste_recall', { query })
  }
  for (const category of ['visual', 'deep']) {
    const marker = childMarker(category)
    if (history.includes(`${marker}_DONE`)) continue
    if (obs.lastTool.includes('No such') || history.includes(`[${marker}]`)) return textChunks('TASTE_DELEGATE_FAILED')
    return toolCallChunks('delegate', {
      category, task_summary: `Inspect ${category} taste slice`,
      prompt: `[${marker}]\nTASK: Reply with ${marker}_DONE.\nDELIVERABLE: The marker line.\nSCOPE: No edits.\nVERIFY: The reply contains the marker.\nSTOP WHEN: The marker is sent.`,
    })
  }
  return textChunks('TASTE_SEED_DONE')
}

function observe(obs) {
  const system = systemMessages(obs).filter(Boolean).join('\n')
  // RC1 appends section replacements, including an explicit empty block when
  // learning is disabled. Earlier instructions remain in the transcript.
  const updates = obs.messages.filter(m => m.role === 'system').flatMap(m =>
    (m.source?.sections ?? []).filter(section => section.name === 'weir:taste')
      .map(section => ({ text: m.content[section.contentIndex]?.text, notice: section.noticeIndex?.some(i => m.content[i]?.text) })))
  const latest = updates.at(-1)
  return {
    tasteChild: childOf(obs),
    tasteTurn: obs.messages.filter(m => m.role === 'user').map(blockText)
      .findLast(text => text.startsWith('TASTE_FOLLOW:') || text.startsWith('TASTE_DISABLED:')) ?? null,
    tasteCard: latest?.text,
    tasteNotice: latest?.notice,
    tasteSlice: system.match(/<User_Taste_Slice>[^]*?<\/User_Taste_Slice>/)?.[0] ?? '',
    tasteProse: entries.filter(entry => system.includes(entry.prefer)).map(entry => entry.prefer),
    hasTasteHeading: system.includes('# User Preferences & Taste'),
    hasDoctrine: system.includes('Orchestration Doctrine'),
    recallResults: recallResults(obs),
  }
}

async function run(ctx) {
  const trace = join(ctx.IT_ROOT, `trace-${id}.jsonl`)
  const trace2 = join(ctx.IT_ROOT, `trace-${id}-followup.jsonl`)
  const env = { WEIR_IT_TASTE: '1', WEIR_IT_TASTE_DISABLED: '0' }
  const seedWire = join(ctx.IT_ROOT, 'taste-seed-wire.jsonl')
  writeFileSync(seedWire, '')
  const seed = await ctx.spawnHeadless(['weir-it', '--json', prompt], ctx.scenarioEnv(id, trace, { ...env, WEIR_IT_TASTE_SEED_WIRE: seedWire }))
  const sessionId = parseJsonlLines(seed.stdout).find(entry => entry?.type === 'session')?.sessionId
  const followups = []
  if (sessionId && seed.code === 0 && seed.stdout.includes('TASTE_SEED_DONE')) {
    for (const message of [`${follow} (first turn)`, `${follow} (second turn)`, disabled]) {
      const off = message === disabled
      followups.push(await ctx.spawnHeadless(['weir-it', '--session-id', sessionId, message],
        ctx.scenarioEnv(id, trace2, { ...env, WEIR_IT_TASTE_CAPTURE: '1', WEIR_IT_TASTE_READY_BASELINE: '1', WEIR_IT_TASTE_DISABLED: off ? '1' : '0' })))
    }
  }
  const boots = [seed, ...followups]
  const report = { boots: boots.map(({ code, stdout }) => ({ code, seed: stdout.includes('TASTE_SEED_DONE'), follow: stdout.includes('TASTE_FOLLOW_DONE'), off: stdout.includes('TASTE_DISABLED_DONE') })) }
  report.seedRequests = readJsonl(seedWire)
  const home = join(ctx.IT_ROOT, 'home')
  const dbPath = join(home, 'weir', 'profiles', 'weir-it', 'taste', 'taste.db')
  if (existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      report.entries = db.prepare('SELECT prefer_text, tier, status, user_locked, recall_count FROM taste_entries').all()
      report.slices = db.prepare('SELECT child_id, slice FROM child_taste_slices').all()
    } finally { db.close() }
  }
  const sessionIds = readJsonl(trace).filter(record => record.kind === 'agent-created').map(record => record.session)
  const sessionsRoot = join(home, 'sessions')
  report.logs = []
  if (existsSync(sessionsRoot)) {
    for (const file of readdirSync(sessionsRoot, { recursive: true })) {
      const session = sessionIds.find(sessionId => file.endsWith(join(sessionId, 'session.v4.jsonl.zstd')))
      if (!session) continue
      const dump = join(ctx.IT_ROOT, `taste-session-${session}.jsonl`)
      execFileSync(process.execPath, [join(ctx.WS_ROOT, 'scripts', 'dump-session.mjs'), join(sessionsRoot, file), dump], { stdio: 'pipe' })
      const events = parseJsonlLines(readFileSync(dump, 'utf8'))
      report.logs.push({ session, types: [...new Set(events.map(event => event.type).filter(Boolean))].sort() })
      if (session === sessionId) {
        const firstTurnEnd = events.findIndex(event => event.type === 'turn/end')
        if (firstTurnEnd !== -1) {
          const seedEvents = events.slice(0, firstTurnEnd + 1)
          report.seedSystemEvents = seedEvents.filter(event => event.type === 'system/message')
            .map(event => ({ seq: event.seq, surfaceOp: event.surfaceOp }))
          report.seedStepCount = seedEvents.filter(event => event.type === 'step/start').length
        }
      }
    }
  }
  writeFileSync(join(ctx.IT_ROOT, 'taste-report.json'), JSON.stringify(report, null, 2) + '\n')
  return { scenario: id, trace, trace2, sessionId, code: boots.find(boot => boot.code !== 0)?.code ?? 0,
    stdout: boots.map(boot => boot.stdout).join('\n'), stderr: boots.map(boot => boot.stderr).join('\n') }
}

function assert(run) {
  const report = JSON.parse(readFileSync(join(run.ws, '..', 'taste-report.json'), 'utf8'))
  const { check } = run
  check('all four real CLI boots completed (seed, two cold follow-ups, off)', run.code === 0 && report.boots.length === 4 &&
    report.boots[0].seed && report.boots[1].follow && report.boots[2].follow && report.boots[3].off, JSON.stringify(report.boots))
  const saved = run.requests.filter(r => r.emittedNames.includes('taste_remember'))
  check('taste_remember saved all three explicit preferences as active, locked entries', saved.length === 3 && report.entries?.length === 3 && entries.every(entry =>
    report.entries.some(row => row.prefer_text === entry.prefer && row.tier === entry.tier && row.status === 'active' && row.user_locked === 1)), JSON.stringify(report.entries))
  const { seedRequests } = report
  const digests = [...new Set(seedRequests.map(r => r.systemDigest))]
  check('Boot 1 root requests reuse exactly one system prompt across all steps', seedRequests.length === report.seedStepCount &&
    seedRequests.length > saved.length && digests.length === 1 && Boolean(digests[0]), JSON.stringify({ requests: seedRequests.length, steps: report.seedStepCount, digests }))
  check('Boot 1 root log has one initial system message and no rewrites or duplicate prompts',
    report.seedSystemEvents?.length === 1 && report.seedSystemEvents[0].surfaceOp === 'append', JSON.stringify(report.seedSystemEvents))
  check('Boot 1 does not repeat taste_remember writes as tail reminders', seedRequests.length > saved.length &&
    seedRequests.every(r => r.tasteDeltaCount === 0), JSON.stringify(seedRequests.map(r => r.tasteDeltaCount)))
  const recalled = run.requests.find(r => r.recallResults.length === searches.length)?.recallResults
  check('taste_recall returns exact FTS hits, including the warm preference', JSON.stringify(recalled) === JSON.stringify(searches.map(search => [...search.expected].sort())), JSON.stringify(recalled))
  check('FTS hits each increment recall_count once', report.entries?.length === 3 && report.entries.every(row => row.recall_count === 1), JSON.stringify(report.entries))
  const followups = run.requests2.filter(r => r.tasteTurn?.startsWith(follow) && r.tools.includes('taste_recall'))
  const first = followups.find(r => r.tasteTurn.includes('first turn'))
  const second = followups.find(r => r.tasteTurn.includes('second turn'))
  check('root Tier 1 system prompt includes the hot and auto preferences, not warm', Boolean(first?.tasteCard?.startsWith(heading)) &&
    first.tasteCard.includes(entries[0].prefer) && first.tasteCard.includes(entries[1].prefer) && !first.tasteProse.includes(entries[2].prefer), first?.tasteCard)
  check('Tier 1 card is byte-identical across consecutive turns without a store change', Boolean(first?.tasteCard) && first.tasteCard === second?.tasteCard, second?.tasteCard)
  for (const [index, category] of ['visual', 'deep'].entries()) {
    const child = run.requests.find(r => r.tasteChild === category && r.purpose === 'main')
    check(`${category} child sees only its own category slice, no parent card or doctrine`, Boolean(child?.tasteSlice.includes(entries[index].prefer)) &&
      child.tasteProse.length === 1 && !child.hasDoctrine && !child.hasTasteHeading, JSON.stringify(child))
    check(`${category} child has a real tool catalog without taste_remember`, child?.tools.length > 0 && !child.tools.includes('taste_remember'), JSON.stringify(child?.tools))
  }
  const audit = readJsonl(join(run.ws, '.weir', 'audit.jsonl'))
  const taste = audit.filter(row => row.type?.startsWith('weir/taste/') && row.session === run.sessionId)
  const spawns = audit.filter(row => row.type === 'weir/delegate/spawn' && row.session === run.sessionId)
  const prose = entries.flatMap(entry => [entry.when, entry.prefer, entry.over, entry.because])
  const strings = value => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : []
  const hasProse = row => prose.some(text => JSON.stringify(row).includes(text))
  check('remember and recall audit facts contain no preference text or absolute paths', run.sessionId &&
    taste.filter(row => row.type === 'weir/taste/remember').length === 3 && taste.filter(row => row.type === 'weir/taste/recall').length === 2 &&
    taste.every(row => !hasProse(row) && strings(row).every(text => !isAbsolute(text) && !win32.isAbsolute(text) && !text.includes(run.ws))), JSON.stringify(taste))
  check('spawn facts carry only opaque taste slice IDs backed by private snapshots', spawns.length === 2 && report.slices?.length === 2 && spawns.every(row => !hasProse(row) &&
    report.slices.some(slice => slice.child_id === row.data?.tasteSliceId && slice.slice.includes('<User_Taste_Slice>'))), JSON.stringify(spawns.map(row => row.data?.tasteSliceId)))
  check('root and both child durable session logs contain native turn events and no custom events', report.logs.length === 3 &&
    report.logs.every(log => log.types.includes('turn/end') && log.types.every(type => nativeLogTypes.has(type))), JSON.stringify(report.logs))
  const off = run.requests2.find(r => r.tasteTurn === disabled && r.tools.includes('taste_remember'))
  check('disabled with populated store: previous card is superseded by an empty section and taste_recall is absent',
    off?.tasteCard === '' && off.tasteNotice && !off.tools.includes('taste_recall'), JSON.stringify(off))
}

export default { id, prompt, decide, observe, run, assert }
