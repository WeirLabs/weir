// Host reads for either delivery path; no model tools, log scans or recovery.
// Optional evidence has a short budget and cannot hold up the native step.
import { liveProjection } from '../shared/session-state.js'
export async function readHandoffEvidence(ctx, agent, signal) {
  const { session } = agent
  const deadline = AbortSignal.timeout(2500)
  const readSignal = signal ? AbortSignal.any([deadline, signal]) : deadline
  const board = ctx.get?.('weirBlackboard')
  const worktree = ctx.get?.('weirWorktreeLanes')
  const [listed, lanes] = await Promise.all([
    optionalRead(readSignal, () => board?.list({ agent, signal: readSignal })),
    optionalRead(readSignal, () => worktree?.handoffEvidence(session, readSignal)),
  ])
  return { board, listed, worktree, lanes }
}

async function optionalRead(signal, read) {
  if (signal.aborted) return undefined
  const { promise, resolve } = Promise.withResolvers()
  const aborted = () => resolve(undefined)
  signal.addEventListener('abort', aborted, { once: true })
  try { return await Promise.race([read(), promise]) }
  catch { return undefined }
  finally { signal.removeEventListener('abort', aborted) }
}

export function finishHandoffEvidence(ctx, agent, tracker, evidence = {}) {
  const { session } = agent
  const state = tracker.stateOf(session)
  const todos = liveProjection(ctx.sessionProjections, session, 'todos')
  const catalog = liveProjection(ctx.sessionProjections, session, 'subagentCatalog') ?? []
  const supervision = ctx.get?.('weirSupervisionEvidence')
  const counts = new Map()
  for (const { id } of catalog) counts.set(id, (counts.get(id) ?? 0) + 1)
  const children = []
  for (const { id, createdAt, label, mode } of catalog) {
    if (!id || id === agent.id || counts.get(id) !== 1 || !['one-shot', 'continuable'].includes(mode)) continue
    const child = ctx.agents.get(id)
    // A live entry must refer to the same direct child, not just a reused id.
    const header = child?.session?.header
    if (child && (child.session?.id !== id || header?.parentSession !== session.id ||
        header?.origin !== 'subagent' || header?.createdAt !== createdAt)) continue
    const supervised = supervision?.childStatusFor(agent, id)
    let status
    if (child?.status === 'running' && (supervised === undefined || supervised === 'running')) status = 'running'
    else if ((!child || child.status === 'idle') && supervised === 'blocked') status = 'blocked'
    if (status) children.push({ id, label, status })
  }
  return {
    // DSH's todos wire is the list itself, or null before a write in this turn.
    todos: Array.isArray(todos) ? todos : undefined,
    modifiedPaths: state.modifiedPaths, readPaths: state.readPaths, children,
    lanes: ctx.get?.('weirWorktreeLanes') === evidence.worktree && Array.isArray(evidence.lanes) ? evidence.lanes : [],
    blackboardEntries: ctx.get?.('weirBlackboard') === evidence.board && Array.isArray(evidence.listed?.entries) ? evidence.listed.entries : [],
  }
}
