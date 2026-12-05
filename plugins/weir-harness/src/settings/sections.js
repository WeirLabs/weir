// The settings sections core: one FIELDS table declares every flat settings
// key once (its section, field name, type, and description), and both the
// schemastery Config and the service's section map derive from it. Pure:
// same input, same output, no ctx, no event reads, no node: imports — the
// whitelist defaults read is injected by the caller (readDefaults) so this
// module stays inside the jsconfig pure-module curation rule.
import z from '../vendor/schemastery.js'
import { flattenConfig } from './volatile.js'
import { guardOptions } from '../context-guard/pressure.js'

/**
 * The single declaration of every flat settings key.
 * type: 'string' | 'number' | 'boolean' | { union: string[] }.
 * list: true marks the five robash whitelist tables (append semantics).
 * restart: true marks keys whose consuming module snapshots them once at
 * apply, so a volatile settings commit only takes effect after an app
 * restart (see RESTART_KEYS below).
 * page: false marks keys that never appear on the settings page(s): they
 * stay configurable through the generic config face only (see
 * CONFIG_FACE_ONLY_KEYS below).
 */
const FIELDS = [
  { key: 'intentGateClassifier', section: 'intentGate', field: 'classifier', type: { union: ['regex', 'llm', 'jev'] }, description: 'Intent detection front-end: regex rules (default), llm semantic classification, or experimental jev', restart: true },
  { key: 'intentGateProvider', section: 'intentGate', field: 'classifierProvider', type: 'string', description: 'Sidecar route override for llm classifier mode; blank follows the session route', restart: true },
  { key: 'intentGateModel', section: 'intentGate', field: 'classifierModel', type: 'string', description: 'Sidecar model override (llm mode)', restart: true },
  { key: 'intentGateReasoningEffort', section: 'intentGate', field: 'classifierReasoningEffort', type: 'string', description: 'Sidecar reasoning-effort override (llm mode)', restart: true },
  { key: 'intentGateTimeoutMs', section: 'intentGate', field: 'classifierTimeoutMs', type: 'number', description: 'Classifier timeout in ms; on timeout the regex result is used (fail-open)', restart: true },
  { key: 'jevEndpoint', section: 'intentGate', field: 'jevEndpoint', type: 'string', description: 'Jev decisions endpoint (experimental)', restart: true },
  { key: 'jevModel', section: 'intentGate', field: 'jevModel', type: 'string', description: 'Jev model name (experimental)', restart: true },
  { key: 'jevApiKeyEnv', section: 'intentGate', field: 'jevApiKeyEnv', type: 'string', description: 'Env var name holding the Jev API key', restart: true },
  { key: 'delegateCategoryChains', section: 'delegate', field: 'categoryChains', type: 'string', description: 'JSON map of category → ordered [{provider, model, reasoningEffort?}] rungs; replaces the category chain wholesale' },
  { key: 'delegateAgentChains', section: 'delegate', field: 'agentChains', type: 'string', description: 'JSON map of curated agent → ordered [{provider, model, reasoningEffort?}] rungs; replaces that agent\'s chain wholesale (an agent with an empty chain inherits the caller route)' },
  { key: 'delegateDisabledCategories', section: 'delegate', field: 'disabledCategories', type: 'string', description: 'JSON array of category names to disable; disabled categories are hidden from the model and cannot be delegated to' },
  { key: 'supervisionMaxRetries', section: 'delegate', field: 'supervisionMaxRetries', type: 'number', description: 'Supervised continuation retry cap' },
  { key: 'supervisionInitialBackoffMs', section: 'delegate', field: 'supervisionInitialBackoffMs', type: 'number', description: 'Supervised retry initial backoff (ms)' },
  { key: 'supervisionMaxBackoffMs', section: 'delegate', field: 'supervisionMaxBackoffMs', type: 'number', description: 'Supervised retry backoff cap (ms)' },
  { key: 'todoEnabled', section: 'todoDriver', field: 'enabled', type: 'boolean', description: 'Todo continuation driver switch', restart: true },
  { key: 'todoMaxConsecutive', section: 'todoDriver', field: 'maxConsecutive', type: 'number', description: 'Auto-continuation cap without user input', restart: true },
  { key: 'todoErrorRetryMax', section: 'todoDriver', field: 'errorRetryMax', type: 'number', description: 'Provider-error retry cap', restart: true },
  { key: 'todoErrorBackoffBaseMs', section: 'todoDriver', field: 'errorBackoffBaseMs', type: 'number', description: 'Provider-error retry initial backoff (ms)', restart: true, page: false },
  { key: 'todoErrorBackoffCapMs', section: 'todoDriver', field: 'errorBackoffCapMs', type: 'number', description: 'Provider-error retry backoff cap (ms)', restart: true, page: false },
  { key: 'guardEnabled', section: 'contextGuard', field: 'enabled', type: 'boolean', description: 'Context pressure guard switch (live)' },
  { key: 'guardSoftThreshold', section: 'contextGuard', field: 'softThreshold', type: 'number', description: 'Soft pressure threshold (live advisory; 0 < soft < hard < 1)' },
  { key: 'guardHardThreshold', section: 'contextGuard', field: 'hardThreshold', type: 'number', description: 'Hard pressure threshold (live maintenance request; not a completion guarantee)' },
  { key: 'decisionAgentsEnabled', section: 'decisionAgent', field: 'enabled', type: 'boolean', description: 'Decision Agents master switch; Off performs no interception, consultation, sampling, or database creation' },
  { key: 'decisionAgentSelectorDefault', section: 'decisionAgent', field: 'selectorDefault', type: { union: ['off', 'auto'] }, description: 'Default selector only for genuinely new root sessions; existing and resumed sessions without a selector stay Off' },
  { key: 'decisionAgentAutoShadow', section: 'decisionAgent', field: 'autoShadow', type: 'boolean', description: 'Observe eligible pinned Cases with non-authoritative Auto Shadow routing; never changes the real answer' },
  { key: 'decisionAgentAutoAnswer', section: 'decisionAgent', field: 'autoAnswer', type: 'boolean', description: 'Let Auto adopt its conclusion when every evidence and authority gate passes; off keeps the selected assistant and hands the conclusion to you' },
  { key: 'decisionAgentAnswerTimeoutMs', section: 'decisionAgent', field: 'answerTimeoutMs', type: 'number', description: 'Hard timeout for one Decision Attempt (ms)' },
  { key: 'decisionAgentMaxAttemptsPerCase', section: 'decisionAgent', field: 'maxAttemptsPerCase', type: 'number', description: 'Combined evaluation, revision, and retry budget per Case' },
  { key: 'decisionAgentContextBudgetTokens', section: 'decisionAgent', field: 'contextBudgetTokens', type: 'number', description: 'Bounded evaluator context budget; four characters approximate one token' },
  { key: 'decisionAgentMaxOutputTokens', section: 'decisionAgent', field: 'maxOutputTokens', type: 'number', description: 'Maximum evaluator output tokens per Attempt' },
  { key: 'decisionAgentMaxConcurrentAttempts', section: 'decisionAgent', field: 'maxConcurrentAttempts', type: 'number', description: 'Maximum concurrent Decision Attempts; excess Hook requests use the native question path' },
  { key: 'decisionAgentChains', section: 'decisionAgent', field: 'chains', type: 'string', description: 'JSON map of Agent id to ordered [{provider, model, reasoningEffort?}] rungs; an empty chain inherits the session route', page: false },
  { key: 'decisionAgentRetentionDays', section: 'decisionAgent', field: 'retentionDays', type: 'number', description: 'Startup-only retention for closed unreviewed records; 0 keeps them permanently' },
  { key: 'decisionAgentStorePath', section: 'decisionAgent', field: 'storePath', type: 'string', description: 'Absolute override directory for the local Decision database; empty uses the profile-private store', restart: true, page: false },
  { key: 'tasteLearningEnabled', section: 'taste', field: 'learningEnabled', type: 'boolean', description: 'Enable preference learning, prompt injection, and recall' },
  { key: 'tasteAutoAnswerDefault', section: 'taste', field: 'autoAnswerDefault', type: 'boolean', description: 'Enable automatic answers by default in new root sessions' },
  { key: 'tasteSidecarChain', section: 'taste', field: 'sidecarChain', type: 'string', description: 'Ordered sidecar model rungs; empty inherits the session route' },
  { key: 'tasteHotMaxEntries', section: 'taste', field: 'hotMaxEntries', type: 'number', description: 'Maximum entries in the core taste card' },
  { key: 'tasteHotMaxTokens', section: 'taste', field: 'hotMaxTokens', type: 'number', description: 'Core taste card budget in approximate tokens' },
  { key: 'tasteGraceMinMs', section: 'taste', field: 'graceMinMs', type: 'number', description: 'Minimum time to review an automatic answer (ms)' },
  { key: 'tasteGraceMaxMs', section: 'taste', field: 'graceMaxMs', type: 'number', description: 'Maximum time to review an automatic answer (ms)' },
  { key: 'tasteTimeoutMs', section: 'taste', field: 'timeoutMs', type: 'number', description: 'Hard timeout for a taste sidecar call (ms)' },
  { key: 'tasteStorePath', section: 'taste', field: 'storePath', type: 'string', description: 'Absolute directory for the local taste database; empty uses the profile-private store', restart: true, page: false },
  { key: 'hashlineHideStockEdit', section: 'hashlineEdit', field: 'hideStockEdit', type: 'boolean', description: 'Hide the stock edit tool (hash_edit only)', restart: true },
  { key: 'hashlineBlockAutoGenerated', section: 'hashlineEdit', field: 'blockAutoGenerated', type: 'boolean', description: 'Block hash_edit and write overwrites of auto-generated files (live)' },
  { key: 'robashEnabled', section: 'robash', field: 'enabled', type: 'boolean', description: 'Guarded read-only bash for curated agents (master switch)' },
  { key: 'robashAllow', section: 'robash', field: 'allow', type: 'string', list: true, description: 'JSON array of command names to APPEND to the product-default bash allow list (empty adds nothing; the defaults are always in effect)' },
  { key: 'robashGitAllow', section: 'robash', field: 'gitAllow', type: 'string', list: true, description: 'JSON array of git subcommands to APPEND to the product-default git allow list (empty adds nothing; the defaults are always in effect)' },
  { key: 'robashDeny', section: 'robash', field: 'deny', type: 'string', list: true, description: 'JSON array of command names to APPEND to the product-default bash deny list (empty adds nothing; the defaults are always in effect)' },
  { key: 'robashPwshAllow', section: 'robash', field: 'pwshAllow', type: 'string', list: true, description: 'JSON array of command names to APPEND to the product-default pwsh allow list (empty adds nothing; the defaults are always in effect)' },
  { key: 'robashPwshDeny', section: 'robash', field: 'pwshDeny', type: 'string', list: true, description: 'JSON array of command names to APPEND to the product-default pwsh deny list (empty adds nothing; the defaults are always in effect)' },
  { key: 'robashDefaultsPath', section: 'robash', field: 'defaultsPath', type: 'string', description: 'Path to a whitelist defaults file that TAKES OVER the shipped one (JSON object keyed by the five robash* table names); empty uses the shipped defaults', page: false },
  { key: 'robashDefaultsReload', section: 'robash', field: 'defaultsReload', type: 'number', description: 'Bump this number to re-read the whitelist defaults file without restarting (advanced/debug entry)', page: false },
  { key: 'lspEnabled', section: 'lsp', field: 'enabled', type: 'boolean', description: 'LSP capability master switch (default off; when on, sessions start with LSP off and toggle it from the session header switch or the lsp tool)' },
  { key: 'lspIdleMs', section: 'lsp', field: 'idleMs', type: 'number', description: 'LSP server idle shutdown threshold (ms)', page: false },
  { key: 'lspRequestTimeoutMs', section: 'lsp', field: 'requestTimeoutMs', type: 'number', description: 'LSP request timeout (ms)', page: false },
  { key: 'lspDiagnosticsWaitMs', section: 'lsp', field: 'diagnosticsWaitMs', type: 'number', description: 'LSP diagnostics publish wait window (ms)', page: false },
  { key: 'worktreeEnabled', section: 'worktree', field: 'enabled', type: 'boolean', description: 'Worktree lanes capability switch: lane tools, /worktree, Worktree mode, and the lanes panel' },
  { key: 'worktreeRoot', section: 'worktree', field: 'root', type: 'string', description: 'Repository-relative directory that holds lanes (locally ignored through .git/info/exclude)' },
  { key: 'worktreeMaxActive', section: 'worktree', field: 'maxActive', type: 'number', description: 'Maximum number of active lanes per repository' },
  { key: 'worktreeAutoSetup', section: 'worktree', field: 'autoSetup', type: 'boolean', description: 'Install dependencies in a new lane automatically (configured setup, else lockfile-derived)' },
  { key: 'worktreeWatchTimeoutMinutes', section: 'worktree', field: 'watchTimeoutMinutes', type: 'number', description: 'Minutes a lane-state watch (worktree_watch) lives before expiring with one notice (default 360 = 6 hours, minimum 1); frozen per watch at subscribe time' },
  { key: 'worktreeAutoApprove', section: 'worktree', field: 'autoApprove', type: { union: ['manual', 'auto-keep', 'auto-clean'] }, description: 'Worktree auto-approve mode: manual shows every decision card; auto-keep auto-approves merges and abandons, removing the worktree but keeping the branch; auto-clean also deletes the branch. The initial mode for sessions without a /worktree approve override (default auto-clean); a session override wins over this global value' },
  { key: 'lspServers', section: 'lsp', field: 'servers', type: 'string', description: 'JSON map of custom language servers: family → { command, args?, manifests?, installHint?, platforms?, install? }; a platforms map ({ darwin?, linux?, win32?, default? }) overrides only the fields its row declares for that platform' },
  { key: 'notifyEnabled', section: 'notify', field: 'enabled', type: 'boolean', description: 'System notifications master switch: tell the user when a session needs them or a turn finishes' },
  { key: 'notifyOnComplete', section: 'notify', field: 'onComplete', type: 'boolean', description: 'Notify when a turn finishes (only turns longer than notifyMinTurnSeconds)' },
  { key: 'notifyOnAttention', section: 'notify', field: 'onAttention', type: 'boolean', description: 'Notify when a session needs the user: approval, question, plan review, a failed or stopped turn' },
  { key: 'notifyMinTurnSeconds', section: 'notify', field: 'minTurnSeconds', type: 'number', description: 'A finished turn is only reported when it ran at least this many seconds (0 reports every turn)' },
  { key: 'notifySound', section: 'notify', field: 'sound', type: 'boolean', description: 'Play the platform notification sound where supported' },
  { key: 'notifyForeground', section: 'notify', field: 'foreground', type: { union: ['skip', 'always'] }, description: 'DeepSeek Harness window in the foreground: skip stays quiet (default), always notifies anyway' },
  { key: 'blackboardWriteTokenTtlMinutes', section: 'blackboard', field: 'writeTokenTtlMinutes', type: 'number', description: 'Session blackboard write-token TTL (minutes): an acquired write authority expires after this long, the key is released, and its subscribers are notified (default 60)', page: false },
]

