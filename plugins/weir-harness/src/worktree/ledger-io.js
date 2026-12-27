// Helper-only. Directory and file tokens cross the Git callback; a changed
// target, including a different inode with identical bytes, aborts publication.
import fs from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { LEDGER_FILE, LOCK_FILE, compactLedger, emptyLedger, validateLedger } from './ledger-schema.js'

const LIMIT = 1024 * 1024, LOCK_LIMIT = 4096
const LEDGER_LIMIT = 2 * 1024 * 1024
const fail = (code = 'CONFLICT') => { throw Object.assign(new Error(code), { code }) }
const token = s => `${s.dev}:${s.ino}:${s.birthtimeNs}`
const identity = s => `${token(s)}:${s.ctimeNs}:${s.mtimeNs}:${s.size}`
const stat = path => fs.lstatSync(path, { bigint: true, throwIfNoEntry: false })

// Walk down from a trusted canonical base. Never mkdir through a link.
export function directoryKey(path, create = false) {
  const missing = []
  let parent = path, info
  for (let i = 0; i < 128; i++) {
    info = stat(parent)
    if (info) break
    missing.push(basename(parent))
    parent = dirname(parent)
  }
  if (!info?.isDirectory() || fs.realpathSync.native(parent) !== parent) fail()
  if (!create && missing.length) return null
  for (const part of missing.reverse()) {
    parent = join(parent, part)
    try { fs.mkdirSync(parent) } catch (error) { if (error.code !== 'EEXIST') throw error }
    info = stat(parent)
    if (!info?.isDirectory()) fail()
  }
  return token(info)
}
export function readRegular(path, limit = LIMIT, oversize = 'CONFLICT') {
  const info = stat(path)
  if (!info) return { version: null, bytes: null }
  if (!info.isFile() || info.nlink !== 1n) fail()
  if (info.size > limit) fail(oversize)
  const version = identity(info)
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW)
  try {
    const opened = fs.fstatSync(fd, { bigint: true })
    if (!opened.isFile() || identity(opened) !== version) fail()
    const bytes = Buffer.alloc(Number(info.size) + 1)
    const count = fs.readSync(fd, bytes, 0, bytes.length, 0)
    if (count !== bytes.length - 1 || identity(stat(path)) !== version) fail()
    return { version, bytes: bytes.subarray(0, count), timestamp: Number(info.mtimeNs / 1000000n) }
  } finally { fs.closeSync(fd) }
}
export const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes)

