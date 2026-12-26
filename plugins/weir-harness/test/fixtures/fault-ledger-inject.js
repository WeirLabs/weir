// Loaded into the real helper only by the isolated fault probe. Record that
// the system call was reached, not just a compatible failure code.
import fs from 'node:fs'
import { join } from 'node:path'
const { TEST_ROOT: root, TEST_FAULT: fault } = process.env
const lock = join(root, '.lock')
const [method, code] = fault.split(':')
const hit = () => fs.writeFileSync(join(root, 'hit'), fault)
if (code) {
  const original = fs[method]
  fs[method] = (path, ...args) => {
    if (path === lock) {
      hit()
      throw Object.assign(new Error('injected'), { code })
    }
    return original(path, ...args)
  }
} else if (fault === 'uncertain' || fault === 'replaced') {
  process.kill = () => {
    hit()
    if (fault === 'uncertain') throw Object.assign(new Error(), { code: 'EPERM' })
    fs.writeFileSync(lock + '.new', JSON.stringify({ pid: process.ppid }))
    fs.renameSync(lock + '.new', lock)
    throw Object.assign(new Error(), { code: 'ESRCH' })
  }
} else if (['late', 'closeSync', 'beforeClose', 'writeFileSync'].includes(fault)) {
  let fd
  const open = fs.openSync, close = fs.closeSync, write = fs.writeFileSync
  fs.openSync = (path, ...args) => {
    const result = open(path, ...args)
    if (path === lock && args[0] === 'wx') {
      fd = result
      if (fault === 'late') { hit(); performance.now = () => Infinity }
    }
    return result
  }
  let failed = false
  function inject() {
    failed = true
    hit()
    throw Object.assign(new Error('injected'), { code: 'EIO' })
  }
  fs.writeFileSync = (target, ...args) => {
    if (target === fd && fault === 'writeFileSync') inject()
    return write(target, ...args)
  }
  fs.closeSync = target => {
    if (target !== fd) return close(target)
    if (fault === 'beforeClose' && !failed) inject()
    close(target)
    fd = undefined
    write(join(root, 'closed'), 'true')
    if (fault === 'closeSync') inject()
  }
}
