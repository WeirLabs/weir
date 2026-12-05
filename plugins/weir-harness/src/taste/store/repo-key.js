import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import { URL } from 'node:url'
import { TasteContractError, validateRepoLabel } from './contracts.js'

function readText(path) {
  try { return readFileSync(path, 'utf8') } catch { return '' }
}

function originUrl(config) {
  let origin = false
  for (const line of config.split(/\r?\n/)) {
    const text = line.trim()
    if (text.startsWith('[')) origin = /^\[remote\s+"origin"\s*\]/i.test(text)
    const url = origin && /^url\s*=\s*(?:"([^"]+)"|([^\s#;]+))/i.exec(text)
    if (url) return url[1] ?? url[2]
  }
  return ''
}

function normalizeOrigin(remote) {
  let host, path
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(remote)) {
    const url = new URL(remote)
    if (url.protocol === 'file:') return undefined
    host = url.hostname.toLowerCase() + (url.port ? `:${url.port}` : '')
    path = url.pathname.replace(/^\/+/, '')
  } else {
    // Git's SCP-like form: [user@]host:path. Local (including Windows) paths are not remotes.
    const scp = /^(?:[^@/\s]+@)?(\[[^\]]+\]|[^:/\\\s]+):([^\\]+)$/.exec(remote)
    if (!scp || /^[a-z]:[\/\\]/i.test(remote)) return undefined
    host = scp[1].toLowerCase()
    path = scp[2].replace(/^\/+/, '')
  }
  const repoLabel = validateRepoLabel(decodeURIComponent(path).replace(/\/+$/, '').replace(/\.git$/i, ''))
  if (host) return { canonical: `${host}/${repoLabel}`, repoLabel }
}

function gitRoot(workspace) {
  for (let root = workspace; ; root = dirname(root)) {
    const dotGit = join(root, '.git')
    try {
      const stat = statSync(dotGit)
      const gitDir = stat.isDirectory() ? dotGit : /^gitdir:\s*(.+)$/im.exec(readText(dotGit))?.[1]?.trim()
      if (gitDir) {
        const dir = resolve(root, gitDir)
        const commonDir = readText(join(dir, 'commondir')).trim()
        return { root, gitDir: commonDir ? resolve(dir, commonDir) : dir }
      }
    } catch { /* No .git at this level. */ }
    if (dirname(root) === root) return { root: workspace }
  }
}

function canonicalWorkspace(workspaceKey) {
  if (typeof workspaceKey !== 'string' || !isAbsolute(workspaceKey) || workspaceKey.includes('\0')) {
    throw new TasteContractError('INVALID_INPUT', 'A workspace must be an absolute directory.')
  }
  try { return realpathSync(workspaceKey) } catch { return normalize(workspaceKey) }
}

export function resolveRepoIdentity(workspaceKey) {
  const { root, gitDir } = gitRoot(canonicalWorkspace(workspaceKey))
  let origin
  if (gitDir) {
    try { origin = normalizeOrigin(originUrl(readText(join(gitDir, 'config')))) } catch { /* Unusable origin. */ }
  }
  const canonical = origin?.canonical ?? `local:${gitDir ?? root}`
  const localLabel = basename(gitDir ? dirname(gitDir) : root).replace(/[:@\\\u0000-\u001f]/g, '_').slice(0, 256) || 'Workspace'
  return {
    repoKey: `repo_${createHash('sha256').update(canonical).digest('hex').slice(0, 16)}`,
    repoLabel: origin?.repoLabel ?? localLabel,
  }
}

/** Cache only the local binding; pass only the portable projection to entries. */
export async function bindWorkspace(database, workspaceKey) {
  const key = canonicalWorkspace(workspaceKey)
  const cached = database.db.prepare('SELECT repo_key AS repoKey, repo_label AS repoLabel FROM workspace_bindings WHERE workspace_key=?').get(key)
  if (cached) return { ...cached }
  const identity = resolveRepoIdentity(key)
  await database.write(db => db.prepare('INSERT OR IGNORE INTO workspace_bindings VALUES (?, ?, ?, ?)')
    .run(key, identity.repoKey, identity.repoLabel, Date.now()))
  return identity
}

/** Prompt providers run synchronously. Resolving a miss here must not enqueue a write. */
export function boundRepoIdentity(db, workspaceKey) {
  const key = canonicalWorkspace(workspaceKey)
  const cached = db.prepare('SELECT repo_key AS repoKey, repo_label AS repoLabel FROM workspace_bindings WHERE workspace_key=?').get(key)
  return cached ? { ...cached } : resolveRepoIdentity(key)
}
