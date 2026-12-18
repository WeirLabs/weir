import { registerHooks } from 'node:module'
import { describe } from 'node:test'

// 3.1.0 exported the same factory, but its result lacked attach and detach.
// Resolve the retired URL even when the current package no longer ships it.
const retired = new URL('../../src/modes/runtime.js', import.meta.url).href
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === retired) return { url: retired, shortCircuit: true }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url !== retired) return next(url, context)
    const source = 'export function createModeRuntime() { return { dispose() {} } }'
    return { format: 'module', source, shortCircuit: true }
  },
})
try {
  await import(retired)
} finally { hooks.deregister() }

describe('native update with the 3.1.0 mode runtime cached', async () => {
  await import('./preset-selection.test.js')
})
