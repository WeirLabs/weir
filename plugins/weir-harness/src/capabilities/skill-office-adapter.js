import { createHash } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { skillSource } from './skill-source-probe.js'
import { MAX_FILE } from './skill-source-contract.js'
import { limited, check } from '../process/deadline.js'
import { dirname, join } from 'node:path'
import { createSkillIdentity, skillIdentityKey } from './skill-identity.js'

export const OFFICE_NAMES = Object.freeze(['office'])
export const RETIRED_OFFICE_NAMES = Object.freeze(['office-docx', 'office-pptx', 'office-xlsx'])
export const DOCUMENT_TOOL_NAMES = Object.freeze(['document_render', 'document_convert', 'document_recalculate'])

const officeOpaqueId = (machineId, root, name, path) =>
  createHash('sha256').update(JSON.stringify([machineId, 'dsh-office', root, name, path])).digest('hex')

// Keep denials even when discovery or policy reads fail. Rank also protects
// host-level test mounts; production relies on the nearer preset layer.
export const officeDenials = () => OFFICE_NAMES.map(name => ({
  name, description: 'This Office skill is not selected for this session.',
  provider: 'weir-selected', source: 'bundled', rank: -1,
  invocation: { modelInvocable: false, userInvocable: false }, locator: null,
}))

const suffix = '\n\n## Python environment\n\n'
function matches(raw, path) {
  return raw?.name === 'office' && raw.provider === 'dsh-office' && raw.source === 'bundled' &&
    raw.resourceBase?.kind === 'directory' && raw.resourceBase.path === dirname(path).replaceAll('\\', '/') &&
    raw.invocation?.modelInvocable === true && raw.invocation.userInvocable === true &&
    typeof raw.description === 'string' && raw.description.length > 0 && raw.description.length <= 16384
}

const hash = text => createHash('sha256').update(text).digest('hex')

