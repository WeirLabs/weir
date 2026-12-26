import { recoveryRead } from '../shared/audit-recovery.js'
// supervised_status: render the supervision registry (children/groups/untracked
// catalog entries) for the main agent. Depth-0 only, like resume_agent and
// terminate_agent. Pure-object ToolDefinition (no @deepseek-ai imports).

/** Digest a report body for compact rendering. */
export function digestReport(report, max = 200) {
  const text = typeof report === 'string' ? report : ''
  const oneLine = text.replace(/\s+/g, ' ').trim()
  if (oneLine.length <= max) return oneLine
  return `${oneLine.slice(0, max)}…`
}

/**
 * Build the supervised_status tool definition.
 * @param {object} deps
 * @param {(parent: object) => object} deps.coordinatorFor - coordinator registry for one parent agent
 * @param {(parentId: string) => Promise<object[] | null>} deps.listDirectChildren - DSH catalog cross-check (null when unavailable)
 */
export function createStatusTool(deps) {
  return {
    name: 'supervised_status',
    description: `Render the supervised-child registry of this session: per child the id, name, group, status (running/blocked/completed/terminated), retries, and a truncated report digest; per group the member count and sealed/settled state; plus delegated children in the DSH subagent catalog that this coordinator does not track and no spawn fact claims (flagged untracked; the catalog mode is reported verbatim and may be 'continuable' or 'external'). Main agent only. Member report bodies live in the built-in settlement notices and the registry digest; respond to a blocked member with resume_agent or terminate_agent.`,
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: renderStatus(value) }],
    },
    async execute(_args, exec) {
      const depth = exec.agent?.session?.header?.delegationDepth ?? 0
      if (depth >= 1) throw new Error('supervised_status: only the main agent may inspect supervised children')
      const coordinator = await deps.coordinatorFor(exec.agent)
      const value = collectStatus(coordinator)
      value.untracked = await catalogUntracked(coordinator, exec.agent.id, deps.listDirectChildren)
      return value
    },
  }
}

/** Gather registry state from one coordinator into a plain, renderable value. */
export function collectStatus(coordinator) {
  const snap = coordinator.snapshot()
  const children = []
  for (const child of snap.children) {
    children.push({
      id: child.id,
      name: child.name,
      group: child.group,
      status: child.status,
      retries: child.retries,
      report: digestReport(child.report),
    })
  }
  const groups = []
  for (const group of snap.groups) {
    groups.push({
      name: group.name,
      memberCount: group.memberIds.length,
      sealed: group.sealed === true,
      settled: group.settled === true,
      memberIds: [...group.memberIds],
    })
  }
  return { children, groups, untracked: null, meta: snap.meta ?? {} }
}

/**
 * Cross-check the DSH catalog: delegated children not tracked by the
 * coordinator (and not claimed by a spawn fact) are supervision orphans and
 * must be surfaced, never hidden.
 * @returns {Promise<object[] | null>} untracked rows, or null when the catalog is unavailable
 */
export async function catalogUntracked(coordinator, parentId, listDirectChildren) {
  let catalog
  try {
    catalog = await recoveryRead(() => listDirectChildren(parentId))
  } catch {
    return null
  }
  if (!Array.isArray(catalog)) return null
  return coordinator.untrackedAgainstCatalog(catalog)
}

/** Model-facing text rendering of the registry value. */
export function renderStatus(value) {
  const lines = []
  const confidence = value.meta?.confidence
  lines.push(`Supervised registry of this session${confidence ? ` (rehydration confidence: ${confidence})` : ''}:`)
  lines.push('')
  if (value.meta?.persistencePending) lines.push('Supervision persistence is pending. Lane release and signal delivery are not confirmed.')
  if (value.meta?.persistenceUncertain) lines.push('Supervision persistence is uncertain. A terminal status does not confirm lane release or signal delivery.')

  const byId = new Map(value.children.map((child) => [child.id, child]))
  const renderChild = (child, indent = '') => {
    lines.push(`${indent}- ${child.name} (${child.id}) — ${child.status} — group "${child.group}" — retries ${child.retries}`)
    if (child.report) lines.push(`${indent}  report: ${child.report}`)
  }
  if (value.meta?.unavailable || value.meta?.incompleteTail || (!value.children.length && (value.untracked?.length || value.untracked === null))) {
    lines.push('Supervision is uncertain; membership may be incomplete. Retry after recovery.')
  } else {
    if (value.children.length === 0) lines.push('No supervised children in this registry.')
    if (value.groups.length === 0) lines.push('No supervised groups in this registry.')
  }
  for (const group of value.groups) {
    const members = group.memberIds.map((id) => byId.get(id)).filter(Boolean)
    const state = group.settled ? 'settled' : group.sealed ? 'sealed, not settled' : 'not sealed'
    lines.push(`- group "${group.name}" — ${group.memberCount} member(s) — ${state}`)
    const blockedCount = members.filter(({ status }) => status === 'blocked').length
    if (group.sealed && !group.settled && blockedCount > 0 && !members.some(({ status }) => status === 'running')) {
      lines.push(`  [WAITING FOR ADJUDICATION: ${blockedCount} blocked, 0 running — use resume_agent or terminate_agent]`)
    }
    for (const child of members) {
      renderChild(child, '  ')
      byId.delete(child.id)
    }
  }
  if (byId.size > 0) {
    lines.push('Members outside the current groups:')
    for (const child of byId.values()) renderChild(child)
  }
  lines.push('')

  if (value.untracked === null) {
    lines.push('Untracked-catalog cross-check unavailable (DSH catalog read failed).')
  } else if (value.untracked.length === 0) {
    lines.push('No untracked delegated children in the DSH catalog.')
  } else {
    lines.push('Untracked delegated children in the DSH catalog (supervision unknown):')
    for (const entry of value.untracked) {
      // The catalog mode is reported verbatim: DSH 0.2.1 reports every local
      // child as 'continuable' and may also report 'external'.
      lines.push(`- ${entry.id} — label "${entry.label}" — mode ${entry.mode ?? 'unknown'} — activity ${entry.activity ?? 'unknown'}`)
    }
  }
  return lines.join('\n')
}
