// runFaultProbe starts this fixture alone with an empty, disposable HOME.
import cp from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough } from 'node:stream'
import { createGitRunner } from '../../src/worktree/runner.js'
import { createMcpProcessAdapter } from '../../src/capabilities/mcp-process.js'

const root = process.env.HOME
const marker = join(root, 'nvm-hit')
const secret = 'never-forward-this-value'
let helpers = 0, spawns = 0, leaked = false, maxGap = 0
const children = []
const preload = `
  import fs from 'node:fs'
  import { syncBuiltinESMExports } from 'node:module'
  const open = fs.opendirSync
  fs.opendirSync = (path, ...args) => {
    if (path === ${JSON.stringify(join(root, '.nvm', 'versions', 'node'))}) {
      fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid))
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500)
    }
    return open(path, ...args)
  }
  syncBuiltinESMExports()
`
const spawn = cp.spawn
cp.spawn = (file, args, options) => {
  helpers++
  leaked ||= JSON.stringify([args, options.env]).includes(secret)
  const child = spawn(file, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), ...args], options)
  children.push(child)
  const write = child.stdin.write.bind(child.stdin)
  child.stdin.write = (chunk, ...rest) => {
    leaked ||= String(chunk).includes(secret)
    return write(chunk, ...rest)
  }
  return child
}
syncBuiltinESMExports()
const subprocess = {
  async resolveExecutable() { return '/mock/tool' },
  spawn() {
    spawns++
    const stdout = new PassThrough(), stderr = new PassThrough()
    stdout.end(); stderr.end()
    return { stdout, stderr, done: Promise.resolve(0) }
  },
}

export async function second() {
  for (let i = 0; i < 200; i++) {
    if (fs.existsSync(marker)) {
      const start = performance.now()
      const adapter = createMcpProcessAdapter({ subprocess, env: { HOME: join(root, 'other'), TOKEN: secret } })
      const client = { transport: 'stdio', command: 'test', args: [secret], env: { TOKEN: secret } }
      const prepared = await adapter.prepare(client)
      return { ms: Math.round(performance.now() - start), ok: prepared.client.args[0] === secret && prepared.client.env.TOKEN === secret }
    }
    await delay(5)
  }
  throw new Error('did not reach slow nvm directory')
}

export default async function slow() {
  let last = performance.now()
  const timer = setInterval(() => {
    const now = performance.now()
    maxGap = Math.max(maxGap, Math.round(now - last))
    last = now
  }, 10)
  const runner = createGitRunner(subprocess)
  const results = await Promise.all(Array.from({ length: 6 }, () => runner(['git', 'status'], { cwd: root, timeoutMs: 900 })))
  clearInterval(timer)
  const pid = Number(fs.readFileSync(marker, 'utf8'))
  const helper = children.find(child => child.pid === pid)
  if (helper && !helper.signalCode) await new Promise(resolve => helper.once('exit', resolve))
  return { timedOut: results.every(result => result.code === 124), helpers, spawns, leaked, maxGap, reaped: Boolean(helper?.signalCode || helper?.exitCode) }
}
