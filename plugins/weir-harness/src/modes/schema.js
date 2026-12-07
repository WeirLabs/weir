const RESERVED = new Set(['default', 'off', 'list', 'status', 'pin'])
export function validModeId(id) {
  return typeof id === 'string' && /^[a-z0-9-]+$/.test(id) && !RESERVED.has(id)
}

export function assertModeId(id) {
  if (!validModeId(id)) throw new Error(`Invalid or reserved mode id: ${JSON.stringify(id)}.`)
  return id
}

function object(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error(`${label} must be a mapping.`)
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new Error(`Unknown field ${label}.${key}.`)
  return value
}

function text(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a non-empty string.`)
  return value
}

function fields(input, label, validators) {
  object(input, Object.keys(validators), label)
  return Object.fromEntries(Object.entries(validators).flatMap(([key, validate]) =>
    Object.hasOwn(input, key) ? [[key, validate(input[key], `${label}.${key}`)]] : []))
}

function list(value, label, validate = text) {
  if (!Array.isArray(value)) throw new Error(`${label} must be a list.`)
  return Array.from(value, (item, index) => validate(item, `${label}[${index}]`))
}

const choice = (...values) => (value, label) => {
  if (!values.includes(value)) throw new Error(`${label} must be one of: ${values.join(', ')}.`)
  return value
}
const boolean = (value, label) => {
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean.`)
  return value
}
const routeFields = { provider: text, model: text, reasoningEffort: text }
function model(input, label) {
  const route = (value, name) => {
    const result = fields(value, name, routeFields)
    text(result.provider, `${name}.provider`)
    text(result.model, `${name}.model`)
    return result
  }
  if (input && Object.hasOwn(input, 'chain')) {
    const result = fields(input, label, { chain: (v, l) => list(v, l, route), restoreOnExit: boolean })
    if (!result.chain.length) throw new Error(`${label}.chain must not be empty.`)
    return result
  }
  const result = fields(input, label, { ...routeFields, restoreOnExit: boolean })
  text(result.provider, `${label}.provider`)
  text(result.model, `${label}.model`)
  return result
}

export function validateDefinition(input, expectedId = undefined) {
  const definition = fields(input, 'mode', {
    id: assertModeId, name: text, description: text, icon: text, color: text, skills: list,
    tools: (v, l) => fields(v, l, {
      preset: choice('all', 'readonly', 'edit-only', 'custom'), bash: choice('all', 'readonly', 'deny'), allow: list, deny: list,
    }),
    capabilityPreset: text, restoreCapabilitiesOnExit: boolean, model, permissionPreset: text,
    orchestration: (v, l) => fields(v, l, {
      delegation: choice('allow', 'readonly-only', 'deny'), todoDriver: boolean, worktree: choice('allow', 'deny'),
    }),
    instructions: (v, l) => {
      if (typeof v !== 'string') throw new Error(`${l} must be Markdown text.`)
      return v.replace(/\r\n?/g, '\n')
    },
  })
  assertModeId(definition.id)
  text(definition.name, 'mode.name')
  if (expectedId !== undefined && expectedId !== definition.id) throw new Error(`Mode id "${definition.id}" must match filename "${expectedId}.md".`)
  definition.instructions ??= ''
  return definition
}

export function modeBadge({ kind, id, name, scope, description, icon, color }) {
  return { kind, id, name, ...(scope && { scope }), ...(description && { description }), ...(icon && { icon }), ...(color && { color }) }
}

/** The same effective policy shape is used for file modes and Sticky Skills. */
export function resolveModePolicy(definition, scope = undefined, kind = 'file') {
  const preset = definition.tools?.preset ?? 'all'
  const readonly = preset === 'readonly'
  const { model: configured } = definition
  return {
    ...modeBadge({ ...definition, kind, scope }), instructions: definition.instructions ?? '', skills: definition.skills ?? [],
    tools: {
      preset, bash: definition.tools?.bash ?? (readonly ? 'readonly' : preset === 'edit-only' ? 'deny' : 'all'),
      allow: definition.tools?.allow ?? null, deny: definition.tools?.deny ?? [],
    },
    orchestration: {
      delegation: definition.orchestration?.delegation ?? (readonly ? 'readonly-only' : 'allow'),
      todoDriver: definition.orchestration?.todoDriver ?? !readonly,
      worktree: definition.orchestration?.worktree ?? (readonly ? 'deny' : 'allow'),
    },
    model: configured ? { chain: configured.chain ?? [{ provider: configured.provider, model: configured.model, ...(configured.reasoningEffort && { reasoningEffort: configured.reasoningEffort }) }], restoreOnExit: configured.restoreOnExit !== false } : null,
    capabilityPreset: definition.capabilityPreset ?? null,
    restoreCapabilitiesOnExit: definition.restoreCapabilitiesOnExit !== false,
    permissionPreset: definition.permissionPreset ?? null,
  }
}
