import { fork } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'

// Trusted test modules only. Never inherit NODE_OPTIONS, test-runner flags or a host profile.
export async function runFaultProbe(fixture, { input, timeoutMs = 3000 } = {}) {
  const root = mkdtempSync(join(import.meta.dirname, '../fixtures/fault-home-'))
  try {
    return await new Promise((resolve, reject) => {
      const child = fork(new URL('./fault-child.js', import.meta.url), [fixture.href, JSON.stringify(input ?? null)], {
        cwd: root, execArgv: ['--unhandled-rejections=strict'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { HOME: root, USERPROFILE: root, DSH_HOME: root, DSH_PROFILE_DIR: root, TMPDIR: root, TEMP: root, TMP: root },
      })
      const info = { root, pid: child.pid, started: false, heartbeats: 0 }
      let failure
      const deadline = setTimeout(() => {
        failure = 'PROBE_TIMEOUT'
        child.kill('SIGKILL')
      }, timeoutMs)
      child.on('error', () => { failure ??= 'PROBE_ERROR' })
      child.on('message', message => Object.assign(info, message))
      child.once('close', (code, signal) => {
        clearTimeout(deadline)
        if (code !== 0 || !info.done) failure ??= 'PROBE_EXIT'
        if (failure) reject(Object.assign(new Error(failure), info, { code: failure, exitCode: code, signal }))
        else resolve(info)
      })
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
