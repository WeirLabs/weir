// Admission belongs to the resource, not the current mount or HTTP response.
const limits = { delivery: 8, permission: 4, branding: 1 }
const active = { delivery: 0, permission: 0, branding: 0 }
const MAX_OUTPUT = 16 * 1024

/** @param {keyof typeof limits} kind @param {any} execFile @param {any} spec
 * @param {AbortSignal | undefined} signal @param {(error:any, stdout:string, stderr:string) => void} done */
export function startCommand(kind, execFile, { file, args, timeout, env }, signal, done) {
  if (signal?.aborted || active[kind] >= limits[kind]) {
    done(new Error('Command unavailable'), '', '')
    return false
  }
  active[kind]++
  let released = false, settled = false
  /** @type {any} */
  let child
  const release = () => {
    if (released) return
    released = true
    active[kind]--
  }
  const timer = setTimeout(stop, timeout)
  ;/** @type {any} */ (timer).unref?.()
  signal?.addEventListener('abort', stop, { once: true })
  function finish(error, stdout = '', stderr = '') {
    if (settled) return
    settled = true
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
    if (typeof stdout !== 'string' || typeof stderr !== 'string' || stdout.length > MAX_OUTPUT || stderr.length > MAX_OUTPUT || Buffer.byteLength(stdout) > MAX_OUTPUT || Buffer.byteLength(stderr) > MAX_OUTPUT) done(new Error('Command output exceeded limit'), '', '')
    else done(error, stdout, stderr)
  }
  function stop() {
    if (settled) return
    finish(new Error('Command stopped'), '', '')
    try { child?.kill?.('SIGKILL') } catch { /* only close releases capacity */ }
    for (const pipe of [child?.stdin, child?.stdout, child?.stderr]) {
      try { pipe?.destroy?.() } catch { /* best effort */ }
    }
  }
  try {
    child = execFile(file, args, { timeout, windowsHide: true, maxBuffer: MAX_OUTPUT, killSignal: 'SIGKILL', env },
      (error, stdout, stderr) => {
        if (!child?.once) release()
        finish(error, stdout, stderr)
      })
  } catch (error) {
    release()
    finish(error)
    return false
  }
  const sources = [child, child?.stdin, child?.stdout, child?.stderr].filter(Boolean)
  for (const source of sources) source.on?.('error', stop)
  child?.once?.('close', () => {
    for (const source of sources) source.off?.('error', stop)
    release()
    finish(new Error('Command closed without a result'))
  })
  child?.unref?.()
  for (const pipe of [child?.stdin, child?.stdout, child?.stderr]) pipe?.unref?.()
  return true
}
