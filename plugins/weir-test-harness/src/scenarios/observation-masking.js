import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { blockText, textChunks, toolCallChunks, waitForMarker } from '../mock-kit.js'
import { shellToolName } from '../shell.js'
import { assertMaskingRun } from './observation-masking-assert.mjs'

export const SHELL = shellToolName()
export const READER = 'reread_observation'
export const PREFIX = '[Weir masked observation] '
export const DONE = 'MASKING_LIVE_DONE'
export const HIGH = 'MASKING_HIGH_DONE'
export const COLD = 'MASKING_COLD_DONE'
export const COLD_PROMPT = 'MASKING_COLD_REOPEN: read the original shell output by its active pointer.'
const COLD_DRIVER = 'MASKING_COLD_DRIVER: verify the persisted observation session.'
export const OLD_EDIT = 'superseded first line changed'
export const ACTIVE_EDIT = 'active first line changed'
export const CHANGED_SOURCE = 'MASKING_SOURCE_CHANGED_AFTER_CAPTURE\n'
export const ORIGINAL = 'MASKING_ORIGINAL_ONLY: café 試験\n  exact whitespace\t✓\n'
export const RECENT = 'MASKING_RECENT_ONLY'
export const RECLAIM_FLOOR = 2500
export const WINDOW = 1_000_000
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const anchor = text => /^1#[ZPMQVRWSNKTXJBYH]{2}(?=\|)/m.exec(text)?.[0]
export const pointerSeq = text => text?.startsWith(PREFIX) ? Number(/\{"seq":(\d+)\}/.exec(text)?.[1]) : NaN
export const callId = tag => `masking-${tag}`
export const fixturePath = (id, tag) => `${id}/${tag}.txt`
export const shellArgs = (id, tag) => ({
  command: SHELL === 'pwsh'
    ? `Get-Content -Raw ${fixturePath(id, tag)}${tag === 'failure' ? `,${fixturePath(id, 'missing')}; if (!$?) { exit 1 }` : ''}`
    : `cat ${fixturePath(id, tag)}${tag === 'failure' ? ` ${fixturePath(id, 'missing')}` : ''}`,
  description: `Collect the ${tag} observation`,
})

function* withUsage(chunks, high) {
  // Explicit, disjoint usage buckets: keep the served request anchor warm on
  // both routes, without touching real TokenMeter or the shared mock adapter.
  for (const chunk of chunks) yield chunk.type === 'usage'
    ? { type: 'usage', usage: { inputTokens: high ? 429_000 : 29_000, outputTokens: 60, cacheReadTokens: 20_000, cacheWriteTokens: 0 } }
    : chunk
}

function* call(tag, name, args) {
  const id = callId(tag)
  for (const chunk of toolCallChunks(name, args)) {
    if (chunk.type === 'tool-call-delta') yield { ...chunk, id }
    else if (chunk.type === 'block-end') yield { ...chunk, block: { ...chunk.block, id } }
    else yield chunk
  }
}

