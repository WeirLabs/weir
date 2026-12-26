// Preloaded only inside fault-probe's private cwd (including its real helpers).
import fs from 'node:fs'
import { join } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'

const path = join(process.cwd(), '.weir', 'audit.jsonl')
const op = fs.readFileSync('fault', 'utf8')
const descriptors = new Set()
const open = fs.openSync
fs.openSync = function (file, ...args) {
  const fd = open(file, ...args)
  if (file === path) descriptors.add(fd)
  return fd
}
const method = ['denied', 'swap'].includes(op) ? 'openSync' : op === 'drop' ? 'appendFileSync' : op
const original = fs[method]
fs[method] = function (target, ...args) {
  const matches = method === 'readSync' || (method === 'appendFileSync' && typeof target === 'number')
    ? descriptors.has(target) : target === (op === 'mkdirSync' ? join(process.cwd(), '.weir') : path)
  if (matches && !fs.existsSync('hit')) {
    // The disconnect probe exits as soon as the marker appears. Publish the
    // whole PID at once, never the empty file between create and write.
    const marker = join(process.cwd(), 'hit')
    const staged = marker + '.stage'
    fs.writeFileSync(staged, String(process.pid), { flag: 'wx' })
    fs.renameSync(staged, marker)
    if (op === 'drop') return
    if (op === 'denied') throw Object.assign(new Error('private'), { code: 'EACCES' })
    if (op === 'swap') {
      fs.writeFileSync(path + '.other', fs.readFileSync(path))
      fs.renameSync(path + '.other', path)
      return original(target, ...args)
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500)
  }
  return original(target, ...args)
}
syncBuiltinESMExports()
