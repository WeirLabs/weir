import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, parse, resolve } from 'node:path'
import { URL } from 'node:url'
import { validateLegacyLabel } from './legacy-owner.js'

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
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) return undefined
    host = url.hostname.toLowerCase() + (url.port ? `:${url.port}` : '')
    path = url.pathname.replace(/^\/+/, '')
  } else {
    // Git's SCP-like form: [user@]host:path. Local paths are not remotes.
    const scp = /^(?:[^@/\s]+@)?(\[[^\]]+\]|[^:/\\\s]+):([^\\]+)$/.exec(remote)
    if (!scp || /^[a-z]:/i.test(remote)) return undefined
    host = scp[1].toLowerCase()
    path = scp[2].replace(/^\/+/, '')
  }
  const name = validateLegacyLabel(decodeURIComponent(path).replace(/\/+$/, '').replace(/\.git$/i, ''))
  if (host) return `${host}/${name}`
}

export function canonicalWorkspace(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') ||
      (process.platform === 'win32' && ['/', '\\'].includes(parse(path).root))) return undefined
  try { return statSync(path).isDirectory() ? realpathSync(path) : undefined } catch { return undefined }
}

// Git hints only describe an actual checkout at the selected directory. Never
// walk ancestors: a child folder can be its own ordinary DSH workspace.
export function gitMatchHint(path) {
  try {
    const dotGit = join(path, '.git')
    const stat = statSync(dotGit)
    const gitDir = stat.isDirectory() ? dotGit : /^gitdir:\s*(.+)$/im.exec(readText(dotGit))?.[1]?.trim()
    if (!gitDir) return null
    const dir = resolve(path, gitDir)
    const commonDir = readText(join(dir, 'commondir')).trim()
    const origin = normalizeOrigin(originUrl(readText(join(commonDir ? resolve(dir, commonDir) : dir, 'config'))))
    // The digest uses the old remote normalization so a migrated opaque ID or
    // v1 import can still match it without decoding the ID or guessing its kind.
    return origin ? `repo_${createHash('sha256').update(origin).digest('hex').slice(0, 16)}` : null
  } catch { return null }
}
