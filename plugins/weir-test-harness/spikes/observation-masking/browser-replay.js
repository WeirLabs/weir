// Offline fixture boundary: installed bootstrap supplies its real React,
// Cordis and primitives. Capture registrations without a running app host.
const { modules, fixture, dictionaries, WebBuiltins } = window.maskReplay
const [packages, setBuiltins] = WebBuiltins
setBuiltins({ create({ staticModules }) {
  Object.assign(modules, staticModules)
  return { manifest: { plugins: [] }, entries: { start: () => { throw new Error('OFFLINE_REPLAY_NO_HOST') } } }
} })

async function render() {
  const load = name => new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = `./${name}.js`
    script.onload = resolve
    script.onerror = reject
    document.head.append(script)
  })
  for (const name of packages) await load(name)
  const React = modules.react
  const h = React.createElement
  const conv = modules['@deepseek-ai/dsh-client-ui-conversation']
  const context = new modules['@deepseek-ai/cordis'].Context()
  const events = new conv.ConversationEventRegistry(context)
  const views = new conv.ConversationViewRegistry(context)
  const captured = new Map()
  const slots = { inject: (_name, cb) => { const effect = cb(); if (effect?.next) [...effect] },
    register: (options, component) => { captured.set(`${options.name}:${options.key ?? ''}`, { component, locale: options.locale }); return () => {} },
    registerFactory: () => () => {}, getVersion: () => 0 }
  const store = { getSnapshot: () => ({}), subscribe: () => () => {} }
  const translate = ns => (key, vars) => (dictionaries[ns]?.[key] ?? key).replace(/\{(\w+)\}/g, (m, k) => vars?.[k] ?? m)
  const locale = { register: () => () => {}, bind: translate }
  const toolEvents = { register: definition => { if (definition.kind === 'tool-call') events.register(definition) }, registerFallback: () => {} }
  const ctx = { uiConversation: { events: toolEvents, views, groups: { register: () => {} } }, uiSession: { provide: () => {} },
    effect: fn => fn(), inject: () => {}, get: () => ({ state: store }), configForms: { get: () => store },
    slots, locale, remote: {}, sessions: {}, on: () => () => {}, plugin: plugin => plugin.apply(ctx) }
  modules['@deepseek-ai/dsh-client-ui-chat'].apply(ctx)
  modules['@deepseek-ai/dsh-client-ui-tool'].apply(ctx)
  const native = fixture.events
  const targets = native.filter(e => e.type === 'tool/result' && e.surfaceOp?.op === 'replace')
    .map(replacement => ({ replacement, original: native[replacement.surfaceOp.startSeq] }))
  if (targets.length !== 2) throw new Error('Expected two native replacement events')
  const cut = native.findIndex(e => e.type === 'compaction/prune')
  const end = targets.at(-1).replacement.seq + 1
  const record = event => ({ event })
  const make = eventsIn => {
    const assembler = new conv.ConversationNodeAssembler(events, views)
    assembler.replaceWindow(eventsIn.map(record), false)
    assembler.activateTarget('chat')
    return assembler
  }
  const before = make(native.slice(0, cut))
  const retained = make(native.slice(0, end))
  const incremental = make(native.slice(0, cut))
  for (const event of native.slice(cut, end)) incremental.append(record(event))
  incremental.flush()
  const nodeOf = (assembler, callId) => [...assembler.snapshot('chat').nodes.values()].find(n => n.kind === 'tool-call' && n.data.root.callId === callId)
  const originalText = node => node?.data.root.content?.[0]?.text
  const rows = targets.map(({ original, replacement }) => {
    const callId = original.data.message.toolCallId
    const prior = nodeOf(before, callId)
    const warm = nodeOf(incremental, callId)
    const cold = nodeOf(retained, callId)
    if (!cold || originalText(prior) !== original.data.message.content[0].text || originalText(warm) !== originalText(prior) || originalText(cold) !== originalText(prior)) {
      throw new Error(`Shipped chat behavior changed for ${callId}`)
    }
    const replacementOnly = make(native.slice(0, end).filter(e => e.seq !== original.seq))
    const negative = nodeOf(replacementOnly, callId)
    if (originalText(negative) === originalText(prior) || originalText(negative) === replacement.data.message.content[0].text) {
      throw new Error(`Replacement-only control unexpectedly has body for ${callId}`)
    }
    return { node: cold, callId, name: cold.data.root.call.name, originalSeq: original.seq, replacementSeq: replacement.seq,
      incrementalSeq: warm.data.root.seq, coldSeq: cold.data.root.seq, replacementOnlyHasBody: Boolean(originalText(negative)) }
  })
  const common = { sessionId: fixture.header.id, cwd: fixture.header.cwd, resolveFilePath: path => path,
    useHostInfo: fn => fn({}), useSessions: fn => fn({ byId: { [fixture.header.id]: fixture.header } }),
    useContextMenu: () => ({ getTriggerProps: () => ({}) }), openFile: () => {} }
  function useDisclosure() {
    const [expanded, set] = React.useState(false)
    return { expanded, toggle: () => set(value => !value) }
  }
  const card = captured.get('conversation.chat.node:tool-call')
  const renderSlot = (slot, props, opts) => {
    const slotEntry = captured.get(`${slot}:${opts?.entryKey}`)
    return slotEntry ? h(slotEntry.component, { ...common, ...props, t: translate(slotEntry.locale) }) : opts?.fallback ?? null
  }
  const root = document.createElement('main')
  root.id = 'mask-replay'
  document.body.append(root)
  modules['react-dom/client'].createRoot(root).render(h(React.Fragment, null,
    h('header', null, h('h1', null, 'Observation masking · renderer replay'),
      h('p', null, 'Installed DSH Web renderers • replayed native CLI events • no live user session')),
    ...rows.map(r => h('section', { key: r.callId }, h('h2', null, `${r.name} · native result #${r.originalSeq} → replacement #${r.replacementSeq}`),
      h(card.component, { ...common, node: r.node, renderSlot, useDisclosure, t: translate(card.locale) })))))
  window.maskReport = rows.map(({ node, ...rest }) => rest)
}
window.runMaskReplay = render
