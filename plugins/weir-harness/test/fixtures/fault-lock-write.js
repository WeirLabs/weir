import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { createLedger, LOCK_FILE, emptyLedger } from '../../src/worktree/ledger.js'

export default async function run(input) {
  const ledger = createLedger(process.cwd())
  const lock = join(ledger.directory, LOCK_FILE)
  const current = '{broken'
  fs.writeFileSync(ledger.file, current)
  let fd
  if (input === 'late') {
    const start = performance.now()
    const open = fs.openSync
    fs.openSync = (...args) => {
      const descriptor = open(...args)
      if (args[0] === lock) {
        fd = descriptor
        performance.now = () => start + 20_000
      }
      return descriptor
    }
  } else {
    const method = input === 'beforeClose' ? 'closeSync' : input
    const original = fs[method]
    fs[method] = (target, ...args) => {
      if (typeof target !== 'number') return original(target, ...args)
      fs[method] = original
      syncBuiltinESMExports()
      fd = target
      if (input === 'closeSync') original(fd)
      throw Object.assign(new Error('injected'), { code: 'EIO' })
    }
  }
  syncBuiltinESMExports()
  let code
  try { await ledger.replace(emptyLedger) } catch (error) { code = error.code }
  let closed = false
  try { fs.fstatSync(fd) } catch (error) { closed = error.code === 'EBADF' }
  return { code, closed, released: !fs.existsSync(lock), unchanged: fs.readFileSync(ledger.file, 'utf8') === current }
}
