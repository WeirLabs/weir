import fs from 'node:fs'
import subprocess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { createLedger, emptyLedger, LOCK_FILE } from '../../src/worktree/ledger.js'

export default async function run(input) {
  const root = process.cwd()
  const lock = join(root, LOCK_FILE)
  const current = '{broken'
  const owner = input === 'live' ? JSON.stringify({ pid: process.pid }) : input === 'invalid' ? '{unfinished' : '{"pid":2147483647}'
  const spawn = subprocess.spawn
  subprocess.spawn = (exe, argv, options) => spawn(exe, ['--import', new URL('./fault-ledger-inject.js', import.meta.url).href, ...argv], {
    ...options, env: { ...options.env, TEST_ROOT: root, TEST_FAULT: input },
  })
  syncBuiltinESMExports()
  const ledger = createLedger(root, { now: () => 60_000, sleep: () => new Promise(resolve => setTimeout(resolve, 1)) })
  fs.writeFileSync(ledger.file, current)
  const initialization = ['writeFileSync', 'closeSync', 'beforeClose', 'late'].includes(input)
  if (input !== 'lost' && !initialization) {
    fs.writeFileSync(lock, owner)
    fs.utimesSync(lock, 1, 1)
  }
  let code
  try {
    if (input === 'lost') await ledger.replace(() => {
      fs.writeFileSync(lock + '.new', owner)
      fs.renameSync(lock + '.new', lock)
      return emptyLedger()
    })
    else if (initialization) await ledger.replace(emptyLedger)
    else await ledger.update(() => {})
  } catch (error) { code = error.code }
  const unchanged = fs.readFileSync(ledger.file, 'utf8') === current
  if (!['lost', 'live', 'invalid'].includes(input) && !fs.existsSync(join(root, 'hit'))) throw new Error('missed injection')
  if (initialization) return { code, closed: fs.existsSync(join(root, 'closed')), released: !fs.existsSync(lock), unchanged }
  return { code, unchanged, preserved: fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') ===
    (input === 'replaced' ? JSON.stringify({ pid: process.pid }) : owner) }
}

export async function second() {
  const ledger = createLedger(join(process.cwd(), 'other'))
  await ledger.update(value => { value.seq++; return { ledger: value } })
  return (await ledger.read()).seq
}
