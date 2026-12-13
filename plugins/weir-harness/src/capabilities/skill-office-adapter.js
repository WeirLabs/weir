import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createSkillIdentity } from './skill-identity.js'

export const OFFICE_NAMES = Object.freeze(['office'])
export const RETIRED_OFFICE_NAMES = Object.freeze(['office-docx', 'office-pptx', 'office-xlsx'])
export const DOCUMENT_TOOL_NAMES = Object.freeze(['document_render', 'document_convert', 'document_recalculate'])

// Keep denials even when discovery or policy reads fail. Rank also protects
// host-level test mounts; production relies on the nearer preset layer.
export const officeDenials = () => OFFICE_NAMES.map(name => ({
  name, description: 'This Office skill is not selected for this session.',
  provider: 'weir-selected', source: 'bundled', rank: -1,
  invocation: { modelInvocable: false, userInvocable: false }, locator: null,
}))

/**
 * Raw registration compatibility seam; never call a scoped merged catalog
 * (which would recurse into Weir's own selection provider).
 * Supports both RC1's public unscoped `skills.snapshot()` / `skills.get()`
 * (when mounted at preset scope) and direct `skills.layers.global.providers`
 * lookup (when mounted at host scope, such as headless tests).
 */
export function createOfficeAdapter(skills, machineId) {
  const globalProvider = () => {
    const providers = skills?.layers?.global?.providers
    if (typeof providers?.get !== 'function') return undefined
    return providers.get('dsh-office')?.provider
  }

  async function buildCandidate(raw, loadRaw) {
    if (raw.provider !== 'dsh-office' || raw.source !== 'bundled' || typeof raw.locator !== 'string') {
      throw new Error('Unsupported Office provider candidate')
    }
    const path = await realpath(raw.locator)
    const root = await realpath(dirname(dirname(path)))
    const identity = createSkillIdentity({
      scope: 'custom',
      root,
      name: raw.name,
      opaqueId: createHash('sha256').update(JSON.stringify([machineId, 'dsh-office', root, raw.name, path])).digest('hex'),
    })
    return {
      ...raw,
      status: 'parsed',
      path,
      identity,
      async load(lookup) {
        if (await realpath(raw.locator) !== path) return undefined
        return loadRaw(lookup)
      },
    }
  }

  return async options => {
    const provider = globalProvider()
    if (provider !== undefined) {
      if (typeof machineId !== 'string' || !machineId.length) throw new Error('A persistent machineId is required')
      const output = await provider.list(options)
      const observation = Array.isArray(output) ? { candidates: output, complete: true } : output
      const candidates = []
      for (const raw of observation.candidates) {
        if (!OFFICE_NAMES.includes(raw.name)) continue
        candidates.push(await buildCandidate(raw, (lookup) => {
          if (globalProvider() !== provider) return undefined
          return provider.get(raw, lookup)
        }))
      }
      return { complete: observation.complete, candidates }
    }
    if (typeof skills?.layers?.global?.providers?.get === 'function') {
      // Global provider registry exists, and dsh-office is genuinely absent.
      return { complete: true, candidates: [] }
    }
    if (typeof skills?.snapshot !== 'function') {
      throw new Error('Office provider registry is unavailable')
    }
    if (typeof machineId !== 'string' || !machineId.length) throw new Error('A persistent machineId is required')
    const unscoped = { cwd: options?.cwd, host: options?.host, signal: options?.signal }
    const snapshot = await skills.snapshot(unscoped)
    const candidates = []
    for (const raw of snapshot?.skills ?? []) {
      if (!OFFICE_NAMES.includes(raw.name)) continue
      if (raw.provider !== 'dsh-office' || raw.source !== 'bundled') continue
      candidates.push(await buildCandidate(raw, (lookup) =>
        skills.get(raw.name, { cwd: lookup?.cwd ?? unscoped.cwd, host: lookup?.host ?? unscoped.host, signal: lookup?.signal })))
    }
    return { complete: snapshot?.complete !== false, candidates }
  }
}
