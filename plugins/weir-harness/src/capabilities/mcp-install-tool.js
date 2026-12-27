// Primary-Orchestrator MCP installation. Preview is inert; install executes only
// the Host-stored plan approved through userQuestions, never post-answer model input.
import { connectorsInstallDigest, OFFICIAL_SERVER_ROW_NAME } from './connectors-mcp.js'
import { McpConfigError, parseMcpDocument, fingerprintMcpEntry } from './mcp-config.js'
import { mcpDiagnostic, sanitizeMcpPayload } from './mcp-diagnostics.js'

export const MCP_INSTALL_TOOL_NAME = 'mcp_install'
export const MCP_INSTALL_APPROVE_LABEL = 'Install MCP server'
export const MCP_INSTALL_CANCEL_LABEL = 'Cancel'
export const MCP_INSTALL_CONFIRMATION_TIMEOUT_MS = 5 * 60 * 1000

const CREDENTIAL_REF = {
  type: 'object',
  properties: {
    ref: { type: 'string', pattern: '^[A-Za-z_][A-Za-z0-9_]*$', description: 'Existing DSH credential reference.' },
    prefix: { type: 'string', description: 'Optional non-secret prefix, such as Bearer .' },
  },
  required: ['ref'], additionalProperties: false,
}
const REF_MAP = { type: 'object', additionalProperties: CREDENTIAL_REF }
const RECONNECT = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean' },
    initialDelayMs: { type: 'number', exclusiveMinimum: 0 },
    maxDelayMs: { type: 'number', exclusiveMinimum: 0 },
    maxAttempts: { type: 'integer', minimum: 0 },
  },
  additionalProperties: false,
}

export const MCP_INSTALL_PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string', enum: ['preview', 'install'],
      description: 'preview only validates and returns a redacted plan; install requests Host confirmation before any probe or write.',
    },
    plan: {
      type: 'object',
      description: 'One fresh MCP server. Use credential references for every environment/header/secret-argument value and for any URL with userinfo, query, or fragment.',
      properties: {
        identity: { type: 'string', description: 'Fresh stable logical identity; installation never edits or replaces an existing registration.' },
        label: { type: 'string' },
        transport: { type: 'string', enum: ['stdio', 'streamable-http'] },
        serverName: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,32}$' },
        command: { type: 'string', description: 'stdio executable; required for stdio and forbidden for HTTP.' },
        args: {
          type: 'array', maxItems: 128,
          description: 'Non-secret stdio arguments. Use a credential-reference object instead of a string for every sensitive argument.',
          items: { anyOf: [{ type: 'string' }, CREDENTIAL_REF] },
        },
        secretArgs: { type: 'object', description: 'Credential references keyed by sensitive argument index.', additionalProperties: CREDENTIAL_REF },
        env: { ...REF_MAP, description: 'stdio environment values as credential references; literal values are not accepted.' },
        cwd: { type: 'string' },
        url: {
          description: 'Non-sensitive absolute HTTP(S) URL, or a credential reference for any URL containing userinfo, query, or fragment.',
          anyOf: [{ type: 'string', pattern: '^https?://' }, CREDENTIAL_REF],
        },
        headers: { ...REF_MAP, description: 'HTTP header values as credential references; literal values are not accepted.' },
        toolCallTimeoutMs: { type: 'number', exclusiveMinimum: 0 },
        maxInstructionBytes: { type: 'integer', minimum: 1 },
        reconnect: RECONNECT,
        toolLoading: { type: 'string', enum: ['eager', 'on-demand'] },
      },
      required: ['identity', 'transport'], additionalProperties: false,
    },
  },
  required: ['action', 'plan'], additionalProperties: false,
}

