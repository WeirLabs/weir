import { createHash } from 'node:crypto'
import { URL } from 'node:url'
import { validateLegacyLabel } from './legacy-owner.js'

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

// Keep the v1 digest: old opaque owner IDs can match without decoding them.
export function originHint(config) {
  const origin = normalizeOrigin(originUrl(config))
  return origin ? `repo_${createHash('sha256').update(origin).digest('hex').slice(0, 16)}` : null
}