/** Flat settings keys that only take effect after an app restart: their
 * consuming modules snapshot them once at apply, so a volatile settings
 * commit does not re-read them. Derived from FIELDS (declared once); the
 * settings page keeps a client-side copy pinned to this list by test. */
export const RESTART_KEYS = Object.freeze(FIELDS.filter(({ restart }) => restart).map(({ key }) => key))

/** Flat settings keys that never appear on the settings page(s): advanced or
 * debug-level knobs reachable only through the generic config face. Derived
 * from FIELDS (declared once); the settings page drops exactly these keys
 * from its GROUPS table, pinned by test. */
export const CONFIG_FACE_ONLY_KEYS = Object.freeze(FIELDS.filter((f) => f.page === false).map((f) => f.key))

export { FIELDS }

/** Product defaults of the flat settings keys, mirrored from the consuming
 * modules' code defaults (intent-gate classifier, delegate supervision,
 * todo driver, context guard, robash, lsp, worktree, notify). This is the
 * canonical declaration: the cordis.patch.yml
 * weir-settings row carries the same values so saved profiles resolve
 * them, and the settings page mirrors this table client-side to SHOW the
 * effective default of an unset field (both directions pinned by test).
 * Keys where unset is meaningful (route overrides, chains, the five robash
 * whitelist tables, robashDefaultsPath/Reload, lspServers) have NO entry. */
