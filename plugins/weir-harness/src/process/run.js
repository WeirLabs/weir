// Keep a slot through cleanup, not just until the caller stops waiting.
const active = globalThis[Symbol.for('weir.process.commands.v1')] ??= { git: 0, probe: 0, install: 0 }

export function collect(subprocess, spec, { kind, until, unref, signal }) {
  const git = kind === 'git'
  if (!Object.hasOwn(active, kind) || active[kind] >= (git ? 16 : 8)) throw new Error('Command service busy')
  signal?.throwIfAborted()
  const timeout = { timedOut: true, exitCode: null, stdout: '', stderr: '', output: '' }
  if (performance.now() >= until) return Promise.resolve(timeout)
  const child = subprocess.spawn(spec)
  active[kind]++
  let stopped = false, settled = false, timer, drain
  const streams = [child.stdout, child.stderr].filter(Boolean)
  const listeners = []
  const response = Promise.withResolvers()
  let bytes = git ? 2 * 1024 * 1024 : 256 * 1024, chunks = 4096
  const text = ['', '']
  let output = ''

  function cleanup() {
    signal?.removeEventListener('abort', cancel)
    clearTimeout(timer)
    clearTimeout(drain)
    for (const [stream, listener] of listeners.splice(0)) stream.off('data', listener)
  }
  function stop(error) {
    if (stopped || settled) return
    stopped = true
    cleanup()
    text.fill('')
    output = ''
    if (error) response.reject(error)
    else response.resolve(timeout)
    // DSH may still deliver errors on either raw pipe after termination.
    drain = setTimeout(() => {
      for (const stream of streams) {
        try { if (!stream.readableEnded) stream.destroy() } catch { /* keep the slot */ }
      }
    }, 250)
    drain.unref?.()
    try { Promise.resolve(child.terminate?.()).catch(() => {}) } catch { /* best effort */ }
  }
  function cancel() { stop(new Error('Command interrupted; check current status')) }
  function expired() {
    if (performance.now() >= until) stop(null)
    return stopped
  }
  timer = setTimeout(() => stop(null), Math.max(1, Math.ceil(until - performance.now())))
  if (unref) timer.unref?.()

  const pipes = streams.map((stream, index) => new Promise(resolve => {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    function append(value) {
      text[index] += value
      if (!git) output += value
    }
    function consume(chunk) {
      if (expired()) return
      try {
        bytes -= typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength
        if (bytes < 0 || --chunks < 0) return stop(new Error('Command output limit exceeded (truncated)'))
        append(decoder.decode(typeof chunk === 'string' ? Buffer.from(chunk) : chunk, { stream: true }))
      } catch { cancel() }
    }
    function finish() {
      stream.off('end', finish)
      stream.off('close', finish)
      if (!stream.readableEnded) cancel()
      if (!stopped) {
        try { append(decoder.decode()) } catch { cancel() }
      }
      resolve(undefined)
    }
    stream.on('error', cancel)
    stream.once('end', finish)
    stream.once('close', finish)
    listeners.push([stream, consume])
    stream.on('data', consume)
    if (stream.readableEnded || stream.closed) finish()
  }))
  // done, raw EOF and (when provided) process-range exit are independent.
  const done = Promise.resolve(child.done).then(result => {
    if (!stopped) {
      drain = setTimeout(cancel, 1000)
      drain.unref?.()
    }
    return result
  }, error => { stop(error || new Error('Command failed')) })
  const exited = child.waitForExit ? Promise.resolve().then(() => child.waitForExit()) : Promise.resolve(true)
  Promise.all([done, exited, ...pipes]).then(([result, confirmed]) => {
    if (confirmed !== true) return cancel()
    active[kind]--
    if (!stopped && !expired()) {
      const exitCode = typeof result === 'number' ? result : result?.exitCode
      if (!Number.isInteger(exitCode) || result?.signal || result?.aborted || result?.timedOut || result?.truncated || result?.complete === false) cancel()
      else response.resolve({ output, stdout: text[0], stderr: text[1], exitCode, timedOut: false })
    }
    settled = true
    cleanup()
    for (const stream of streams) {
      const release = () => stream.off('error', cancel)
      if (stream.closed) release()
      else stream.once('close', release)
    }
  }).catch(cancel)
  if (!stopped) signal?.addEventListener('abort', cancel, { once: true })
  if (signal?.aborted || new Set(streams).size !== 2) cancel()
  return response.promise
}