// McpConfigError.field can contain arbitrary keys, including dots. Only emit
// exact known paths, parser-generated array indices and safe map parents.
const PLAN_FIXES = new Map([
  ['identity', 'Provide a stable server identity.'],
  ['label', 'Use a non-blank label of at most 512 bytes or omit it.'],
  ['transport', 'Select stdio or streamable-http.'],
  ['serverName', 'Use 1–32 letters, digits, underscores or hyphens.'],
  ['command', 'Provide a non-blank stdio executable.'],
  ['args', 'Use an array of up to 128 strings or credential references.'],
  ['cwd', 'Provide a directory path string.'],
  ['env', 'Use an object mapping environment names to credential references.'],
  ['headers', 'Use an object mapping HTTP header names to credential references.'],
  ['secretArgs', 'Map each valid argument index to a credential reference.'],
  ['url', 'Provide an absolute HTTP(S) URL or a credential reference for sensitive URLs.'],
  ['toolLoading', 'Select eager or on-demand.'],
  ['toolCallTimeoutMs', 'Supply a positive finite number.'],
  ['maxInstructionBytes', 'Supply a positive integer.'],
  ['reconnect', 'Provide an object with only supported reconnect fields.'],
  ['reconnect.enabled', 'Supply a boolean.'],
  ['reconnect.initialDelayMs', 'Supply a positive delay no greater than maxDelayMs.'],
  ['reconnect.maxDelayMs', 'Supply a positive delay at least as large as initialDelayMs.'],
  ['reconnect.maxAttempts', 'Supply a positive integer.'],
])

function planCorrection(field) {
  if (PLAN_FIXES.has(field)) return `plan.${field}: ${PLAN_FIXES.get(field)}`
  // The parser rejects transport-incompatible fields at its client allowlist.
  if (/^client\.(command|args|env|secretArgs|cwd)$/.test(field)) return `plan.${field.slice(7)}: Remove this stdio field for HTTP.`
  if (/^client\.(url|headers)$/.test(field)) return `plan.${field.slice(7)}: Remove this HTTP field for stdio.`
  const arg = /^args\.(\d{1,3})(?:\.|$)/.exec(field)
  if (arg) return `plan.args[${arg[1]}]: Supply a non-secret string or a credential reference.`
  for (const parent of ['env', 'headers', 'secretArgs', 'url', 'reconnect']) {
    if (field.startsWith(`${parent}.`)) return `plan.${parent}: ${PLAN_FIXES.get(parent)}`
  }
  return 'plan: Provide one server object using only supported fields and credential references.'
}

function failure(status, code, message, extra = {}) {
  return {
    status, saved: false,
    error: mcpDiagnostic(new Error(message), { code, hint: code === 'DELEGATED_CALLER' ? 'Ask the parent Orchestrator to perform MCP setup.' : undefined }),
    ...extra,
  }
}

function delegated(agent) {
  return (agent?.session?.header?.delegationDepth ?? 0) >= 1
}

function delegatedResult() {
  return failure('unsupported', 'DELEGATED_CALLER', 'MCP installation belongs to the primary Orchestrator; delegate the setup request to the parent.', {
    next: { action: 'delegate-to-parent-orchestrator' },
  })
}

export function mcpInstallApproved(answer, questionId, approveLabel = MCP_INSTALL_APPROVE_LABEL) {
  if (!Array.isArray(answer?.answers) || answer.answers.length !== 1) return false
  const item = answer.answers[0]
  return item?.id === questionId && Array.isArray(item.selected) && item.selected.length === 1 && item.selected[0] === approveLabel && !item.custom
}

export function assertMcpInstallStoredPlan(stored) {
  const digest = stored?.mcpMode === 'connectors' ? connectorsInstallDigest(stored) : fingerprintMcpEntry(stored?.plan)
  if (digest !== stored?.digest || fingerprintMcpEntry(stored?.entry) !== stored?.entryFingerprint) {
    throw Object.assign(new Error('The stored MCP installation plan changed while confirmation was open'), { code: 'plan-changed' })
  }
  return true
}