export const FIELD_DEFAULTS = Object.freeze({
  intentGateClassifier: 'regex',
  intentGateTimeoutMs: 1500,
  jevModel: 'jev',
  supervisionMaxRetries: 5,
  supervisionInitialBackoffMs: 30000,
  supervisionMaxBackoffMs: 300000,
  todoEnabled: true,
  todoMaxConsecutive: 8,
  todoErrorRetryMax: 5,
  todoErrorBackoffBaseMs: 30000,
  todoErrorBackoffCapMs: 300000,
  guardEnabled: true,
  guardSoftThreshold: 0.72,
  guardHardThreshold: 0.88,
  decisionAgentsEnabled: false,
  decisionAgentSelectorDefault: 'off',
  decisionAgentAutoShadow: false,
  decisionAgentAutoAnswer: false,
  decisionAgentAnswerTimeoutMs: 60000,
  decisionAgentMaxAttemptsPerCase: 3,
  decisionAgentContextBudgetTokens: 24000,
  decisionAgentMaxOutputTokens: 4096,
  decisionAgentMaxConcurrentAttempts: 4,
  decisionAgentChains: '',
  decisionAgentRetentionDays: 0,
  decisionAgentStorePath: '',
  tasteLearningEnabled: true,
  tasteAutoAnswerDefault: true,
  tasteHotMaxEntries: 20,
  tasteHotMaxTokens: 800,
  tasteGraceMinMs: 3000,
  tasteGraceMaxMs: 10000,
  tasteTimeoutMs: 30000,
  tasteStorePath: '',
  hashlineHideStockEdit: true,
  hashlineBlockAutoGenerated: true,
  robashEnabled: true,
  lspEnabled: false,
  lspIdleMs: 600000,
  lspRequestTimeoutMs: 15000,
  lspDiagnosticsWaitMs: 2000,
  worktreeEnabled: true,
  worktreeRoot: '.weir/worktrees',
  worktreeMaxActive: 4,
  worktreeAutoSetup: true,
  worktreeWatchTimeoutMinutes: 360,
  worktreeAutoApprove: 'auto-clean',
  notifyEnabled: true,
  notifyOnComplete: true,
  notifyOnAttention: true,
  notifyMinTurnSeconds: 15,
  notifySound: true,
  notifyForeground: 'skip',
  blackboardWriteTokenTtlMinutes: 60,
})

