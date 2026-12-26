// Snapshot standing authority before approval. Never ask twice, or promote a
// later policy change to permission to use a previously prepared result.
export function publicationGuard(provider, exec) {
  const session = exec.agent?.session
  const standing = provider?.resolve({ session })
  const snapshot = JSON.stringify(standing)
  return {
    standing,
    verify() {
      exec.signal?.throwIfAborted()
      if (exec.agent?.session !== session || JSON.stringify(provider?.resolve({ session })) !== snapshot) {
        throw new Error('Sandbox policy changed before publication; re-read and review the edit.')
      }
    },
  }
}
