// Pause one real ledger reader between lstat and open. Other helpers must
// remain free to publish the abandon and rebuild while this reader waits.
import fs from 'node:fs'
import { basename, dirname, join } from 'node:path'
const stat = fs.lstatSync
fs.lstatSync = (path, ...args) => {
  const info = stat(path, ...args)
  if (basename(path) !== 'lanes.json') return info
  const root = dirname(path)
  if (!fs.existsSync(join(root, 'armed'))) return info
  try { fs.writeFileSync(join(root, 'paused'), String(info.ino), { flag: 'wx' }) }
  catch (error) { if (error.code === 'EEXIST') return info; throw error }
  const wait = new Int32Array(new SharedArrayBuffer(4))
  const until = performance.now() + 4500
  while (!fs.existsSync(join(root, 'resume'))) {
    if (performance.now() >= until) throw new Error('binding barrier timed out')
    Atomics.wait(wait, 0, 0, 10)
  }
  return info
}