const zs = z

function fieldSchema(type) {
  if (typeof type === 'object' && type !== null && Array.isArray(type.union)) return zs.union(type.union)
  if (type === 'number') return zs.number()
  if (type === 'boolean') return zs.boolean()
  return zs.string()
}

/** The one-stop Weir settings tree (flat; auto-generated Settings page). */
export const Config = zs.object(
  Object.fromEntries(FIELDS.map(({ key, type, description }) => [key, fieldSchema(type).volatile().description(description)])),
)
// Preserve the fixed object-path volatile schema for Settings projection.
// A transform/intersect would make volatile paths invalid in the DSH fork.
// Cordis resolveConfig and the config editor use this Standard Schema gate.
const standardConfig = Config['~standard']
Object.defineProperty(Config, '~standard', { value: {
  ...standardConfig,
  validate(raw) {
    const result = standardConfig.validate(raw)
    if (result.issues) return result
    const flat = flattenConfig(raw)
    try {
      guardOptions({
        ...(flat.guardSoftThreshold === undefined ? {} : { softThreshold: flat.guardSoftThreshold }),
        ...(flat.guardHardThreshold === undefined ? {} : { hardThreshold: flat.guardHardThreshold }),
      })
    } catch (error) { return { issues: [{ message: error instanceof Error ? error.message : String(error), path: ['guardSoftThreshold'] }] } }
    try { tasteSection(flat) } catch (error) {
      if (!(error instanceof TasteSettingsError)) throw error
      return { issues: [{ message: error.message, path: [error.field] }] }
    }
    return result
  },
} })

