// Admission belongs to the resource, not the current mount or HTTP response.
const limits = { delivery: 8, permission: 4, branding: 1 }
const active = { delivery: 0, permission: 0, branding: 0 }
const MAX_OUTPUT = 16 * 1024

/** @param {keyof typeof limits} kind @param {any} execFile @param {any} spec
 * @param {AbortSignal | undefined} signal @param {(error:any, stdout:string, stderr:string) => void} done
 * @param {() => void} [onRelease] */
export function startCommand(kind, execFile, { file, args, timeout, env }, signal, done, onRelease) {
  if (signal?.aborted || active[kind] >= limits[kind]) {
    onRelease?.()
    done(new Error('Command unavailable'), '', '')
    return false
  }
  active[kind]++
  let released = false, settled = false, stopped = false, exited = false
  /** @type {any} */
  let child
  const release = () => {
    if (released) return
    released = true
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
    active[kind]--
    onRelease?.()
  }
  const timer = setTimeout(stop, timeout)
  ;/** @type {any} */ (timer).unref?.()
  signal?.addEventListener('abort', stop, { once: true })
  function finish(error, stdout = '', stderr = '') {
    if (settled) return
    settled = true
    if (typeof stdout !== 'string' || typeof stderr !== 'string' || stdout.length > MAX_OUTPUT || stderr.length > MAX_OUTPUT || Buffer.byteLength(stdout) > MAX_OUTPUT || Buffer.byteLength(stderr) > MAX_OUTPUT) done(new Error('Command output exceeded limit'), '', '')
    else done(error, stdout, stderr)
  }
  function stop() {
    if (released || stopped) return
    stopped = true
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
    finish(new Error('Command stopped'), '', '')
    try { child?.kill?.('SIGKILL') } catch { /* only close releases capacity */ }
    for (const pipe of [child?.stdin, child?.stdout, child?.stderr]) {
      try { pipe?.destroy?.() } catch { /* best effort */ }
    }
  }
  let returned = false
  try {
    child = execFile(file, args, { timeout, windowsHide: true, maxBuffer: MAX_OUTPUT, killSignal: 'SIGKILL', env },
      (error, stdout, stderr) => {
        if (returned && !child?.once) release()
        finish(error, stdout, stderr)
      })
    returned = true
    // A synchronous callback may precede the handle. Only callback-only
    // adapters lack a close event; real children keep their slot until close.
    if (settled && !child?.once) release()
  } catch (error) {
    release()
    finish(error)
    return false
  }
  const markExited = () => { exited = true }
  child?.once?.('exit', markExited)
  // execFile's own timeout and maxBuffer handlers also call child.kill(),
  // even after exit if a descendant still has a pipe open. Gate all three
  // paths on this handle only; the close listener still owns the slot.
  if (child?.kill) {
    const kill = child.kill
    let requested = false
    child.kill = signal => {
      if (requested || released || exited || child.exitCode != null || child.signalCode != null) return false
      requested = true
      return kill.call(child, signal)
    }
  }
  const sources = [child, child?.stdin, child?.stdout, child?.stderr].filter(Boolean)
  for (const source of sources) source.on?.('error', stop)
  child?.once?.('close', () => {
    child.off?.('exit', markExited)
    for (const source of sources) source.off?.('error', stop)
    release()
    finish(new Error('Command closed without a result'))
  })
  child?.unref?.()
  for (const pipe of [child?.stdin, child?.stdout, child?.stderr]) pipe?.unref?.()
  return true
}