function cancellation(execSignal, timeoutMs, setTimer, clearTimer) {
  const controller = new AbortController()
  const abort = () => controller.abort(execSignal?.reason)
  if (execSignal?.aborted) abort()
  else execSignal?.addEventListener?.('abort', abort, { once: true })
  const timer = setTimer(() => controller.abort(Object.assign(new Error('MCP installation confirmation timed out'), { code: 'confirmation-timeout' })), timeoutMs)
  return {
    signal: controller.signal,
    dispose() {
      clearTimer(timer)
      execSignal?.removeEventListener?.('abort', abort)
    },
  }
}

async function firstConfirmationSettlement(ask, signal) {
  return new Promise(resolve => {
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', aborted)
      resolve(value)
    }
    const aborted = () => finish({ kind: 'cancelled', cause: signal.reason })
    if (signal.aborted) { aborted(); return }
    signal.addEventListener('abort', aborted, { once: true })
    Promise.resolve().then(ask).then(
      value => finish({ kind: 'answer', value }),
      cause => finish({ kind: 'error', cause }),
    )
  })
}

function confirmationFailure(cause) {
  const code = cause?.code ?? 'confirmation-failed'
  if (code === 'NO_PROVIDER') return failure('unsupported', code, 'Host user confirmation is unavailable; MCP installation was not attempted.')
  if (code === 'DELEGATED_CALLER') return delegatedResult()
  if (code === 'CALLER_NOT_LIVE') return failure('owner-changed', code, 'The calling agent is no longer the exact live runtime root; MCP installation was not attempted.')
  return failure('cancelled', code, 'MCP installation confirmation was cancelled, closed, timed out, or failed; no probe or write occurred.')
}

function questionFor(stored, execution) {
  const entry = stored.entry
  const transport = entry.transport.kind
  const effect = transport === 'stdio'
    ? `Process effect: run ${execution?.requestedCommand ?? entry.client.command} and perform MCP discovery.${execution?.resolvedCommand ? `\nResolved executable: ${execution.resolvedCommand}` : ''}`
    : `Network effect: connect to ${entry.client.url ?? 'the credential-referenced endpoint'} and perform MCP discovery.`
  const connectors = stored.mcpMode === 'connectors'
  const detail = [
    connectors ? `Target: official DSH Connectors row "${stored.targetRowId}" (${OFFICIAL_SERVER_ROW_NAME}). Local Weir MCP registry is untouched.`
      : 'Target: local Weir MCP registry.',
    `Plan digest: ${stored.digest}`,
    effect,
    ...(!connectors && transport === 'stdio' ? [`Arguments (exact argv; credential-referenced positions show [redacted]): ${JSON.stringify(stored.plan?.[0]?.entry?.client?.args ?? [])}`] : []),
    'Default for new sessions: off. No session selection or Apply is changed.',
    `Exact redacted plan:\n${JSON.stringify(stored.plan, null, 2)}`,
  ].join('\n')
  return {
    id: 'mcp-install-confirmation',
    header: 'MCP server setup',
    question: `Install MCP server "${stored.identity}" with exactly this plan?`,
    detail,
    options: [
      { label: MCP_INSTALL_APPROVE_LABEL, description: connectors
        ? 'Insert the official row, probe it and attempt rollback if discovery fails.'
        : 'Probe first; only a successful probe may register and strictly mount this server.' },
      { label: MCP_INSTALL_CANCEL_LABEL, description: 'Do not probe, write configuration, or change selection.' },
    ],
    multiSelect: false,
  }
}

function previewConflict(preview) {
  const target = preview?.targets?.[0]
  return target?.conflict || target?.namespaceConflict || null
}