// Per mount. Only a verified read inside the host invocation can issue a ticket.
export function officeDelivery(ctx, snapshot, sync) {
  const calls = new AsyncLocalStorage()
  const pending = new WeakMap()
  const delivered = new WeakMap()
  const valid = (agent, ticket) => {
    try {
      return Boolean(ticket && ticket.agent === agent && ticket.session === agent.session &&
        ctx.get('agents').get(agent.id) === agent && ticket.snapshot === snapshot(agent) &&
        ticket.snapshot?.state === 'ready' && ticket.source?.current() &&
        ticket.snapshot.skills.some(row => skillIdentityKey(row) === skillIdentityKey(ticket.source.identity)))
    } catch { return false }
  }
  const live = ticket => ticket && !ticket.signal.aborted && performance.now() < ticket.until && valid(ticket.agent, ticket)
  const start = ({ agent, signal }) => ({ agent, session: agent.session, signal, snapshot: snapshot(agent), until: performance.now() + 5000 })
  const grant = ticket => {
    if (!live(ticket)) return
    const { agent, session, source, snapshot } = ticket
    delivered.set(agent, { agent, session, source, snapshot })
    sync(agent)
  }
  ctx.on?.('tools/execute', async (exec, next) => {
    if (!exec.agent || !exec.signal || exec.name !== 'skill' || exec.arguments?.name !== 'office') return next()
    const ticket = start(exec)
    try {
      const result = await calls.run(ticket, next)
      if (live(ticket) && !result?.isError && result?.value?.content === ticket.content) {
        ticket.value = new WeakRef(result.value)
        ticket.hash = hash(ticket.content)
        pending.set(exec, ticket)
      }
      return result
    } finally { ticket.content = null }
  }, { prepend: true })
  ctx.on?.('tools/result', (exec, result) => {
    const ticket = pending.get(exec)
    pending.delete(exec)
    const value = result?.value
    if (ticket && result && !result.isError && ticket.agent === exec.agent && ticket.signal === exec.signal &&
        exec.name === 'skill' && exec.arguments?.name === 'office' && value?.resourceBase?.kind === 'directory' &&
        value.resourceBase.path === join(ticket.source.identity.root, 'office').replaceAll('\\', '/') &&
        value && ticket.value.deref() === value && value.name === 'office' && value.provider === 'weir-selected' &&
        typeof value.content === 'string' && value.content.length <= MAX_FILE && hash(value.content) === ticket.hash) grant(ticket)
  })
  const slash = new WeakMap()
  function invocation(message) {
    if (message?.source?.kind !== 'skill-invocation' || message.source.name !== 'office' || !message.id ||
        message.content?.length !== 1 || message.content[0]?.type !== 'text') return
    const text = message.content[0].text
    if (typeof text === 'string' && text.length <= MAX_FILE + 32768) return text
  }
  async function preStep(step, next) {
    if (!step.agent?.session || !step.signal) return next()
    const ticket = start(step)
    slash.delete(ticket.session)
    const existing = new Set(step.messages?.map?.(message => message.id))
    try {
      const decision = await calls.run(ticket, next)
      if (decision?.kind === 'enter' && live(ticket) && Array.isArray(decision.messages)) {
        for (const message of decision.messages) {
          const text = invocation(message)
          if (!text || existing.has(message.id) || !text.includes(ticket.content)) continue
          ticket.id = message.id
          ticket.hash = hash(text)
          slash.set(ticket.session, ticket)
          break
        }
      }
      return decision
    } finally { ticket.content = null }
  }
  // The native post-commit feed, as in tool-usage-observability; never write to the session.
  const committedSessionEvent = ['session', 'event'].join('/')
  ctx.on?.(committedSessionEvent, (session, event) => {
    const ticket = slash.get(session)
    if (!ticket || event.type !== 'user/message' || event.data.id !== ticket.id) return
    slash.delete(session)
    const text = invocation(event.data)
    if (text && hash(text) === ticket.hash) grant(ticket)
  })
  return {
    preStep,
    changed: () => sync(),
    reader(agent, source) {
      const proof = { agent, session: agent.session, snapshot: snapshot(agent), source }
      return () => valid(agent, proof)
    },
    read(lookup, source, content) {
      const ticket = calls.getStore()
      if (!ticket || ticket.agent !== lookup.scope || ticket.signal !== lookup.signal) return
      ticket.source = source
      ticket.content = content
    },
    allowed(agent) {
      if (valid(agent, delivered.get(agent))) return true
      delivered.delete(agent)
      return false
    },
  }
}
export function createOfficeAdapter(skills, machineId, anchor, delivery = undefined, mount = undefined) {
  const pool = { active: 0, max: 8 }
  let generation = {}
  function revoke() {
    generation = {}
    delivery?.changed()
  }
  mount?.addEventListener('abort', revoke, { once: true })
  const budgetFor = (options, context) => ({ owner: context.owner,
    until: Math.min(context.until ?? Infinity, performance.now() + 1500),
    signal: AbortSignal.any([options?.signal, context.signal].filter(Boolean)),
  })
  async function list(provider, options, budget, path) {
    const output = await limited(pool, budget.until, budget.signal, signal => provider.list({ ...options, signal }))
    const rows = Array.isArray(output) ? output : output?.candidates
    if ((!Array.isArray(output) && output?.complete !== true) || !Array.isArray(rows) || rows.length > 32) return null
    const matchesOffice = rows.filter(row => row?.name === 'office')
    if (matchesOffice.length > 1) return null
    const raw = matchesOffice[0]
    if (raw && (!matches(raw, path) || raw.locator !== path || !Number.isFinite(raw.rank))) throw new Error('Unsupported Office provider candidate')
    return raw
  }
  async function discover(options, context) {
    let epoch = generation
    const providers = skills?.layers?.global?.providers
    if (typeof providers?.get !== 'function') throw new Error('Office provider registry is unavailable')
    const registration = providers.get('dsh-office')
    const provider = registration?.provider
    const current = () => !mount?.aborted && epoch === generation && skills.layers.global.providers.get('dsh-office') === registration && registration.provider === provider
    if (!provider) return { complete: true, candidates: [] }
    const packages = dirname(dirname(anchor))
    const root = join(packages, 'dsh-skill-office/assets')
    const path = join(root, 'office/SKILL.md')
    if (!machineId || anchor !== join(packages, 'dsh/package.json') || provider.name !== 'dsh-office') throw new Error('Unsupported Office installation')
    const verify = budget => skillSource({ op: 'office', root: packages }, budget)
    const budget = budgetFor(options, context)
    const asset = await verify(budget)
    if (!current()) throw new Error('Office registration changed')
    const raw = await list(provider, options, budget, path)
    if (!current() || raw === null || (await verify(budget)).digest !== asset.digest || !current()) return { complete: false, candidates: [] }
    const candidates = []
    if (raw) {
      if (generation.digest && (generation.digest !== asset.digest || generation.registration !== registration || generation.provider !== provider)) {
        revoke()
        epoch = generation
      }
      Object.assign(epoch, { digest: asset.digest, registration, provider })
      const identity = createSkillIdentity({ scope: 'custom', root, name: raw.name, opaqueId: officeOpaqueId(machineId, root, raw.name, path) })
      const summary = { name: 'office', provider: 'dsh-office', source: 'bundled', description: raw.description,
        invocation: { modelInvocable: true, userInvocable: true }, resourceBase: { kind: 'directory', path: raw.resourceBase.path } }
      const rank = raw.rank
      const consistent = row => row && row.rank === rank && row.description === summary.description
      candidates.push({ ...summary, rank, locator: path, status: 'parsed', path, identity, current,
        reader: agent => delivery?.reader(agent, { identity, current }) ?? current,
        async load(lookup, context = {}) {
          let value
          try { return value = await load(lookup, context) }
          finally { if (!value && current() && !context.signal?.aborted && !lookup?.signal?.aborted) revoke() }
        },
      })
      async function load(lookup, context) {
        const budget = budgetFor(lookup, context)
        if (!current() || (await verify(budget)).digest !== asset.digest || !current()) return undefined
        const candidate = await list(provider, lookup, budget, path)
        if (!consistent(candidate) || !current()) return undefined
        const loaded = await limited(pool, budget.until, budget.signal, signal => provider.get(candidate, { ...lookup, signal }))
        if (!current() || !matches(loaded, path) || loaded.description !== summary.description) return undefined
        const { content } = loaded
        if (typeof content !== 'string' || content.length > MAX_FILE || Buffer.byteLength(content) > MAX_FILE ||
          !content.startsWith(suffix, asset.length) || content.length <= asset.length + suffix.length ||
          hash(content.slice(0, asset.length)) !== asset.digest) return undefined
        const final = await list(provider, lookup, budget, path)
        if (!consistent(final) || !current() || (await verify(budget)).digest !== asset.digest) return undefined
        check(budget.until, budget.signal)
        if (!current()) return undefined
        delivery?.read(lookup, { identity, current }, content)
        return { ...summary, content }
      }
    }
    return { complete: true, candidates }
  }
  return async (options, previous, context = {}) => {
    const epoch = generation
    let result
    try { return result = await discover(options, context) }
    finally {
      if (epoch === generation && !result?.candidates.length && !context.signal?.aborted && !options?.signal?.aborted) revoke()
    }
  }
}
