// Preloaded only inside fault-probe's private cwd (including its real helpers).
import fs from 'node:fs'
import { join } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'

const path = join(process.cwd(), '.weir', 'audit.jsonl')
const op = fs.readFileSync('fault', 'utf8')
let descriptor
const open = fs.openSync
fs.openSync = function (file, ...args) {
  const fd = open(file, ...args)
  if (file === path) descriptor = fd
  return fd
}
const original = fs[op]
fs[op] = function (target, ...args) {
  if (target === (op === 'mkdirSync' ? join(process.cwd(), '.weir') : op === 'readSync' || (op === 'appendFileSync' && typeof target === 'number') ? descriptor : path) && !fs.existsSync('hit')) {
    fs.writeFileSync('hit', String(process.pid))
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500)
  }
  return original(target, ...args)
}
syncBuiltinESMExports()
