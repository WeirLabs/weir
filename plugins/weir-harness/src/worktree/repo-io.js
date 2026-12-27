// Fixed worktree metadata operations, only loaded by the IO helper.
import fs from 'node:fs'
import { join, basename, dirname } from 'node:path'
import { validRoot } from '../background/validation.js'
import { atomic, directoryKey, readRegular, decode } from './ledger-io.js'
import { EXCLUDE_MARKER, excludeRulesFor, normalizeRoot, parseRepoConfig } from './rules.js'
import { scratch } from './io-scratch.js'

function requireValid(condition) {
  if (!condition) throw new Error('Unsafe worktree metadata')
}
function pathInfo(path) {
  requireValid(validRoot(path))
  let parent = path
  const tail = []
  for (let i = 0; i < 128; i++) {
    const info = fs.lstatSync(parent, { bigint: true, throwIfNoEntry: false })
    if (info) {
      const real = fs.realpathSync.native(parent)
      const target = fs.statSync(real, { bigint: true })
      requireValid(target.isDirectory() || (!tail.length && target.isFile() && target.nlink === 1n))
      return { real: join(real, ...tail.reverse()), exists: !tail.length, directory: !tail.length && target.isDirectory(),
        identity: `${target.dev}:${target.ino}:${target.birthtimeNs}`, link: info.isSymbolicLink() }
    }
    tail.push(basename(parent))
    parent = dirname(parent)
  }
  throw new Error('Path depth exceeded')
}
function publish(dir, name, data, observed) {
  const file = join(dir, name)
  const bytes = Buffer.from(data)
  requireValid(bytes.length <= 1024 * 1024)
  const key = directoryKey(dir)
  const version = (observed ?? readRegular(file)).version
  return () => {
    const ready = directoryKey(dir, true)
    requireValid(!key || key === ready)
    return atomic(file, bytes, () => {
      requireValid(directoryKey(dir) === ready && readRegular(file).version === version)
    })
  }
}
function exclude(common, root, write) {
  requireValid(normalizeRoot(root) === root && !/[\r\n]/.test(root))
  const dir = join(common, 'info')
  directoryKey(dir)
  const observed = readRegular(join(dir, 'exclude'))
  const text = observed.bytes ? decode(observed.bytes) : ''
  const present = new Set(text.split(/\r?\n/).map(line => line.trim()))
  const missing = excludeRulesFor(root).filter(rule => !present.has(rule))
  if (!write) return !missing.length
  if (!missing.length) return false
  const separator = text && !text.endsWith('\n') ? '\n' : ''
  const marker = present.has(EXCLUDE_MARKER) ? '' : `${EXCLUDE_MARKER}\n`
  return publish(dir, 'exclude', `${text}${separator}${marker}${missing.join('\n')}\n`, observed)
}
export function metadata(op, dir, input) {
  switch (op) {
    case 'scratch': case 'verifyScratch': return scratch(dir, input, op === 'verifyScratch')
    case 'path': return pathInfo(dir)
    case 'exclude': return exclude(dir, input.root, input.write === true)
    case 'config': {
      directoryKey(dir)
      if (input.value) {
        const { setup, check } = parseRepoConfig(input.value)
        return publish(dir, '.config.json', JSON.stringify({ ...(setup ? { setup } : {}), check }, null, 2) + '\n')
      }
      const { bytes } = readRegular(join(dir, '.config.json'))
      return bytes ? JSON.parse(decode(bytes)) : null
    }
    case 'log': {
      const { lane, name, text } = input
      requireValid(/^[a-zA-Z0-9_-]{1,128}$/.test(lane) && /^[0-9]+-[a-zA-Z0-9_.-]{1,200}\.log$/.test(name) && typeof text === 'string')
      return publish(join(dir, '.logs', lane), name, text)
    }
    case 'package': {
      requireValid(directoryKey(dir))
      const { bytes } = readRegular(join(dir, 'package.json'))
      return bytes ? JSON.parse(decode(bytes)) : null
    }
    case 'files': {
      requireValid(directoryKey(dir))
      const handle = fs.opendirSync(dir)
      try {
        const names = []
        for (let i = 0; i <= 4096; i++) {
          const row = handle.readSync()
          if (!row) return names
          names.push(row.name)
        }
      } finally { handle.closeSync() }
    }
  }
  throw new Error('Unsupported operation')
}
