import { isDelegatedChild } from '../../shared/child-scope.js'
import { TASTE_CATEGORIES, TASTE_SCOPES, TASTE_TIERS, TUPLE_LIMITS, TasteContractError, canonicalText } from '../store/contracts.js'

const objectSchema = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false })
const tupleDescriptions = {
  when: 'Situation in which this preference applies.',
  prefer: 'Preferred action or outcome.',
  over: 'Alternative to avoid.',
  because: 'Reason for this preference.',
}
const tupleProperties = Object.fromEntries(Object.entries(TUPLE_LIMITS).map(([key, maxLength]) => [key, { type: 'string', minLength: 1, maxLength, description: tupleDescriptions[key] }]))
const text = value => [{ type: 'text', text: value }]

function rememberSession(agent) {
  if (!agent?.session || isDelegatedChild({ agent }) || agent.session.header?.origin === 'subagent') {
    throw new TasteContractError('ROOT_SESSION_REQUIRED', 'Only a root session can remember a preference.')
  }
  return agent.session
}

function recallView({ entryId, when, prefer, over, because, exceptions, categories, scope, status, tier }) {
  return { entryId, when, prefer, over, because, exceptions, categories, scope, status, tier }
}

export function createTasteTools(getBroker) {
  const requireBroker = () => {
    const broker = getBroker()
    if (!broker) throw new TasteContractError('TASTE_UNAVAILABLE', 'The taste broker is unavailable.')
    return broker
  }
  return [
    {
      name: 'taste_recall', description: 'Recall active or trial user preferences relevant to this workspace.',
      parameters: objectSchema({
        query: { type: 'string', maxLength: 1000, description: 'Search text. An empty string lists preferences subject to category and scope filters.' },
        category: { type: 'string', enum: TASTE_CATEGORIES, description: 'Only preferences tagged with this category.' },
        scope: { type: 'string', enum: TASTE_SCOPES, description: 'Omit for global and current workspace. Workspace-only returns nothing if unbound.' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum matches (default 8).' },
      }, ['query']),
      isConcurrencySafe: () => true,
      output: { schema: { type: 'object' }, render: (_args, value) => text(value.entries.length ? JSON.stringify(value.entries) : 'No matching preferences.') },
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        const entries = await requireBroker().recall(args, exec.agent?.session, exec.signal)
        return { entries: entries.map(recallView) }
      },
    },
    {
      name: 'taste_remember', description: 'Save an active preference only when the user explicitly asks you to remember it. A matching preference is updated rather than duplicated.',
      parameters: objectSchema({
        ...tupleProperties,
        exceptions: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 400 }, maxItems: 32, description: 'Merge unique exceptions on update; [] keeps existing exceptions.' },
        scope: { type: 'string', enum: TASTE_SCOPES, description: 'Default global; workspace requires a bound workspace.' },
        categories: { type: 'array', items: { type: 'string', enum: TASTE_CATEGORIES }, description: 'Omit for general on creation or to keep categories on update. Supply a replacement list or [] to clear.' },
        tier: { type: 'string', enum: TASTE_TIERS, description: 'Omit for auto on creation or to keep the current tier on update.' },
      }, Object.keys(TUPLE_LIMITS)),
      output: { schema: { type: 'object', properties: { entryId: { type: 'string' } } }, render: (_args, value) => text(`Preference saved (${value.entryId}).`) },
      async execute(args, exec) {
        const session = rememberSession(exec.agent)
        exec.signal?.throwIfAborted()
        const entry = await requireBroker().remember(args, session, { acknowledgeInSession: true, signal: exec.signal })
        return { entryId: entry.entryId }
      },
    },
  ]
}

export function parseRememberInput(rawInput) {
  const inputText = typeof rawInput === 'string' ? rawInput.replace(/^\s*\/remember(?:\s+|$)/i, '').trim() : ''
  // Accept a structured tuple without a model round-trip; plain text is kept verbatim.
  if (inputText.length <= 20_000 && inputText.startsWith('{')) {
    try {
      const input = JSON.parse(inputText)
      if (Object.keys(TUPLE_LIMITS).every(key => typeof input?.[key] === 'string')) return input
    } catch { /* Plain preference text may start with a brace. */ }
  }
  const prefer = canonicalText(inputText, 'Preference', TUPLE_LIMITS.prefer)
  return { when: 'When this preference applies', prefer, over: 'Using the default approach instead', because: 'The user explicitly asked to remember this preference.' }
}

export function createRememberCommand(getBroker) {
  return {
    name: 'remember', description: 'Remember a personal preference.', input: { hint: '<preference>' }, recordInput: false,
    async handler({ rawInput, agent, signal }) {
      try {
        const session = rememberSession(agent)
        signal?.throwIfAborted()
        const broker = getBroker()
        if (!broker) throw new TasteContractError('TASTE_UNAVAILABLE', 'The taste broker is unavailable.')
        const entry = await broker.remember(parseRememberInput(rawInput), session, { signal })
        return { kind: 'success', text: `Preference saved (${entry.entryId}).` }
      } catch (error) {
        return { kind: 'error', text: error instanceof TasteContractError ? error.message : 'The preference could not be saved.' }
      }
    },
  }
}
