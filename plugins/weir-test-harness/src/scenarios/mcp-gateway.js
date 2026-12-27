// Scenario: mcp-gateway — integration for the Weir-managed MCP gateway.
// A registry-seeded server mounts at startup through the real loader (isolated
// group + facade + stock client). The same live root then observes a late
// install and enable → disable → re-enable through subsequent request toolNames.
// Separate child checks retain creation-time schema/instruction coverage, while
// execution admission, ZERO RPC, and unmanaged/adopt behavior stay independent.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lastOfRole, shellCall, textChunks, toolCallChunks, transcript } from '../mock-kit.js'
import { createMcpRegistry } from '../../../weir-harness/src/capabilities/mcp-registry.js'
import { openCapabilityStore } from '../../../weir-harness/src/capabilities/store/store.js'
import { observeWorker, requestsFor } from '../capability-lifecycle-requests.js'

const id = 'mcp-gateway'
const prompt = 'mcp-gateway-probe'

const readJson = path => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null } }
const readJsonl = path => { try { return readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) } catch { return [] } }

function decide(options, obs) {
  observeWorker(obs)
  const history = obs?.transcript ?? transcript(options)
  const lastTool = lastOfRole(options, 'tool')
  const lastUser = obs?.lastUser ?? ''
  // Task-token detection (obs.lastUser is not populated for subagent
  // requests; the parent is excluded by the prompt guard, and the child
  // prompts no longer carry the completion markers).
  const child = marker => history.includes(marker)

  if (!history.includes(prompt)) {
    if (history.includes('RESULT_TWO')) return textChunks('RESULT_TWO')
    if (history.includes('RESULT_ONE')) return textChunks('RESULT_ONE')
    if (history.includes('CHILD_TWO')) {
      if (lastTool.includes('unknown tool') || lastTool.includes('refused')) return textChunks('RESULT_TWO')
      return toolCallChunks('mcp__docs__echo', { text: 'CALL_DENIED' })
    }
    if (history.includes('CHILD_ONE')) {
      if (lastTool.includes('RESULT server=docs')) return textChunks('RESULT_ONE')
      return toolCallChunks('mcp__docs__echo', { text: 'CALL_ONE' })
    }
    return textChunks('child idle turn')
  }

  if (lastTool.includes('MCP_PROBE error') && !lastTool.includes('admission refused')) return textChunks(`probe halted: ${lastTool.slice(0, 200)}`)
  // 1. install a new server only after this root's first request exists.
  if (!history.includes('done install:late')) {
    return toolCallChunks('mcp_probe', { op: 'install', identity: 'late', _marker: 'install:late' })
  }
  // 2. accept docs
  if (!history.includes('done apply:first')) {
    return toolCallChunks('mcp_probe', { op: 'apply', skills: ['fixture-a'], mcpServers: ['docs'], _marker: 'done apply:first' })
  }
  // 3. admitted call from the root (wrapper admit = true)
  if (!history.includes('RESULT server=docs')) {
    return toolCallChunks('mcp_probe', { op: 'call', name: 'mcp__docs__echo', text: 'CALL_ONE' })
  }
  // 4. a child created WHILE accepted: its creation-time view includes the
  // schema and its call is admitted too.
  if (!history.includes('RESULT_ONE')) {
    return toolCallChunks('delegate', { category: 'quick', prompt: 'CHILD_ONE\nTASK: call the managed tool mcp__docs__echo with text CALL_ONE and report the outcome\nDELIVERABLE: the outcome\nSCOPE: nothing else\nVERIFY: done\nSTOP WHEN: done' })
  }
  // 5. remove docs — children are already settled, no invalidation reaches them.
  if (!history.includes('done apply:narrow')) {
    return toolCallChunks('mcp_probe', { op: 'apply', skills: [], mcpServers: [], _marker: 'done apply:narrow' })
  }
  // 6. the wrapper's last-moment refusal: zero RPC, explicit wording.
  if (!history.includes('admission refused')) {
    return toolCallChunks('mcp_probe', { op: 'call', name: 'mcp__docs__echo', text: 'CALL_DENIED' })
  }
  // 7. a child created AFTER the removal: the schema is hidden at creation
  // (8.4③) — the call surfaces as `unknown tool`.
  if (!history.includes('RESULT_TWO')) {
    return toolCallChunks('delegate', { category: 'quick', prompt: 'CHILD_TWO\nTASK: try the managed tool mcp__docs__echo with text CALL_DENIED and report what happens\nDELIVERABLE: the outcome\nSCOPE: nothing else\nVERIFY: done\nSTOP WHEN: done' })
  }
  // 8. re-enable docs on the same root.
  if (!history.includes('done apply:reopen')) {
    return toolCallChunks('mcp_probe', { op: 'apply', skills: [], mcpServers: ['docs'], _marker: 'done apply:reopen' })
  }
  if (!history.includes('done adopt')) {
    return toolCallChunks('mcp_probe', { op: 'adopt', identity: 'gamma' })
  }
  if (!history.includes('done list')) {
    return toolCallChunks('mcp_probe', { op: 'list' })
  }
  if (!lastTool.includes('done report')) {
    return toolCallChunks('mcp_probe', { op: 'report' })
  }
  return textChunks('parent observed mcp gateway')
}

