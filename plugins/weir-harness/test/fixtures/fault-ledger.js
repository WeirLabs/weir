import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { createLedger, emptyLedger, LOCK_FILE } from '../../src/worktree/ledger.js'

export default async function run(input) {
  const root = process.cwd()
  const lock = join(root, LOCK_FILE)
  const current = '{broken'
  let owner = input === 'live' ? JSON.stringify({ pid: process.pid }) : '{"pid":2147483647}'
  if (input === 'invalid') owner = '{unfinished'
  if (input === 'replaced' || input === 'uncertain') {
    process.kill = () => {
      if (input === 'uncertain') throw Object.assign(new Error(), { code: 'EPERM' })
      owner = JSON.stringify({ pid: process.pid })
      fs.writeFileSync(lock + '.new', owner)
      fs.renameSync(lock + '.new', lock)
      throw Object.assign(new Error(), { code: 'ESRCH' })
    }
  }
  const ledger = createLedger(root, {
    now: () => 60_000,
    sleep: () => new Promise(resolve => setTimeout(resolve, 1)),
  })
  fs.writeFileSync(ledger.file, current)
  if (input !== 'lost') {
    fs.writeFileSync(lock, owner)
    fs.utimesSync(lock, 1, 1)
  }
  const [operation, code] = input.split(':')
  const original = fs[`${operation}Sync`]
  if (code) fs[`${operation}Sync`] = (path, ...args) => {
    if (path === lock) throw Object.assign(new Error('injected'), { code })
    return original(path, ...args)
  }
  syncBuiltinESMExports()
  let failure
  try {
    if (input === 'lost') {
      await ledger.replace(() => {
        fs.writeFileSync(lock + '.new', owner)
        fs.renameSync(lock + '.new', lock)
        return emptyLedger()
      })
    } else await ledger.update(() => {})
  } catch (error) { failure = error.code }
  if (code) fs[`${operation}Sync`] = original
  return {
    code: failure,
    unchanged: fs.readFileSync(ledger.file, 'utf8') === current,
    preserved: fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === owner,
  }
}

export async function second() {
  const ledger = createLedger(join(process.cwd(), 'other'))
  await ledger.update(value => { value.seq++; return { ledger: value } })
  return ledger.read().seq
}
