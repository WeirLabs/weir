import * as nodeFs from 'node:fs/promises'
import { skillSource } from './skill-source-probe.js'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { createSkillIdentity } from './skill-identity.js'
import { parseSkillText } from './frontmatter.js'
import { canonicalPathKey } from './skill-applicability.js'
import { requireSkillScanPaths } from './skill-scan-path-registry.js'

export const SKILL_ROOT_RANKS = Object.freeze({ 'project-dsh': 100, 'project-agents': 200, custom: 300, 'user-dsh': 400, 'user-agents': 500, bundled: 600 })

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
    const key = await canonicalPathKey(root.path, process.platform, options)
    if (key === null) throw new Error('Skill directory identity unavailable')
    if (!seen.has(key)) unique.push(root)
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
export async function discoverSkillInventory({ roots, machineId, previous, provider = 'filesystem', provenanceFor = () => null, fs = nodeFs }) {
  if (typeof machineId !== 'string' || !machineId.length) throw new TypeError('A persistent machineId is required')
  const observations = []
  for (const root of roots) {
    const key = rootKey(root)
    const old = previous?.roots?.find(item => item.key === key)
    let entries
    let canonicalRoot
    try {
      entries = await fs.readdir(root.path, { withFileTypes: true, encoding: 'utf8' })
      canonicalRoot = await fs.realpath(root.path)
    } catch (error) {
      // Missing roots are empty on first discovery, but a vanished last-good root
      // is incomplete: absence must not silently erase accepted inventory facts.
      const absent = ['ENOENT', 'ENOTDIR'].includes(error?.code)
      const complete = absent && !old?.candidates?.length
      observations.push({ key, root: { ...root }, complete, stale: !complete, candidates: old?.candidates ?? [], ...(complete ? {} : { error: message(error) }) })
      continue
    }
    const candidates = []
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (root.skipSystem && entry.name === '.system') continue
      const entryPath = join(root.path, entry.name)
      let locator
      let reason = 'unreadable'
      try {
        const info = entry.isSymbolicLink() ? await fs.stat(entryPath) : entry
        locator = info.isDirectory() ? { path: join(entryPath, 'SKILL.md'), directory: entryPath }
          : info.isFile() && entry.name.endsWith('.md') ? { path: entryPath, directory: root.path } : undefined
        if (!locator) continue
        const path = await fs.realpath(locator.path)
        const raw = await fs.readFile(path, 'utf8')
        reason = 'invalid-frontmatter'
        const parsed = parseSkillText(raw)
        reason = 'unavailable'
        const provenance = await provenanceFor({ root, locator, path, name: parsed.name })
        const opaqueId = createHash('sha256').update(JSON.stringify([machineId, root.scope, canonicalRoot, parsed.name, path])).digest('hex')
        const identity = createSkillIdentity({ scope: root.scope, root: canonicalRoot, name: parsed.name, provenance, opaqueId })
        const { content, ...fields } = parsed
        candidates.push({ ...fields, provider, source: root.source, rank: root.rank, locator,
          resourceBase: { kind: 'directory', path: locator.directory }, path,
          status: 'parsed', identity, digest: createHash('sha256').update(raw).digest('hex'), root: { ...root },
        })
      } catch (error) {
        // Retain unreadable files, invalid metadata and broken symbolic links.
        candidates.push({ status: 'unparsed', entryName: entry.name, reason, provider, source: root.source, rank: root.rank,
          root: { ...root }, locator: locator ?? { path: entryPath, directory: root.path }, error: message(error) })
      }
    }
    observations.push({ key, root: { ...root }, complete: true, stale: false, candidates })
  }
  return { complete: observations.every(root => root.complete), roots: observations, candidates: observations.flatMap(root => root.candidates) }
}