/** Flat field names per section key (the service regroups them). */
export const SECTIONS = FIELDS.reduce((acc, { key, section, field }) => {
  ;(acc[section] ??= {})[field] = key
  return acc
}, {})

/** The five robash whitelist tables, derived from FIELDS (declared once). */
const ROBASH_LIST_FIELDS = FIELDS.filter(({ section, list }) => section === 'robash' && list).map(({ key, field }) => [field, key])

/** Parse + validate a chains JSON map (target → ordered rungs), shared by
 * delegateCategoryChains and delegateAgentChains; bad input fails activation
 * loud with the flat settings key named in every error. Partially applied per
 * key (chainsValidator) so the parseJsonField memoization key — the validator
 * function itself — is stable per settings key. */
function validateChains(key, raw) {
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`weir-settings: ${key} must be a JSON object map of rung arrays (invalid JSON)`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`weir-settings: ${key} must be a JSON object map`)
  }
  for (const [target, rungs] of Object.entries(parsed)) {
    if (!Array.isArray(rungs)) throw new Error(`weir-settings: ${key}.${target} must be an array of rungs`)
    for (const rung of rungs) {
      if (!rung || typeof rung.provider !== 'string' || typeof rung.model !== 'string') {
        throw new Error(`weir-settings: ${key}.${target} rungs need { provider, model }`)
      }
    }
  }
  return parsed
}

