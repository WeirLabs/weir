// DSH read services may outlive our subscription. Never reissue a hung call
// indefinitely or let its late result publish into a different parent run.
const outstanding = new Set()
export async function recoveryRead(read, { signal, until = performance.now() + 600, onTimeout, onError } = {}) {
  const remaining = until - performance.now()
  if (remaining <= 0 || signal?.aborted || outstanding.size >= 32) { onTimeout?.(); return null }
  const call = Promise.resolve().then(read).catch(() => { onError?.(); return null })
  outstanding.add(call)
  void call.then(() => outstanding.delete(call))
  const stop = Promise.withResolvers()
  const cancel = () => { onTimeout?.(); stop.resolve(null) }
  signal?.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(cancel, Math.min(remaining, 600))
  try {
    const result = await Promise.race([call, stop.promise])
    if (performance.now() >= until || signal?.aborted) { onTimeout?.(); return null }
    return result
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  }
}