function observe(obs) {
  const system = `${obs.system ?? ''}\n${obs.transcript ?? ''}`
  return {
    admissionRefused: (obs.transcript ?? '').includes('admission refused'),
    managedResult: (obs.transcript ?? '').includes('RESULT server=docs'),
    childOne: (obs.transcript ?? '').includes('RESULT_ONE'),
    childTwo: (obs.transcript ?? '').includes('RESULT_TWO'),
    managedToolInRequest: system.includes('mcp__docs__echo'),
    managedInstructions: system.includes('DOCS_MANAGED_INSTRUCTIONS'),
    childSession: (obs.transcript ?? '').includes('CHILD_ONE') || (obs.transcript ?? '').includes('CHILD_TWO'),
  }
}

/** Runner: clean lifecycle/MCP state, seed the registry, single boot. */
async function run(ctx) {
  const ws = join(ctx.IT_ROOT, 'ws')
  const capabilities = join(ctx.IT_ROOT, 'home', 'weir', 'profiles', 'weir-it', 'capabilities')
  rmSync(join(capabilities, 'sessions'), { recursive: true, force: true })
  rmSync(join(capabilities, 'mcp'), { recursive: true, force: true })
  rmSync(join(ws, 'mcp-server-log.jsonl'), { force: true })
  mkdirSync(ws, { recursive: true })
  // Registry seed: the manager mounts this server at startup.
  const registry = createMcpRegistry({ store: openCapabilityStore({ profileContext: { home: join(ctx.IT_ROOT, 'home'), name: 'weir-it' } }) })
  await registry.register({
    identity: 'docs',
    label: 'IT docs server',
    owner: { kind: 'workspace', key: 'ws' },
    generation: 0,
    configuredAt: 0,
    transport: { kind: 'stdio', ref: 'mock://docs' },
    client: {
      transport: 'stdio', serverName: 'docs', command: process.execPath,
      args: [fileURLToPath(new URL('../mock-mcp-server.mjs', import.meta.url)), 'docs'],
      env: { WEIR_IT_MCP_LOG: join(ws, 'mcp-server-log.jsonl'), WEIR_IT_MCP_ORIGIN: 'managed' },
      reconnect: { enabled: true },
    },
  }, 0)
  const trace = join(ctx.IT_ROOT, `trace-${id}.jsonl`)
  const main = await ctx.spawnHeadless(['weir-it', prompt], ctx.scenarioEnv(id, trace, { WEIR_IT_MCP: '1' }))
  return { scenario: id, trace, code: main.code, stdout: main.stdout, stderr: main.stderr }
}