const chainsValidators = new Map()
function chainsValidator(key) {
  let validate = chainsValidators.get(key)
  if (!validate) {
    validate = (raw) => validateChains(key, raw)
    chainsValidators.set(key, validate)
  }
  return validate
}

/** True for a JSON object literal (arrays and null are not plain objects). */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Parse + validate the lspServers JSON map (bad input fails activation loud).
 *  A family may declare `platforms: { darwin?, linux?, win32?, default? }`,
 *  each row shaped like an entry with every field optional; a malformed row
 *  names the family and field so activation failure is diagnosable (D6). */
function validateLspServers(raw) {
  const parsed = JSON.parse(raw)
  if (!isPlainObject(parsed)) {
    throw new Error('weir-settings: lspServers must be a JSON object map')
  }
  for (const [family, entry] of Object.entries(parsed)) {
    if (!isPlainObject(entry) || typeof entry.command !== 'string' || entry.command.trim().length === 0) {
      throw new Error(`weir-settings: lspServers.${family} needs a { command } entry`)
    }
    if (entry.args !== undefined && !Array.isArray(entry.args)) {
      throw new Error(`weir-settings: lspServers.${family}.args must be an array`)
    }
    if (entry.platforms === undefined) continue
    if (!isPlainObject(entry.platforms)) {
      throw new Error(`weir-settings: lspServers.${family}.platforms must be a JSON object map`)
    }
    for (const [platform, row] of Object.entries(entry.platforms)) {
      if (!isPlainObject(row)) {
        throw new Error(`weir-settings: lspServers.${family}.platforms.${platform} must be a JSON object`)
      }
      if (row.command !== undefined && (typeof row.command !== 'string' || row.command.trim().length === 0)) {
        throw new Error(`weir-settings: lspServers.${family}.platforms.${platform}.command must be a non-empty string`)
      }
      if (row.args !== undefined && !Array.isArray(row.args)) {
        throw new Error(`weir-settings: lspServers.${family}.platforms.${platform}.args must be an array`)
      }
    }
  }
  return parsed
}

