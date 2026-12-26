import { apply } from '../../src/intent-gate/index.js'
import { userTextMessage } from '../../src/shared/user-message.js'

export default async function run(field) {
  if (field === 'fences') {
    const { stripQuotedRegions } = await import('../../src/intent-gate/matcher.js')
    return stripQuotedRegions('before\n' + '```js\n'.repeat(21000) + 'deep work')
  }
  if (field === 'stream') {
    const { createClassifier } = await import('../../src/intent-gate/classifier.js')
    let signal, reads = 0
    const llm = { async *stream(options) {
      signal = options.signal
      while (true) { reads++; yield { type: 'usage' } }
    } }
    const classify = createClassifier({ llm, mode: 'llm', routeOverride: { provider: 'mock', model: 'mock' } })
    const hit = await classify('hello', [{ id: 'test' }])
    return { hit, bounded: reads < 300, aborted: signal.aborted }
  }
  let handler, calls = 0
  const dispose = apply({
    get: name => name === 'profileContext' ? { name: 'test', home: process.env.HOME } : undefined,
    on: (_, listener) => { handler = listener },
    llm: { async *stream() { calls++ } },
  }, {
    classifier: 'llm', classifierTimeoutMs: 350, classifierModel: 'mock', classifierProvider: 'mock',
    intents: [{ id: 'test', matchers: ['keyword'], [field]: ['^(a+)+$'], injection: { kind: 'message', text: 'hit' } }],
  })
  try {
    const agent = { id: 'test', session: {} }
    const start = performance.now()
    const result = await handler({ agent, messages: [userTextMessage('a'.repeat(47) + '!', 'user')] }, () => ({ kind: 'enter', messages: [] }))
    return { calls, messages: result.messages.length, waited: performance.now() - start > 150 }
  } finally { await dispose() }
}

export function second() { return 'ready' }
