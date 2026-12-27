// Weir settings: one profile-level config holder for the whole Weir
// settings tree. This row is now a THIN WIRING shell: the schema (Config),
// the section regrouping, the JSON-field parsing, and the volatile-ref
// unwrapping live in the pure modules ./sections.js and ./volatile.js (see
// docs/features/preset-packaging.md); the LSP endpoint wiring lives in
// src/lsp/admin.js (wireLspAdmin) and is only INVOKED here (S19).
//
// The schema carries NO defaults on purpose: after cordis validation the row
// config contains only the values the user actually set, so the settings
// service can overlay them over preset-row config without clobbering
// bundle-shipped defaults (layering: module defaults ← row config ← service).
import { createWhitelistSection } from './resolve.js'
import { computeSections } from './sections.js'
import { wireLspAdmin } from '../lsp/admin.js'
import { wireEnvAdmin } from './env-admin.js'

export { Config } from './sections.js'

const name = 'weir-settings'
const inject = []

// Arrow apply: cordis must retain the returned endpoint disposer, not construct it.
export function createSettingsPlugin() {
return (ctx, config = {}) => {
  const compute = () => computeSections(config)
  compute() // Malformed sections fail activation before registering the service.
  const whitelist = createWhitelistSection(config, ctx.logger)
  const listeners = new Set()
  // Host-plane service: preset modules read their override section on demand.
  ctx.reflect.provide('weirSettings', {
    get(key) {
      if (key === 'robash') return whitelist.get()
      return compute()[key]
    },
    /** Subscribe to volatile settings commits (loader/volatile-update). */
    onChange(callback) {
      listeners.add(callback)
      return () => listeners.delete(callback)
    },
  })
  ctx.on('loader/volatile-update', () => {
    whitelist.update()
    for (const callback of listeners) callback()
  })

  // Settings page policy; optional in compositions without the forms service.
  try {
    ctx.get('settings')?.configure?.({ auto: true })
  } catch {
    // page policy is best-effort
  }

  // LSP management endpoints (status/install over the community catalog):
  // INVOKED here on the profile-level settings row so the preset needs no new
  // package subpath (S19: new exports require an app restart); the wiring body
  // (inject tuple, registry builder, disposer bookkeeping) lives in
  // src/lsp/admin.js. The registry is live: user `lspServers` merge over the
  // built-in catalog.
  const offLspAdmin = wireLspAdmin(ctx, () => compute().lsp?.servers)

  // Environment facts endpoint (settings-page `when: { env }` rows): same
  // settings-row wiring as the LSP endpoints above (S19).
  const offEnvAdmin = wireEnvAdmin(ctx)
  return () => {
    const stopped = whitelist.close()
    offLspAdmin(); offEnvAdmin(); listeners.clear()
    return stopped
  }
}
}
const apply = createSettingsPlugin()

export { name, inject, apply }