/** Parse + validate one JSON-string field holding an array of strings; bad
 * input fails activation loud with the settings key named in the error. Shared
 * by the five robash whitelist tables and delegate disabledCategories. The
 * validator is partially applied with the flat key so the memoization key
 * (the validator function itself) is stable per table. */
const listValidators = new Map()
function jsonStringListValidator(key) {
  let validate = listValidators.get(key)
  if (!validate) {
    validate = (raw) => {
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        throw new Error(`weir-settings: ${key} must be a JSON array of strings (invalid JSON)`)
      }
      if (!Array.isArray(parsed)) {
        throw new Error(`weir-settings: ${key} must be a JSON array of strings`)
      }
      for (const entry of parsed) {
        if (typeof entry !== 'string') {
          throw new Error(`weir-settings: ${key} entries must all be strings`)
        }
      }
      return parsed
    }
    listValidators.set(key, validate)
  }
  return validate
}

/** Memoized JSON-field parsing keyed by the validator function itself. Only
 * successful parses are cached — a failure propagates and is retried raw next
 * time (identical to the previous per-key cache blocks). */
const parseCaches = new WeakMap() // validate -> { raw, parsed }
export function parseJsonField(validate, raw) {
  const cache = parseCaches.get(validate)
  if (cache && cache.raw === raw) return cache.parsed
  const parsed = validate(raw)
  parseCaches.set(validate, { raw, parsed })
  return parsed
}

class TasteSettingsError extends Error {
  constructor(field, reason) {
    super(`weir-settings: ${field} ${reason}`)
    this.field = field
  }
}

function validateTasteChain(raw) {
  let chain
  try { chain = JSON.parse(raw) } catch { /* Report the field, not its contents. */ }
  if (!Array.isArray(chain) || chain.some(rung => !isPlainObject(rung) ||
    typeof rung.provider !== 'string' || !rung.provider.trim() || typeof rung.model !== 'string' || !rung.model.trim() ||
    (rung.reasoningEffort !== undefined && (typeof rung.reasoningEffort !== 'string' || !rung.reasoningEffort.trim())))) {
    throw new TasteSettingsError('tasteSidecarChain', 'must contain an ordered JSON array of { provider, model, reasoningEffort? } rungs.')
  }
  return chain
}

function tasteSection(flat) {
  const min = flat.tasteGraceMinMs ?? FIELD_DEFAULTS.tasteGraceMinMs
  const max = flat.tasteGraceMaxMs ?? FIELD_DEFAULTS.tasteGraceMaxMs
  for (const key of ['tasteGraceMinMs', 'tasteGraceMaxMs', 'tasteHotMaxEntries', 'tasteHotMaxTokens', 'tasteTimeoutMs']) {
    const value = flat[key]
    if (value !== undefined && (!Number.isSafeInteger(value) || value < (key === 'tasteTimeoutMs' ? 1 : 0))) {
      throw new TasteSettingsError(key, 'must be a valid nonnegative integer (positive for the timeout).')
    }
  }
  if (min > max) throw new TasteSettingsError('tasteGraceMinMs', 'must be less than or equal to tasteGraceMaxMs.')
  const raw = flat.tasteSidecarChain
  if (raw === undefined || (typeof raw === 'string' && !raw.trim())) return undefined
  const chain = parseJsonField(validateTasteChain, raw)
  return chain.length ? chain : undefined
}

/**
 * Regroup the flat (volatile-unwrapped) config into the service's section
 * tree. Pure: no ctx, no events, no node: — the whitelist defaults read is
 * injected. Replicates the previous compute() layering exactly:
 * - JSON-in-string fields (categoryChains/agentChains/disabledCategories/
 *   lspServers/five robash lists) parse through the memoized validators, bad
 *   input throws (fails activation loud);
 * - robash list keys: unset or empty-string dropped; '[]' adds nothing and is
 *   dropped so consumers see ONE shape; a non-empty array becomes additions;
 * - robashDefaultsPath/defaultsReload configure the defaults read and never
 *   reach the section; the product defaults are published as plain arrays.
 * @param {object} config - raw row config (volatile refs allowed)
 * @param {{ readDefaults?: (path?: string) => { tables: object, source: object } }} [options]
 */
