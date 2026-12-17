import { isDeepStrictEqual as equal } from 'node:util'
import { fileURLToPath } from 'node:url'
import { blockText, textChunks, toolCallChunks } from '../mock-kit.js'

const id = 'managed-editor-sandbox'
const prompt = `${id}:owner`
const pair = { sandbox_permissions: 'workspace-write', justification: 'Update the isolated fixture.' }
const anchors = /^(1#[ZPMQVRWSNKTXJBYH]{2})\| alpha\n2#[ZPMQVRWSNKTXJBYH]{2}\| keep$/m

function* call(callId, name, args) {
  for (const chunk of toolCallChunks(name, args)) {
    if (chunk.type === 'tool-call-delta') chunk.id = callId
    if (chunk.type === 'block-end') chunk.block.id = callId
    yield chunk
  }
}

function decide(options, obs) {
  const results = obs.messages.filter(m => m.role === 'tool')
  const step = results.length
  if (obs.messages.filter(m => m.role === 'assistant').length !== step) return textChunks('Done')
  const key = `${obs.sessionId}-${step}`
  if (obs.transcript.includes(prompt) && !step) return call(key, 'run_editor_probe', {})
  if (obs.transcript.includes(`${id}:exercise`)) {
    if (!step) return call(key, 'write', { file_path: 'create.txt', content: 'new\n', ...pair })
    if (step === 1) return call(key, 'read', { file_path: 'edit.txt' })
    const lines = anchors.exec(blockText(results[1]))
    if (lines && step === 2) return call(key, 'hash_edit', { file_path: 'edit.txt', edits: [{ op: 'replace', pos: lines[1], text: 'beta' }], ...pair })
    if (lines && step === 3) return call(key, 'write', { file_path: 'echo.txt', content: lines[0], ...pair })
  }
  return textChunks('Done')
}

function observe(obs) {
  const tool = obs.messages.findLast(m => m.role === 'tool')
  return { sessionId: obs.sessionId,
    // Schema proves the request surface; the echo rejection below distinguishes Weir from stock.
    managedToolInRequest: obs.toolDefs.filter(t => t.name === 'write').map(({ parameters }) =>
      parameters?.type === 'object' && ['file_path', 'content', 'sandbox_permissions', 'justification']
        .every(key => Object.hasOwn(parameters.properties ?? {}, key))),
    managedResult: tool && { callId: tool.toolCallId, text: blockText(tool), error: !!tool.isError } }
}

async function run(driver) {
  const scenario = { id, prompt, env: { DSH_PERMISSION_MODE: 'danger-full-access' } }
  const probe = fileURLToPath(new URL('./managed-editor-sandbox-probe.mjs', import.meta.url))
  const boot = preset => driver.runProductionPreset(scenario, preset, 'preset-delegation-surface-probe.js', [{ id: 'editor-probe', name: probe }])
  const first = await boot('weir')
  const second = await boot('weir-creative')
  const code = first.code === 0 && second.code === 0 ? 0 : 1
  return { ...first, trace2: second.trace, code, stderr: first.stderr + second.stderr }
}

function assert(run) {
  run.check('both production runs exited cleanly', run.code === 0, run.stderr.slice(-1000))
  for (const [preset, records] of [['weir', run.records], ['weir-creative', run.records2]]) {
    const check = (label, ok) => run.check(`${preset}: ${label}`, ok)
    const roots = records.filter(r => r.kind === 'editor')
    const [root] = roots
    check('fresh production root completed', roots.length === 1 && root.session && root.preset === preset && root.selected === preset &&
      equal(root.turns, ['completed']) && records.some(r => r.kind === 'production-preset-selected' && r.preset === preset && r.session !== root.session))
    if (!root) continue
    check('full access, never, no policy changes or approvals', root.scoped && root.mode === 'danger-full-access' && root.approval === 'never' && equal(root.policyEvents, []))
    const requests = records.filter(r => r.sessionId === root.session && r.purpose === 'main')
    check('one sandbox-aware writer throughout', requests.length === 5 && requests.every(r =>
      r.tools?.filter(name => name === 'write').length === 1 && equal(r.managedToolInRequest, [true])))
    const tools = root.tools ?? []
    check('four calls and four results', tools.length === 8)
    const lines = anchors.exec(tools[3]?.text)
    const cases = [
      ['write', { file_path: 'create.txt', content: 'new\n' }, /^Created file: .*create\.txt/],
      ['read', { file_path: 'edit.txt' }, anchors],
      ['hash_edit', { file_path: 'edit.txt', edits: [{ op: 'replace', pos: lines?.[1], text: 'beta' }] }, /^hash_edit applied 1 op\(s\).*\n-alpha\n\+beta/s],
      ['write', { file_path: 'echo.txt', content: lines?.[0] }, /write: anchor echo/],
    ]
    cases.forEach(([name, args, pattern], i) => {
      const callId = `${root.session}-${i}`
      const result = tools[2 * i + 1]
      if (name !== 'read') {
        const justification = tools[2 * i]?.args?.justification
        check(`${args.file_path} nonblank reason`, typeof justification === 'string' && /\S/.test(justification))
        Object.assign(args, { sandbox_permissions: 'workspace-write', justification })
      }
      check(`${args.file_path} ${name} arguments`, equal(requests[i]?.emittedNames, [name]) &&
        equal(tools[2 * i], { type: 'tool/call', callId, name, args }))
      check(`${args.file_path} ${name} result reached next request`, result?.type === 'tool/result' && result.callId === callId &&
        result.error === (i === 3) && pattern.test(result.text) && equal(requests[i + 1]?.managedResult, { callId, text: result.text, error: result.error }))
    })
    check('final bytes and rejected echo', root.created === 'new\n' && root.edited === 'beta\nkeep\n' && root.echo === null)
  }
}

export default { id, prompt, decide, observe, run, assert }