function decide(id, high, obs) {
  const get = tag => obs.messages.find(m => m.role === 'tool' && m.toolCallId === callId(tag))
  const output = tag => blockText(get(tag))
  const reader = tag => {
    const seq = pointerSeq(output('source'))
    return Number.isSafeInteger(seq) && obs.toolNames.includes(READER)
      ? call(tag, READER, { seq }) : textChunks('MASKING_POINTER_OR_READER_MISSING')
  }
  if (obs.transcript.includes(COLD_DRIVER)) return textChunks(COLD)
  if (obs.transcript.includes(COLD_PROMPT)) return get('cold') ? textChunks(COLD) : reader('cold')
  const read = (tag, args = {}) => call(tag, 'read', { file_path: fixturePath(id, tag), ...args })
  const shell = tag => call(tag, SHELL, shellArgs(id, tag))
  const edit = (tag, text) => {
    const pos = anchor(output(tag))
    return pos ? call(`${tag}-edit`, 'hash_edit', { file_path: fixturePath(id, tag), edits: [{ op: 'replace', pos, text }] })
      : textChunks(`MASKING_NO_ANCHOR_${tag}`)
  }
  if (!get('early')) return shell('early')
  // Two active read anchors contribute to the early cut's cost but not its reclaim.
  if (!get('ballast-a')) return read('ballast-a')
  if (!get('ballast-b')) return read('ballast-b')
  if (!get('superseded')) return read('superseded')
  if (!get('superseded-edit')) return edit('superseded', OLD_EDIT)
  if (!get('source')) return shell('source')
  if (!get('active')) return read('active')
  if (!get('failure')) return shell('failure')
  for (let i = 1; i <= 5; i++) {
    const tag = `age-${i}`
    if (!get(tag)) return call(tag, 'read', { file_path: fixturePath(id, 'age'), offset: i, limit: 1 })
  }
  if (!get('recent')) return shell('recent')
  const ready = waitForMarker(obs.transcript, RECENT)
  if (ready.state === 'wait') return ready.chunks
  if (ready.state === 'exhausted') return textChunks('MASKING_RECENT_MARKER_MISSING')
  if (high) return textChunks(HIGH)
  if (!get('on')) return reader('on')
  if (!get('off')) return reader('off')
  if (!get('rejected')) return call('rejected', READER, { seq: 0 })
  if (!get('active-edit')) return edit('active', ACTIVE_EDIT)
  return textChunks(DONE)
}

const observe = obs => ({ sessionId: obs.sessionId })

function seed(ws, id) {
  mkdirSync(join(ws, id), { recursive: true })
  const write = (tag, text) => writeFileSync(join(ws, fixturePath(id, tag)), text)
  for (const [tag, lines] of [['superseded', 102], ['active', 43], ['ballast-a', 107], ['ballast-b', 107]]) {
    write(tag, `${tag} first line\n` + 'fixture observation from a deterministic read payload 71ae\n'.repeat(lines))
  }
  write('age', 'MASKING_AGE_ONE\nMASKING_AGE_TWO\nMASKING_AGE_THREE\nMASKING_AGE_FOUR\nMASKING_AGE_FIVE\n')
  for (const [tag, prefix, lines] of [['early', 'MASKING_EARLY_ONLY', 75],
    ['source', ORIGINAL, 285], ['failure', 'MASKING_FAILURE_ONLY', 65], ['recent', RECENT, 65]]) {
    write(tag, `${prefix}\n` + `stable output ${tag} 75b9\n`.repeat(lines))
  }
}

export function createMaskingScenario(id, high = false) {
  const prompt = 'Observation masking acceptance: run the recorded-output and active-anchor script.'
  const env = { WEIR_IT_WINDOW: String(WINDOW) }
  async function run(driver) {
    seed(join(driver.IT_ROOT, 'ws'), id)
    const live = await driver.runProductionPreset({ id, prompt, env }, 'weir', 'scenarios/observation-masking-probe.mjs')
    const records = readFileSync(live.trace, 'utf8').trim().split('\n').map(JSON.parse)
    const sessionId = records.find(row => row.kind === 'production-preset-selected')?.session
    if (high || !sessionId || live.code !== 0) return { ...live, sessionId }

    // A different CLI process adopts the flushed persisted Session, with the
    // disabled setting still saved in the isolated profile. Read via the tool.
    const trace2 = join(driver.IT_ROOT, 'trace-observation-masking-cold.jsonl')
    const cold = await driver.spawnHeadless(['weir-it-weir', COLD_DRIVER],
      driver.scenarioEnv(id, trace2, { ...env, WEIR_IT_MASKING_COLD: sessionId }))
    return { ...live, trace2, code: cold.code, stdout: live.stdout + cold.stdout, stderr: live.stderr + cold.stderr, sessionId }
  }
  return { id, prompt, decide: (_options, obs) => withUsage(decide(id, high, obs), high), observe, run,
    assert: view => assertMaskingRun(view, id, high) }
}

export default createMaskingScenario('observation-masking')