export function computeSections(config, { readDefaults } = {}) {
  const flat = flattenConfig(config)
  const sidecarChain = tasteSection(flat)
  const sections = {}
  for (const key of Object.keys(SECTIONS)) {
    const fields = SECTIONS[key]
    const out = {}
    for (const [field, flatKey] of Object.entries(fields)) {
      if (Object.hasOwn(flat, flatKey)) out[field] = flat[flatKey]
    }
    if (key === 'delegate') {
      if (typeof out.categoryChains === 'string' && out.categoryChains.trim().length > 0) {
        out.categoryChains = parseJsonField(chainsValidator('delegateCategoryChains'), out.categoryChains)
      }
      // The two newer delegate keys normalize harder than legacy categoryChains
      // (whose 1.0 shape is kept): an empty string, an empty map, or an empty
      // array is dropped so consumers see ONE shape — present-and-non-empty or
      // absent. Bad JSON still fails activation loud, flat key named.
      if (typeof out.agentChains === 'string') {
        if (out.agentChains.trim().length === 0) {
          delete out.agentChains
        } else {
          const parsed = parseJsonField(chainsValidator('delegateAgentChains'), out.agentChains)
          if (Object.keys(parsed).length === 0) delete out.agentChains
          else out.agentChains = parsed
        }
      }
      if (typeof out.disabledCategories === 'string') {
        if (out.disabledCategories.trim().length === 0) {
          delete out.disabledCategories
        } else {
          const parsed = parseJsonField(jsonStringListValidator('delegateDisabledCategories'), out.disabledCategories)
          if (parsed.length === 0) delete out.disabledCategories
          else out.disabledCategories = parsed
        }
      }
    }
    if (key === 'decisionAgent') {
      if (typeof out.chains === 'string') {
        if (out.chains.trim().length === 0) delete out.chains
        else {
          const parsed = parseJsonField(chainsValidator('decisionAgentChains'), out.chains)
          if (Object.keys(parsed).length === 0) delete out.chains
          else out.chains = parsed
        }
      }
    }
    if (key === 'taste') {
      if (sidecarChain) out.sidecarChain = sidecarChain
      else delete out.sidecarChain
    }
    if (key === 'contextGuard') guardOptions(out)
    if (key === 'lsp' && typeof out.servers === 'string' && out.servers.trim().length > 0) {
      out.servers = parseJsonField(validateLspServers, out.servers)
    }
    if (key === 'robash') {
      // Append semantics: an unset or empty-string list key is dropped so the
      // guard merges no additions; a present non-empty string parses into that
      // list's ADDITIONS — including '[]', which adds nothing. The product
      // defaults never come from here (a patch row can be replaced wholesale);
      // they are published below from the defaults file the plugin reads
      // itself. Bad JSON still fails activation loud.
      for (const [field, flatKey] of ROBASH_LIST_FIELDS) {
        if (typeof out[field] !== 'string') continue
        if (out[field].trim().length === 0) {
          delete out[field]
          continue
        }
        const parsed = parseJsonField(jsonStringListValidator(flatKey), out[field])
        // an explicitly empty array is a no-op addition, i.e. indistinguishable
        // from absent: drop it so the consumer has ONE shape to handle
        if (parsed.length === 0) {
          delete out[field]
          continue
        }
        out[field] = parsed
      }
      // The product defaults, read from the plugin's own data file and
      // therefore immune to whole-value patch composition. Published to the
      // consumer as plain arrays (never callables) so a cached section cannot
      // throw a temporal-dead-zone error when an async consumer reads it late.
      const path = typeof out.defaultsPath === 'string' && out.defaultsPath.trim().length > 0
        ? out.defaultsPath.trim()
        : undefined
      delete out.defaultsPath
      delete out.defaultsReload
      if (readDefaults) {
        const read = readDefaults(path)
        out.defaults = read.tables
        out.defaultsSource = read.source
      }
    }
    if (Object.keys(out).length > 0) sections[key] = out
  }
  return sections
}
