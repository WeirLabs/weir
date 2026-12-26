import { join } from 'node:path'

const path = value => typeof value === 'string' && value.length > 0 && value.length <= 8192 && !value.includes('\0')
const name = value => path(value) && value !== '.' && value !== '..' && !/[\\/:;]/.test(value)
const exact = (request, keys) => Object.keys(request).every(key => key === 'op' || keys.includes(key))

export function validRequest(request) {
  switch (request.op) {
    case 'nvm': return exact(request, ['home']) && path(request.home)
    case 'shim': return exact(request, ['command', 'binaryPath']) && path(request.command) && /\.(cmd|bat)$/i.test(request.command) && path(request.binaryPath)
    case 'bundle': return exact(request, ['manager', 'dshHome', 'platform']) && path(request.dshHome) &&
      ['npm', 'pnpm'].includes(request.manager) && path(request.platform)
    case 'executable': return exact(request, ['command', 'platform', 'dirs', 'extensions']) && path(request.command) &&
      path(request.platform) && Array.isArray(request.dirs) && request.dirs.length <= 160 && request.dirs.every(path) &&
      (request.extensions === undefined || (typeof request.extensions === 'string' && request.extensions.length <= 1024))
    default: return false
  }
}

export function candidates({ command, platform, extensions, dirs }) {
  if (/[/\\]/.test(command)) return [command]
  const suffixes = platform === 'win32' ? (extensions ?? '.COM;.EXE;.BAT;.CMD').split(';')
    .map(entry => entry.trim().toLowerCase()).filter(Boolean) : []
  if (suffixes.length > 32 || suffixes.some(extension => !/^\.[a-z0-9_-]+$/.test(extension))) throw new Error('Invalid PATHEXT')
  return dirs.flatMap(dir => {
    const base = join(dir, command)
    return [base, ...suffixes.map(extension => `${base}${extension}`)]
  })
}

export function validReply(request, value) {
  switch (request.op) {
    case 'nvm': return Array.isArray(value) && value.length <= 128 && value.every(name)
    case 'shim': return value === null || (Array.isArray(value) && value.length === 2 && value.every(path))
    case 'bundle': return value === null || name(value)
    case 'executable': return value === null || (path(value) && candidates(request).includes(value))
    default: return false
  }
}