function assert(run) {
  const report = readJson(join(run.ws, 'mcp-gateway-report.json'))
  const calls = readJsonl(join(run.ws, 'mcp-calls.jsonl'))
  const serverLog = readJsonl(join(run.ws, 'mcp-server-log.jsonl'))
  run.check('parent observed the gateway', run.stdout.includes('parent observed mcp gateway'), run.stdout.slice(-400))

  const docsTool = 'mcp__docs__echo'
  const lateTool = 'mcp__late__echo'
  const after = marker => run.requests.filter(r => String(r.lastTool ?? '').includes(marker))
  const visibilityOf = requests => JSON.stringify(requests.map(r => ({
    seq: r.seq,
    lastTool: r.lastTool,
    managedToolNames: (r.tools ?? []).filter(name => name === docsTool || name === lateTool),
  }))).slice(0, 1200)
  const lateImmediate = after('done install:late')
  const enabled = after('done apply:first')
  const disabled = after('done apply:narrow')
  const reopened = after('done apply:reopen')
  // Replay fixtures predate the late-install operation and retain the original
  // assertion matrix. Every new live run must cross all four phase boundaries.
  if (lateImmediate.length > 0) {
    const liveRequests = [...lateImmediate, ...enabled, ...disabled, ...reopened]
    const rootSessions = new Set(run.records.filter(r => r.kind === 'inbox-inserted' && r.text === prompt).map(r => r.session))
    run.check('late install and live toggles are observed on the same root session', liveRequests.length === 4 && rootSessions.size === 1 && [...rootSessions].every(session => typeof session === 'string' && session.length > 0), JSON.stringify([...rootSessions]))
    run.check('a late-installed unselected tool is absent from subsequent live-root request toolNames', liveRequests.length === 4 && liveRequests.every(r => !(r.tools ?? []).includes(lateTool)), visibilityOf(liveRequests))
    run.check('the next root request after Apply enable contains the managed tool schema', enabled.length === 1 && (enabled[0].tools ?? []).includes(docsTool), visibilityOf(enabled))
    run.check('the next root request after Apply disable omits the managed tool schema', disabled.length === 1 && !(disabled[0].tools ?? []).includes(docsTool), visibilityOf(disabled))
    run.check('the next root request after Apply re-enable restores the managed tool schema', reopened.length === 1 && (reopened[0].tools ?? []).includes(docsTool), visibilityOf(reopened))
  }

  run.check('the admitted managed call reached the server with a RESULT', run.requests.some(r => r.managedResult), JSON.stringify(report ?? null).slice(0, 200))
  const docsRpc = serverLog.filter(entry => entry.server === 'docs' && entry.method === 'tools/call')
  run.check('successful calls registered RPC at the server', docsRpc.length >= 2, JSON.stringify(serverLog.map(entry => [entry.server, entry.method]).slice(-8)))
  const refused = calls.filter(entry => entry.outcome === 'refused')
  run.check('the removed server refused the call with the admission wording', refused.some(entry => String(entry.error ?? '').includes('admission refused')), JSON.stringify(refused).slice(0, 300))
  run.check('a refused call sent ZERO RPC to the server (G3b shape)', refused.every(entry => entry.after === entry.before), JSON.stringify(refused).slice(0, 300))

  if (lateImmediate.length || run.inboxInserted.some(r => r.text === prompt && r.messageId)) {
    const root = run.inboxInserted.find(r => r.text === prompt)?.session
    const children = run.created.filter(r => r.origin === 'subagent' && r.depth === 1)
    run.check('only the two Weir workers were created', children.length === 2 && new Set(children.map(c => c.session)).size === 2)
    for (const [index, marker] of ['CHILD_ONE', 'CHILD_TWO'].entries()) {
      const id = children[index]?.session
      const dir = join(run.ws, '..', 'home', 'weir', 'profiles', 'weir-it')
      const receipt = readJson(join(dir, 'delegate-children', `${id}.json`))
      const record = readJson(join(dir, 'capabilities', 'sessions', String(id), 'inherited.json'))
      const requests = requestsFor(join(run.ws, '..', 'trace-mcp-gateway.jsonl'), id)
      run.check(`${marker} has its own receipt, inheritance and first request`, Boolean(id && root && id !== root &&
        receipt?.parentId === root && receipt.childId === id && receipt.lane === 'one-shot' && receipt.target.name === 'quick' &&
        record?.revision === 1 && record.payload.parent.sessionId === root &&
        JSON.stringify(record.payload.mcpServers) === JSON.stringify(index ? [] : ['docs']) &&
        run.inboxInserted.some(r => r.session === id && r.text.includes(marker)) && requests[0]?.assignment === marker &&
        requests[0].tools.includes(docsTool) === !index && requests[0].managedInstructions === !index &&
        requests.some(r => index ? r.denied : r.managedResult)), id)
    }
    run.check('only the root and enabled child reached the managed server', docsRpc.length === 2)
  }
  const childOne = run.requests.filter(r => r.childOne)
  const childTwo = run.requests.filter(r => r.childTwo)
  // Creation-time visibility proven by OUTCOME: a child created after the
  // acceptance calls successfully (its view includes the schema); a child
  // created after the removal meets `unknown tool` (the schema is hidden at
  // creation, 8.4③) — the instruction section stays with the accepted child.
  run.check('a new agent while accepted sees the tool schema and calls it (8.4③)', childOne.some(r => r.managedResult), '')
  run.check('a new agent while accepted sees the instruction section (8.4②)', childOne.some(r => r.managedInstructions), '')
  run.check('a new agent after removal has the schema hidden (8.4③)', childTwo.some(r => r.admissionRefused || (r.transcript ?? '').includes('unknown tool')), JSON.stringify(childTwo.map(r => [r.managedToolInRequest])).slice(0, 200))

  const listing = report?.listing ?? {}
  run.check('adopt of the host-held name is a visible conflict, never a success', report?.adopt?.status === 'conflict', JSON.stringify(report?.adopt ?? null).slice(0, 300))
  run.check('the host row stays labeled unmanaged (8.8)', (listing.unmanaged ?? []).some(entry => entry.serverName === 'gamma'), JSON.stringify(listing.unmanaged ?? []))
  run.check('the managed server lists as mounted with its generation (8.8)', (listing.managed ?? []).some(entry => entry.identity === 'docs' && entry.state === 'mounted'), JSON.stringify(listing.managed ?? []))
  run.check('the facade bound the public name to the configured identity at registration', (report?.publicNames ?? []).some(([name, owner]) => name === 'mcp__docs__echo' && owner?.identity === 'docs' && owner?.generation === 1), JSON.stringify(report?.publicNames ?? []))
  run.check('the mock server process actually served RPC', serverLog.some(entry => entry.kind === 'mcp-server-rpc' && entry.method === 'tools/call'), JSON.stringify(serverLog).slice(0, 200))
  run.check('headless run exited cleanly', run.code === 0 || run.code === null, `code=${run.code} stderr=${run.stderr.slice(-400)}`)
}

export default { id, prompt, decide, observe, run, assert, env: { WEIR_IT_MCP: '1' } }