function acquire(path, { pid, at, token: nonce, budget }) {
  const end = performance.now() + budget
  const directory = directoryKey(dirname(path), true)
  let fd
  try { fd = fs.openSync(path, 'wx', 0o600) } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const info = stat(path)
    if (!info) return null
    if (!info.isFile() || info.size > LOCK_LIMIT) fail()
    if (at - Number(info.mtimeNs) / 1e6 <= 30000) return null
    // Serialize stale-owner recovery. Two simultaneous reapers must not
    // unlink a fresh writer that arrived after the first recovery.
    const gate = `${path}.reap`
    let guard
    try { guard = fs.openSync(gate, 'wx', 0o600) } catch (error) {
      if (error.code === 'EEXIST') return null
      throw error
    }
    try {
      const { bytes, version } = readRegular(path, LOCK_LIMIT)
      if (!bytes || version !== identity(info)) return null
      const owner = JSON.parse(decode(bytes))?.pid
      if (!Number.isSafeInteger(owner) || owner <= 0) fail()
      try { process.kill(owner, 0); return null } catch (error) { if (error.code !== 'ESRCH') throw error }
      const check = readRegular(path, LOCK_LIMIT)
      if (check.version !== version || !check.bytes.equals(bytes) || directoryKey(dirname(path)) !== directory) fail()
      if (performance.now() < end) fs.unlinkSync(path)
      return null
    } finally {
      try { if (identity(fs.fstatSync(guard, { bigint: true })) === identity(stat(gate))) fs.unlinkSync(gate) }
      finally { fs.closeSync(guard) }
    }
  }
  let version
  const record = JSON.stringify({ pid, at, token: nonce })
  try {
    try { fs.writeFileSync(fd, record) } finally {
      try { version = identity(fs.fstatSync(fd, { bigint: true })) } finally { fs.closeSync(fd) }
    }
    if (performance.now() >= end) fail('LOCK_TIMEOUT')
    return { version, record, directory }
  } catch (error) {
    try { if (version === identity(fs.fstatSync(fd, { bigint: true }))) fs.closeSync(fd) } catch { /* already closed */ }
    if (version && version === identity(stat(path))) fs.unlinkSync(path)
    throw error
  }
}
function verify(path, lock) {
  try {
    if (directoryKey(dirname(path)) !== lock.directory) fail()
    const { version, bytes } = readRegular(path, LOCK_LIMIT)
    if (version !== lock.version || !bytes || decode(bytes) !== lock.record) fail()
  } catch { fail('LOCK_FAILED') }
}
export function atomic(file, bytes, validate) {
  const temp = `${file}.${randomUUID()}.tmp`
  const fd = fs.openSync(temp, 'wx', 0o600)
  let version
  try {
    try { fs.writeFileSync(fd, bytes) } finally {
      try { version = identity(fs.fstatSync(fd, { bigint: true })) } finally { fs.closeSync(fd) }
    }
    if (identity(stat(temp)) !== version) fail()
    validate()
    fs.renameSync(temp, file)
  } catch (error) {
    if (version && stat(temp) && identity(stat(temp)) === version) fs.unlinkSync(temp)
    throw error
  }
  try { if (!readRegular(file, bytes.length).bytes.equals(bytes)) fail() } catch { fail('PUBLICATION_UNKNOWN') }
  return true
}
function backup(file, { bytes, version, timestamp }) {
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
  const target = `${file}.corrupt-${timestamp}-${hash}`
  if (identity(stat(file)) !== version) fail()
  try { fs.writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 }) }
  catch (error) { if (error.code !== 'EEXIST') throw error }
  if (!readRegular(target, LEDGER_LIMIT).bytes.equals(bytes)) fail()
}
export function ledgerIO(op, directory, input) {
  const path = join(directory, LOCK_FILE), file = join(directory, LEDGER_FILE)
  const { lock } = input
  if (op === 'acquire' || op === 'release') {
    try {
      if (op === 'acquire') return acquire(path, input)
      verify(path, lock)
      fs.unlinkSync(path)
      return true
    } catch (error) {
      if (error.code === 'LOCK_TIMEOUT') throw error
      if (op === 'acquire' && error.code === 'ENOENT') return null
      fail('LOCK_FAILED')
    }
  }
  if (lock) verify(path, lock)
  const dir = directoryKey(directory)
  const observed = dir ? readRegular(file, input.status ? LIMIT : LEDGER_LIMIT, 'LEDGER_TOO_LARGE') : { version: null, bytes: null }
  if (op === 'publish') {
    if (!lock || validateLedger(input.value) || observed.version !== input.version) fail()
    const bytes = Buffer.from(compactLedger(input.value) + '\n')
    return () => atomic(file, bytes, () => {
      verify(path, lock)
      if (readRegular(file, LEDGER_LIMIT).version !== observed.version) fail()
    })
  }
  if (op !== 'read') fail()
  let value = emptyLedger()
  if (observed.bytes) {
    try {
      value = JSON.parse(decode(observed.bytes))
      if (validateLedger(value)) fail()
      value.watches ??= []
    } catch {
      if (!input.verify) backup(file, observed)
      if (!input.rebuild) fail('LEDGER_CORRUPT')
      value = null
    }
    // Capacity is not corruption, including during an explicit rebuild.
    if (value) compactLedger(value)
  }
  if (directoryKey(directory) !== dir) fail()
  if (lock) verify(path, lock)
  return { value, version: observed.version }
}
