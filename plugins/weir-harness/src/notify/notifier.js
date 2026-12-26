// Notification delivery: runs the platform command from ./commands.js. The
// process spawner and the platform are injected so tests never touch the real
// OS notification center. Delivery is best-effort by contract: a failure is
// logged once per distinct cause and NEVER propagates into a session turn.
import { execFile as nodeExecFile } from 'node:child_process'
import { buildCommand } from './commands.js'
import { startCommand } from './command-budget.js'
import { stripVerbatimPrefix } from './windows-branding.js'
import { fileURLToPath } from 'node:url'
import { win32 } from 'node:path'

function prepareIcons(execFile, env, signal, publish) {
  if (!env.LOCALAPPDATA || !win32.isAbsolute(env.LOCALAPPDATA)) return
  const directory = win32.join(stripVerbatimPrefix(env.LOCALAPPDATA), 'DeepSeekHarness', 'weir-notify')
  const started = performance.now()
  startCommand('branding', execFile, {
    file: process.execPath, args: [fileURLToPath(new URL('./windows-icon-entry.js', import.meta.url))], timeout: 5000,
    env: { ELECTRON_RUN_AS_NODE: '1', LOCALAPPDATA: env.LOCALAPPDATA, DSH_NODE_EXECUTABLE: env.DSH_NODE_EXECUTABLE,
      DSH_INSTALL_DIR: env.DSH_INSTALL_DIR, WEIR_RESOURCES: process.resourcesPath },
  }, signal, (error, stdout) => {
    if (error || signal.aborted || performance.now() - started >= 5000) return
    try {
      const result = JSON.parse(stdout)
      if (typeof result?.ico !== 'boolean' || typeof result?.png !== 'boolean') return
      publish({ icoPath: result.ico ? win32.join(directory, 'dsh-icon.ico') : undefined,
        pngPath: result.png ? win32.join(directory, 'dsh-icon.png') : undefined })
    } catch { /* No verified cache, keep the default identity. */ }
  })
}

/** A notification command that has not finished by now is abandoned. */
const DELIVERY_TIMEOUT_MS = 10_000

/**
 * @typedef {import('./commands.js').Command} Command
 * @typedef {(file: string, args: string[], options: object, callback: (error: any, stdout?: string, stderr?: string) => void) => unknown} ExecFile
 */

/**
 * @param {object} options
 * @param {string} [options.platform] - defaults to process.platform
 * @param {ExecFile} [options.execFile] - defaults to node:child_process execFile
 * @param {{ warn?: (message: string) => void } | undefined} [options.logger]
 * @param {Record<string, string | undefined>} [options.env] - base environment for the command
 * @param {ExecFile} [options.execBranding] - launches the fixed icon helper
 * @returns {{ supported: boolean, close():void, drainAndClose():Promise<void>, send(note: { title: string, body: string, urgent: boolean }, options: { sound: boolean }): boolean }}
 */
export function createNotifier({ platform = process.platform, execFile = /** @type {ExecFile} */ (nodeExecFile), logger, env = process.env, execBranding = nodeExecFile } = {}) {
  /** Distinct failure causes already reported (one warning per cause). */
  const reported = new Set()
  /** @param {string} cause */
  const warnOnce = (cause) => {
    if (reported.has(cause)) return
    reported.add(cause)
    logger?.warn?.(`notify: ${cause}`)
  }
  const lifetime = new AbortController()
  const delivery = new AbortController()
  let pending = 0, draining, finishDrain
  function released() {
    if (--pending === 0) finishDrain?.()
  }
  function close() {
    lifetime.abort()
    delivery.abort()
    finishDrain?.()
  }
  // Cordis can tear down the mount before a one-shot command even starts
  // executing. Seal immediately, then drain only already launched deliveries.
  function drainAndClose() {
    lifetime.abort()
    if (!pending || delivery.signal.aborted) return Promise.resolve()
    return draining ??= new Promise(resolve => {
      const timer = setTimeout(close, 1000)
      finishDrain = () => {
        clearTimeout(timer)
        finishDrain = undefined
        resolve(undefined)
      }
    })
  }
  let branding
  if (platform === 'win32') {
    try { prepareIcons(execBranding, env, lifetime.signal, value => { branding = value }) } catch { /* Optional. */ }
  }
  const supported = buildCommand(platform, { title: '', body: '', urgent: false }, { sound: false }) !== undefined

  return {
    supported,
    close,
    drainAndClose,
    /**
     * Fire one notification. Returns whether a command was started; the
     * outcome of the command itself is observed only through the warning.
     */
    send(note, { sound }) {
      if (lifetime.signal.aborted) return false
      const command = buildCommand(platform, note, { sound, branding })
      if (command === undefined) {
        warnOnce(`system notifications are not supported on platform "${platform}"`)
        return false
      }
      pending++
      return startCommand('delivery', execFile, {
        ...command, timeout: DELIVERY_TIMEOUT_MS, env: { ...env, ...command.env },
      }, delivery.signal, (error, _stdout, stderr) => {
        if (lifetime.signal.aborted) return
        if (error) {
          if (error.code === 'ENOENT') warnOnce(`"${command.file}" is not installed, so system notifications are unavailable`)
          else {
            const setting = stderr.match(/Windows toast notifications are unavailable: (DisabledForApplication|DisabledForUser|DisabledByGroupPolicy|DisabledByManifest)/)?.[0]
            warnOnce(setting ?? `"${command.file}" failed or timed out`)
          }
        } else if (platform === 'win32' && stderr.includes('Custom toast identity failed; using PowerShell:')) {
          warnOnce('Custom toast identity failed; using PowerShell')
        }
      }, released)
    },
  }
}
