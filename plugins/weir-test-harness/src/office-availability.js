const documents = ['document_render', 'document_convert', 'document_recalculate']

// A masked Agent view alone proves nothing about the two inherited layers.
export async function officeUnavailable(ctx, { cwd, signal, preset, agent }) {
  let stage = 'registration'
  try {
    const registered = () => ctx.skills.layers.global.providers.get('dsh-office') !== undefined
    if (registered() || !preset || !agent || preset === agent) throw new Error()
    stage = 'host-catalog'
    const snapshot = await ctx.skills.snapshot({ cwd, signal })
    if (snapshot.complete !== true || !Array.isArray(snapshot.skills)) throw new Error()
    const providers = new Set()
    for (const row of snapshot.skills) {
      if (!row?.name || typeof row.name !== 'string' || row.name === 'office' || row.provider === 'dsh-office' ||
          typeof row.provider !== 'string' || !/^[\w.-]{1,100}$/.test(row.provider)) throw new Error()
      providers.add(row.provider)
    }
    const tools = {}
    for (const [key, scope] of Object.entries({ host: undefined, preset, agent })) {
      stage = `${key}-tools`
      const entries = ctx.tools.getAll(scope)
      if (!Array.isArray(entries)) throw new Error()
      const listed = entries.filter(tool => !tool?.name || typeof tool.name !== 'string' || tool.name.startsWith('document_')).length
      const missing = documents.filter(name => ctx.tools.get(name, scope) === undefined).length
      tools[key] = { listed, missing }
    }
    stage = 'conflict'
    signal?.throwIfAborted()
    if (registered() || Object.values(tools).some(row => row.listed || row.missing !== documents.length)) throw new Error()
    return { missing: ['office'], providers: [...providers], registered: false, complete: true, tools }
  } catch {
    throw new Error(`Office observation failed: ${stage}`)
  }
}
