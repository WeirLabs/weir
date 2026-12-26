// Loaded only by the isolated replay harness; production never inherits NODE_OPTIONS.
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { basename } from 'node:path'

const { TASTE_TRACE: trace, TASTE_MODE: mode, TASTE_FAULT: fault } = process.env
const { lstatSync, openSync, appendFileSync } = fs
const mark = event => appendFileSync(trace, event + '\n')
const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
if (['open', 'recover'].includes(mode)) {
  const original = DatabaseSync.prototype.prepare
  DatabaseSync.prototype.prepare = function (...args) {
    DatabaseSync.prototype.prepare = original
    if (fs.readFileSync(trace, 'utf8').includes('opening')) return original.apply(this, args)
    mark('opening')
    if (mode === 'open') wait(Infinity)
    throw new Error('simulated open failure')
  }
}
let first = true
fs.lstatSync = (path, ...rest) => {
  if (path === fault) mark('fault')
  if (basename(path) === '.git') {
    mark('scan')
    if (mode === 'timeout') wait(Infinity)
    if (first && ['manual', 'late', 'slow'].includes(mode)) wait(mode === 'slow' ? 350 : 150)
    first = false
  }
  return lstatSync(path, ...rest)
}
fs.openSync = (path, ...rest) => {
  if (path !== trace && String(path).includes('.git')) mark('read')
  if (path === fault && mode === 'fifo') mark('opened-fifo')
  if (path === fault && mode === 'denied') {
    mark('denied')
    throw Object.assign(new Error('private-token'), { code: 'EPERM' })
  }
  return openSync(path, ...rest)
}
syncBuiltinESMExports()
