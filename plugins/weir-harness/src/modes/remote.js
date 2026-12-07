import { initialModeState, modeView, MODE_PROJECTION_KEY } from './projection.js'

export const name = 'weir-modes-remote'
export const inject = ['typert', 'sessionQuery']
const namespace = 'weirModes'
const serviceKey = 'weirModesRemote'
const methods = ['catalog', 'status', 'save', 'delete', 'duplicate']
const presets = ['weir', 'weir-creative']
const bridge = new Map()
const message = cause => cause instanceof Error ? cause.message : String(cause)

export function feedModesBridge(presetId, face) {
  if (!presets.includes(presetId)) throw new Error(`Unsupported Modes preset "${presetId}".`)
  const faces = bridge.get(presetId) ?? new Set()
  const token = { face }
  faces.add(token)
  bridge.set(presetId, faces)
  return () => {
    faces.delete(token)
    if (faces.size === 0 && bridge.get(presetId) === faces) bridge.delete(presetId)
  }
}

function resolveBridge(presetId, agent, registry) {
  const faces = bridge.get(presetId)
  if (!faces?.size) throw new Error(`Modes are unavailable for preset "${presetId}".`)
  if (faces.size === 1 && !agent) return [...faces][0].face
  const service = agent && registry?.serviceFor?.(agent, 'weirModes')
  if (!service && faces.size === 1 && !registry) return [...faces][0].face
  const matches = [...faces].filter(token => token.face.service === service)
  if (matches.length !== 1) throw new Error('The session’s Modes owner could not be verified.')
  return matches[0].face
}

export function createModesRemote({ sessionQuery, agents = () => undefined, agentPresets = () => undefined, ensure = () => true }) {
  async function access(sessionId, run) {
    if (!ensure()) throw new Error('The Modes channel is unavailable.')
    if (sessionId === null) {
      const preset = presets.find(id => bridge.get(id)?.size === 1)
      if (!preset) throw new Error('The Modes profile is unavailable.')
      return run(resolveBridge(preset), null, null, null)
    }
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('A valid Modes session id is required.')
    const lease = await sessionQuery().observeSession(sessionId)
    try {
      if (lease?.header?.id !== sessionId) throw new Error('The Modes session was not found.')
      if ((lease.header.delegationDepth ?? 0) >= 1) throw new Error('Modes are available only in the main session.')
      const preset = lease.projections?.values?.agentPreset ?? lease.header.agentPreset
      const agent = agents()?.get(sessionId)
      const face = resolveBridge(preset, agent, agentPresets())
      const view = lease.projections?.values?.[MODE_PROJECTION_KEY] ?? modeView(initialModeState())
      return await run(face, { id: sessionId, header: lease.header }, agent, view)
    } finally { lease?.[Symbol.dispose]?.() }
  }
  const mutate = (method, sessionId, request) => access(sessionId, (face, session) => {
    try {
      if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('A mode definition request is required.')
      if (!session && (request.scope === 'project' || request.sourceScope === 'project')) throw new Error('Project mode management requires a session.')
      const result = face.storeFor(session)[method](request)
      return method === 'delete' ? { ok: true, id: result } : { ok: true, entry: result }
    } catch (cause) { return { ok: false, error: message(cause) } }
  })
  return {
    catalog: sessionId => access(sessionId, async (face, session, agent) => ({
      ...face.storeFor(session).catalog(),
      enabledSkills: session ? await face.skills.list(agent ?? { id: session.id, session }) : [],
      capabilityPresets: await face.capabilityNames(session?.header?.cwd).catch(() => []),
    })),
    status: sessionId => access(sessionId, (face, session, agent, view) => {
      if (!session) throw new Error('Mode status requires a session.')
      return face.runtime.statusFor(session, view, agent)
    }),
    save: (sessionId, request) => mutate('save', sessionId, request),
    delete: (sessionId, request) => mutate('delete', sessionId, request),
    duplicate: (sessionId, request) => mutate('duplicate', sessionId, request),
  }
}

export function modesContribution() {
  const parameter = name => ({ name, wire: name, source: 'json', codec: { mode: 'src-json' } })
  return {
    package: 'weir-modes', face: 'host', schemas: [], model: { services: [], events: [], objects: [] },
    invocations: methods.map(method => ({
      id: `weir-modes.${namespace}.${method}`, service: serviceKey, namespace, method, invocation: { kind: 'direct' },
      parameters: ['catalog', 'status'].includes(method) ? [parameter('sessionId')] : [parameter('sessionId'), parameter('request')],
      result: { mode: 'src-json' },
    })),
  }
}

export function apply(ctx) {
  const typert = ctx.get('typert')
  const complete = () => methods.every(method => typert.local.get(`${namespace}/${method}`))
  let disposed = false, queued = false
  const register = () => {
    if (disposed || complete()) return complete()
    try { typert.register(modesContribution()) }
    catch (cause) { if (!complete()) ctx.logger?.warn?.(`Modes remote registration failed: ${message(cause)}`) }
    return complete()
  }
  if (!ctx.root.get(serviceKey)) {
    const service = createModesRemote({ sessionQuery: () => ctx.root.get('sessionQuery'), agents: () => ctx.root.get('agents'), agentPresets: () => ctx.root.get('agentPresets') })
    service.typertRemote = Object.freeze({ service, serviceKey, namespace })
    ctx.root.reflect.provide(serviceKey, Object.freeze(service))
  }
  register()
  const off = typert.local.subscribe?.(() => {
    if (queued || disposed || complete()) return
    queued = true
    queueMicrotask(() => { queued = false; if (!disposed) register() })
  })
  ctx.effect(() => () => { disposed = true; off?.() }, 'weir modes remote')
}