export function createMcpInstallTool(dependencies) {
  const timeoutMs = dependencies.timeoutMs ?? MCP_INSTALL_CONFIRMATION_TIMEOUT_MS
  const setTimer = dependencies.setTimeout ?? setTimeout
  const clearTimer = dependencies.clearTimeout ?? clearTimeout
  return {
    name: MCP_INSTALL_TOOL_NAME,
    description: 'Preview or install one fresh MCP server using credential references. Install requires exact-plan Host user confirmation, verifies discovery, and never changes defaults or session selection.',
    parameters: MCP_INSTALL_PARAMETERS,
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const agent = exec?.agent
      const session = agent?.session
      if (delegated(agent)) return delegatedResult()
      if (!session || !['preview', 'install'].includes(args?.action)) return failure('validation-failed', 'invalid-config', 'mcp_install requires a live session and action preview or install.')

      let mutationStarted = false
      try {
        const activeMode = dependencies.isConnectorsMode?.() === true
        exec.signal?.throwIfAborted()
        const operations = dependencies.operationsFor(session)
        let parsed
        try {
          parsed = parseMcpDocument(args.plan, { surface: 'refs' })
        } catch (cause) {
          if (!(cause instanceof McpConfigError)) throw cause
          const message = `mcp_install: ${planCorrection(cause.field)} No confirmation, probe or write occurred.`
          return {
            status: 'validation-failed', saved: false,
            error: mcpDiagnostic(new Error(message), { code: cause.code, hint: 'Correct the plan and preview again.', action: 'preview-again' }),
          }
        }
        if (parsed.entries.length !== 1) return failure('validation-failed', 'invalid-config', 'mcp_install accepts exactly one server plan.')
        const normalized = parsed.entries[0]
        const identity = normalized.entry.identity
        const request = { action: 'preview', mode: 'add', identity, config: args.plan, refsOnly: true, surface: 'refs' }
        const preview = await operations.preview(request)
        if (preview.status !== 'preview') return sanitizeMcpPayload(preview)
        const expectedDigest = activeMode ? connectorsInstallDigest(preview) : parsed.digest
        if (preview.digest !== expectedDigest || activeMode !== (preview.mcpMode === 'connectors')) {
          throw Object.assign(new Error('MCP preview normalization was not stable'), { code: 'plan-changed' })
        }
        if (args.action === 'preview') return sanitizeMcpPayload({ ...preview, next: { action: 'review-plan-then-install' } })
        if (previewConflict(preview)) {
          return failure('conflict', 'name-conflict', `MCP identity or namespace is already registered: ${previewConflict(preview)}`, { identity, registryRevision: preview.registryRevision })
        }
        if (activeMode && !Object.values(preview.capabilities).every(Boolean)) {
          return failure('unsupported', 'unsupported', 'Official install requires insert, remove and probe support.')
        }
        if (dependencies.isLiveRoot?.(agent) !== true) return confirmationFailure({ code: 'CALLER_NOT_LIVE' })
        const questions = dependencies.userQuestions?.()
        if (typeof questions?.ask !== 'function') return confirmationFailure({ code: 'NO_PROVIDER' })
        if (typeof dependencies.mutate !== 'function' || typeof dependencies.captureOwnership !== 'function') {
          return failure('unsupported', 'ownership-unavailable', 'Exact MCP mutation ownership cannot be verified; installation was not attempted.')
        }

        exec.signal?.throwIfAborted()
        const ownership = await dependencies.captureOwnership(session.id, exec.signal)
        exec.signal?.throwIfAborted()
        const execution = activeMode ? null : await dependencies.describeExecution?.(normalized.entry) ?? null
        exec.signal?.throwIfAborted()
        const entry = structuredClone(normalized.entry)
        if (activeMode && normalized.toolLoading !== undefined) entry.toolLoading = normalized.toolLoading
        const stored = {
          identity,
          plan: structuredClone(preview.plan),
          entry,
          mcpMode: activeMode ? 'connectors' : 'classic',
          targetRowId: preview.targetRowId,
          digest: preview.digest,
          entryFingerprint: fingerprintMcpEntry(entry),
          registryRevision: preview.registryRevision,
        }
        const retained = dependencies.storePlan?.(stored) ?? stored
        const question = questionFor(retained, execution)
        const combined = cancellation(exec.signal, timeoutMs, setTimer, clearTimer)
        let settlement
        try {
          settlement = await firstConfirmationSettlement(() => questions.ask({ agent, questions: [question], signal: combined.signal }), combined.signal)
        } finally { combined.dispose() }
        if (settlement.kind !== 'answer') return confirmationFailure(settlement.cause)
        if (!mcpInstallApproved(settlement.value, question.id)) {
          return failure('cancelled', 'confirmation-not-approved', 'The exact approval option was not selected alone; no probe or write occurred.')
        }

        if (dependencies.isLiveRoot?.(agent) !== true) return confirmationFailure({ code: 'CALLER_NOT_LIVE' })
        assertMcpInstallStoredPlan(retained)
        const approved = structuredClone(retained.entry)
        exec.signal?.throwIfAborted()
        const currentOwner = await dependencies.captureOwnership(session.id, exec.signal)
        exec.signal?.throwIfAborted()
        if (!dependencies.sameOwnership(ownership, currentOwner) || activeMode !== (dependencies.isConnectorsMode?.() === true)) {
          return failure('owner-changed', 'owner-changed', 'MCP mutation ownership changed while confirmation was open; no probe or write occurred.', {
            next: { action: 'preview-again' },
          })
        }
        const current = await operations.preview({
          action: 'preview', mode: 'add', identity, config: approved, refsOnly: true, surface: 'refs',
        })
        if (current.digest !== retained.digest || current.registryRevision !== retained.registryRevision) {
          return failure('revision-conflict', 'plan-or-revision-changed', 'The MCP plan or registry revision changed while confirmation was open; preview again.', {
            identity, registryRevision: current.registryRevision, next: { action: 'preview-again' },
          })
        }
        if (previewConflict(current)) {
          return failure('conflict', 'name-conflict', `MCP identity or namespace changed while confirmation was open: ${previewConflict(current)}`, {
            identity, registryRevision: current.registryRevision, next: { action: 'preview-again' },
          })
        }

        if (activeMode !== (dependencies.isConnectorsMode?.() === true)) return failure('owner-changed', 'owner-changed', 'MCP mode changed; preview again.')
        exec.signal?.throwIfAborted()
        mutationStarted = true
        const outcome = await dependencies.mutate(session.id, {
          action: 'installFromAgent', expectedMode: retained.mcpMode, identity, config: approved, refsOnly: true, surface: 'refs', targetFingerprint: null,
        }, exec.signal, ownership)
        return sanitizeMcpPayload(outcome)
      } catch (cause) {
        if (!mutationStarted && exec.signal?.aborted) return failure('cancelled', 'cancelled', 'MCP installation was cancelled before execution.')
        const code = cause?.code ?? (mutationStarted ? 'indeterminate' : 'validation-failed')
        if (code === 'CALLER_NOT_LIVE' || code === 'NO_PROVIDER' || code === 'DELEGATED_CALLER') return confirmationFailure(cause)
        if (code === 'owner-changed') return failure('owner-changed', code, 'MCP mutation ownership changed; inspect actual state before retrying.', { next: { action: 'inspect-actual-state' } })
        if (code === 'plan-changed') return failure('conflict', code, 'The approved MCP plan changed; no probe or write occurred.', { next: { action: 'preview-again' } })
        return failure(mutationStarted ? 'indeterminate' : code === 'invalid-config' || code === 'executable-not-found' ? 'validation-failed' : 'indeterminate', code,
          mutationStarted ? 'The confirmed MCP installation outcome is unavailable; inspect actual registry and mount state.' : 'MCP installation could not be prepared.', {
            ...(mutationStarted ? { next: { action: 'reread-registry' } } : {}),
          })
      }
    },
  }
}
