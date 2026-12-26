import { locatorFor } from './skill-source-contract.js'
import { skillSource } from './skill-source-probe.js'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { createSkillIdentity } from './skill-identity.js'
import { canonicalPathKey } from './skill-applicability.js'
import { requireSkillScanPaths } from './skill-scan-path-registry.js'
import { check, limited } from '../process/deadline.js'

const provenancePool = { active: 0, max: 32 }

export const SKILL_ROOT_RANKS = Object.freeze({ 'project-dsh': 100, 'project-agents': 200, custom: 300, 'user-dsh': 400, 'user-agents': 500, bundled: 600 })
// Pin the probe's observation for this scan only, not in the public identity.
const resolvedKeys = new WeakMap()

/** Find the nearest .git ancestor, including worktree .git files; otherwise use cwd. */
export async function findProjectRoot(cwd, options = {}) {
  try { return await skillSource({ op: 'project', root: resolve(cwd) }, options) }
  catch (cause) { throw new Error('Skill project root cannot be verified', { cause }) }
}

/** Homes are supplied by the host adapter, not inferred from the process profile. */
export async function resolveSkillRoots({ cwd, dshHome, agentsHome, customSkillDirs = [], bundledSkillDir, weirBuiltinDir, includeDefaultRoots = true, skillScanPathRegistry }, options = {}) {
  options = { until: performance.now() + 5000, ...options }
  const roots = []
  const add = (path, source, scope, extra = {}) => roots.push({ path: resolve(path), source, scope, rank: SKILL_ROOT_RANKS[source], ...extra })
  if (includeDefaultRoots && cwd !== undefined) {
    const projectRoot = await findProjectRoot(cwd, options)
    add(join(projectRoot, '.dsh/skills'), 'project-dsh', 'project', { projectRoot })
    add(join(projectRoot, '.agents/skills'), 'project-agents', 'project', { projectRoot })
  }
  for (const path of customSkillDirs) add(path, 'custom', 'custom')
  // Weir's former customSkillDirs mount had rank 300, not host bundled rank 600.
  if (weirBuiltinDir !== undefined) add(weirBuiltinDir, 'custom', 'weir-builtin', { trustedHost: true })
  if (includeDefaultRoots) {
    if (!dshHome || !agentsHome) throw new TypeError('Explicit dshHome and agentsHome are required')
    add(join(dshHome, 'skills'), 'user-dsh', 'user', { skipSystem: true })
    add(join(agentsHome, 'skills'), 'user-agents', 'user')
  }
  // Host bundles are not automatically Weir-owned or selected.
  if (bundledSkillDir !== undefined) add(bundledSkillDir, 'bundled', 'custom', { trustedHost: true })
  // Existing composition/default roots keep their source, scope and rank. User
  // registry roots append in registry order and never replace Creative's roots.
  if (skillScanPathRegistry) {
    for (const path of await requireSkillScanPaths(skillScanPathRegistry)) add(path, 'custom', 'custom', { registryOnly: true })
  }
  // Canonical identity, not lexical spelling, controls enumeration. A root whose
  // canonical key cannot be proven stays independent so discovery's established
  // partial-failure path reports its real unreadable/missing outcome.
  const seen = new Set()
  const unique = []
  if (roots.length > 128) throw new Error('Too many Skill roots')
  for (const root of roots) {
    const key = await canonicalPathKey(root.path, process.platform, { ...options, timeoutMs: Math.min(options.timeoutMs ?? Infinity, 2000) })
    if (key === null) { unique.push({ ...root, unavailable: true }); continue }
    if (!seen.has(key)) {
      resolvedKeys.set(root, key)
      unique.push(root)
    }
    seen.add(key)
  }
  return unique
}

const rootKey = root => JSON.stringify([resolve(root.path), root.source, root.scope, root.rank])
const message = error => error instanceof Error ? error.message : String(error)

