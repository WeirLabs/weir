// Each measurement has a cold V8 heap and an external deadline.
import { execFileSync } from 'node:child_process'
import { diffResult } from '../src/hashline-edit/diff.js'

export function measure(lines) {
  const output = execFileSync(process.execPath, ['--max-old-space-size=256', import.meta.filename, String(lines)], {
    timeout: 5000, killSignal: 'SIGKILL', env: { ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8',
  })
  return JSON.parse(output)
}

if (import.meta.main) {
  const lines = Number(process.argv[2])
  if (!lines) {
    for (const n of [1000, 2000, 4000]) console.log(measure(n))
  } else {
    const rows = Array.from({ length: lines }, (_, i) => `line ${i}`)
    const before = rows.join('\n')
    rows[lines / 2] = 'changed'
    const after = rows.join('\n')
    const startRSS = process.memoryUsage.rss()
    const start = performance.now()
    setTimeout(() => console.log(JSON.stringify({ lines, ms, heartbeatMs: performance.now() - start, rssMiB, changedSpans })), 1)
    const { changedSpans } = diffResult('file', before, after)
    const ms = performance.now() - start
    const rssMiB = (process.memoryUsage.rss() - startRSS) / 2 ** 20
  }
}
