// MCP-specific use of the shared GUI executable/PATH adapter. Secret argv/env
// values are used only in memory; execution metadata is safe for confirmation.
import { resolveExecutable, spawnArgv, childEnvironment } from '../process/index.js'
import { check, limited } from '../process/deadline.js'
import { McpLifecycleError } from './mcp-diagnostics.js'

const preparations = { active: 0, max: 16 }

export function createMcpProcessAdapter({
  subprocess, timeoutMs = 5000,
  platform = process.platform,
  env = process.env,
  resolve = resolveExecutable,
  launchShape = spawnArgv,
  childEnv = childEnvironment,
} = {}) {
  async function prepare(client, options = {}) {
    if (client?.transport !== 'stdio') return { client: structuredClone(client), execution: null }
    const until = Math.min(options.until ?? Infinity, performance.now() + Math.min(timeoutMs, 5000))
    return limited(preparations, until, options.signal, signal => stdio(client, { until, signal }))
  }
  async function stdio(client, budget) {
    const requestedCommand = client.command
    const resolvedCommand = await resolve(subprocess, requestedCommand, undefined, { ...budget, platform, env })
    check(budget.until, budget.signal)
    if (!resolvedCommand) {
      throw new McpLifecycleError('executable-not-found', new Error(`MCP executable "${requestedCommand}" was not found on the GUI PATH or known install directories`), {
        status: 'validation-failed',
        action: 'fix-command',
      })
    }
    const originalArgs = [...(client.args ?? [])]
    const argv = await launchShape(resolvedCommand, originalArgs, platform, { ...budget, subject: 'mcp', setting: 'command' })
    const prepared = {
      ...structuredClone(client),
      command: argv[0],
      args: argv.slice(1),
      env: { ...await childEnv(env, platform, budget), ...(client.env ?? {}) },
    }
    return {
      client: prepared,
      execution: {
        requestedCommand,
        resolvedCommand,
        argumentCount: originalArgs.length,
        windowsShim: platform === 'win32' && argv[0] !== resolvedCommand,
      },
    }
  }
  return { prepare }
}