/**
 * Observe every candidate without deduplication or authorization decisions.
 * Pass the previous snapshot to retain last-good roots on incomplete reads.
 * provenanceFor must use trusted installation records, never frontmatter claims.
 * machineId must be a persisted installation-local opaque namespace.
 */
export async function discoverSkillInventory({ roots, machineId, previous, provider = 'filesystem', provenanceFor }, options = {}) {
  if (roots.length > 128) throw new Error('Too many Skill roots')
  const until = Math.min(options.until ?? Infinity, performance.now() + 5000)
  let remaining = 4 * 1024 * 1024, count = 4096
  if (typeof machineId !== 'string' || !machineId.length) throw new TypeError('A persistent machineId is required')
  const observations = []
  for (const root of roots) {
    const key = rootKey(root)
    const old = previous?.roots?.find(item => item.key === key)
    let result
    try {
      if (remaining < 0 || count < 0) throw new Error('Skill inventory limit exceeded')
      if (root.unavailable) throw new Error('Skill directory identity unavailable')
      const expected = resolvedKeys.get(root) ?? await canonicalPathKey(root.path, process.platform, { ...options, until })
      if (!expected) throw new Error('Skill directory identity unavailable')
      result = await skillSource({ op: 'scan', root: root.path, expected, skipSystem: !!root.skipSystem },
        { ...options, until, timeoutMs: Math.min(options.timeoutMs ?? Infinity, 2000) })
      if (result.missing) {
        if (old?.candidates?.length || root.registryOnly) throw new Error('Skill directory missing')
        observations.push({ key, root: { ...root }, complete: true, stale: false, candidates: [] })
        continue
      }
      remaining -= Buffer.byteLength(JSON.stringify(result))
      count -= result.rows.length
      if (remaining < 0 || count < 0) throw new Error('Skill inventory limit exceeded')
    } catch (error) {
      observations.push({ key, root: { ...root }, complete: false, stale: true, candidates: old?.candidates ?? [], error: message(error) })
      continue
    }
    const candidates = []
    let complete = true
    for (const { leaf, nested, reason, path, fields, digest } of result.rows) {
      const locator = locatorFor(root.path, leaf, nested)
      const common = { provider, source: root.source, rank: root.rank, root: { ...root }, locator }
      if (!reason) {
        try {
          check(until, options.signal)
          const provenance = provenanceFor ? await limited(provenancePool, until, options.signal,
            signal => provenanceFor({ root, locator, path, name: fields.name, signal })) : null
          const opaqueId = createHash('sha256').update(JSON.stringify([machineId, root.scope, result.base, fields.name, path])).digest('hex')
          const identity = createSkillIdentity({ scope: root.scope, root: result.base, name: fields.name, provenance, opaqueId })
          const request = Object.freeze({ op: 'load', root: root.path, base: result.base, leaf, nested, path, digest, name: fields.name })
          const resourceBase = Object.freeze({ kind: 'directory', path: locator.directory })
          const source = root.source
          candidates.push({ ...fields, ...common, resourceBase, path, status: 'parsed', identity, digest,
            async load(_lookup, context) {
              try {
                const body = await skillSource(request, context)
                return { ...fields, ...body, source, resourceBase }
              } catch (cause) { throw new Error('Selected skill unavailable or content changed; refresh required', { cause }) }
            },
          })
          continue
        } catch { /* no identity from an unconfirmed source */ }
      }
      // A proven absent SKILL.md or a broken link is a diagnostic, not an
      // unknown identity. Denial, truncation and resource limits are unknown.
      if (!['invalid-frontmatter', 'absent'].includes(reason)) complete = false
      const failure = reason === 'absent' ? 'unreadable' : reason ?? 'unavailable'
      candidates.push({ ...common, status: 'unparsed', entryName: leaf, reason: failure, error: failure })
    }
    observations.push({ key, root: { ...root }, complete, stale: false, candidates })
  }
  const complete = !options.signal?.aborted && performance.now() < until && observations.every(root => root.complete)
  return { complete, roots: observations, candidates: observations.flatMap(root => root.candidates) }
}
