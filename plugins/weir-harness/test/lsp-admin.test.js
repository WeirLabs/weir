import { describe, expect, it } from './helpers.js'
import { PassThrough } from 'node:stream'
import { apply, errorResponse, lspStatusFor, probeVersion, runInstall } from '../src/lsp/admin.js'
import { jsonResponse } from '../src/shared/http-json.js'
import { DEFAULT_SERVERS, displayInstallCommand, installSpecFor } from '../src/lsp/registry.js'
import { augmentedPath, npmGlobalPrefix } from '../src/process/index.js'
import { spawnArgv } from '../src/process/index.js'

/**
 * What the double's resolver hands back. The launch shape is then the shipped
 * one (`spawnArgv`), so these assertions fail if a spawn site stops routing
 * through it — they do not reimplement the shape's own logic.
 */
const resolvedAs = (command) => `/resolved/${command}`

/** True when the spec's argv is exactly what the shipped launch shape produces. */
const launched = async (spec, executable, args) => JSON.stringify(spec.argv) === JSON.stringify(await spawnArgv(executable, args))

function fakeSubprocess({ present = ['npm'], versions = {} } = {}) {
  const spawns = [], launches = []
  let next = 0
  function launch(index) { return launches[index] ??= Promise.withResolvers() }
  return {
    spawns, started: launch(0).promise, next: () => launch(next++).promise,
    resolveExecutable: async (command) => {
      if (!present.includes(command)) throw Object.assign(new Error(`${command} not found`), { code: 'SUBPROCESS_EXECUTABLE_NOT_FOUND' })
      return resolvedAs(command)
    },
    spawn(spec) {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      let terminated = 0
      let resolveDone
      const done = new Promise((resolve) => {
        resolveDone = resolve
      })
      const handle = {
        stdin,
        stdout,
        stderr,
        done,
        spec,
        terminate: () => {
          terminated++
          resolveDone({ exitCode: null })
        },
        get terminated() {
          return terminated
        },
        exit: (exitCode = 0) => resolveDone({ exitCode }),
        finish(exitCode = 0, lines = []) {
          for (const line of lines) stdout.write(line + '\n')
          stdout.end()
          stderr.end()
          resolveDone({ exitCode })
        },
      }
      launch(spawns.length).resolve()
      spawns.push(handle)
      return handle
    },
  }
}

function fakeRequest(body) {
  return new Request('https://example.invalid/', { method: 'POST', body: JSON.stringify(body) })
}

it('unmount during installer discovery cannot launch a late installation', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers(), endpoints = []
  const subprocess = fakeSubprocess()
  subprocess.resolveExecutable = () => { started.resolve(); return gate.promise }
  const off = apply({ connection: { fetch: { register: route => endpoints.push(route) } }, subprocess }, { dirs: [] })
  const response = endpoints[1].fetch(fakeRequest({ family: 'typescript' }))
  await started.promise
  off()
  expect((await response).ok).toBe(false)
  gate.resolve('/mock/npm')
  await new Promise(resolve => setImmediate(resolve))
  expect(subprocess.spawns).toHaveLength(0)
})

it('aborting an installation terminates its child and stops collecting output', async () => {
  const endpoints = [], subprocess = fakeSubprocess(), controller = new AbortController()
  const off = apply({ connection: { fetch: { register: route => endpoints.push(route) } }, subprocess }, { dirs: [] })
  const response = endpoints[1].fetch(new Request(fakeRequest({ family: 'typescript' }), { signal: controller.signal }))
  await subprocess.started
  controller.abort()
  expect((await response).ok).toBe(false)
  expect(subprocess.spawns[0].terminated).toBe(1)
  expect(subprocess.spawns[0].stdout.listenerCount('data')).toBe(0)
  off()
})

it('oversized installer output cannot yield successful HTTP results', async () => {
  const endpoints = [], subprocess = fakeSubprocess()
  const off = apply({ connection: { fetch: { register: route => endpoints.push(route) } }, subprocess }, { dirs: [] })
  const response = endpoints[1].fetch(fakeRequest({ family: 'typescript' }))
  await subprocess.started
  subprocess.spawns[0].finish(0, ['x'.repeat(512 * 1024)])
  expect((await response).ok).toBe(false)
  expect(subprocess.spawns[0].terminated).toBe(1)
  off()
})

it('an installer exit still collects both pipe tails through EOF', async () => {
  const subprocess = fakeSubprocess()
  const pending = runInstall(DEFAULT_SERVERS, subprocess, 'typescript', 5000, [])
  await subprocess.started
  const child = subprocess.spawns[0]
  child.exit()
  await new Promise(resolve => setImmediate(resolve))
  child.stdout.end('first\n')
  await new Promise(resolve => setImmediate(resolve))
  child.stderr.end('last\n')
  expect(await pending).toEqual({ output: 'first\nlast\n', exitCode: 0, timedOut: false })
})

for (const mode of ['premature close', 'late error', 'late overflow']) {
  it(`rejects installer ${mode} after a successful exit`, async () => {
    const endpoints = [], subprocess = fakeSubprocess()
    const off = apply({ connection: { fetch: { register: route => endpoints.push(route) } }, subprocess },
      { dirs: [], installTimeoutMs: 300 })
    try {
      const response = endpoints[1].fetch(fakeRequest({ family: 'typescript' }))
      await subprocess.started
      const child = subprocess.spawns[0]
      child.stdout.end('partial')
      child.exit()
      await new Promise(resolve => setImmediate(resolve))
      if (mode === 'late overflow') child.stderr.end(Buffer.alloc(300000))
      else child.stderr.destroy(mode === 'late error' ? Error('late pipe error') : undefined)
      expect((await response).ok).toBe(false)
      await new Promise(resolve => setImmediate(resolve))
      for (const pipe of [child.stdout, child.stderr]) expect(pipe.listenerCount('error')).toBe(0)
    } finally { off() }
  })
}

it('rejects incomplete probe output when a requested pipe is missing', async () => {
  const stdout = new PassThrough()
  stdout.end('v1.2.3')
  const subprocess = { spawn: () => ({ stdout, done: Promise.resolve(0) }) }
  await expect(async () => probeVersion(subprocess, '/mock/server')).rejects.toThrow(/interrupted/)
})
it('a failed launch rejects promptly but stalled raw pipes still get closed', async () => {
  const stdout = new PassThrough(), stderr = new PassThrough()
  const subprocess = { spawn: () => ({ stdout, stderr, done: Promise.reject(Error('spawn failed')) }) }
  await expect(async () => probeVersion(subprocess, '/mock/server')).rejects.toThrow(/spawn failed/)
  stderr.destroy(Error('late failure'))
  await new Promise(resolve => setTimeout(resolve, 500))
  expect(stdout.destroyed).toBe(true)
  for (const pipe of [stdout, stderr]) expect(pipe.listenerCount('error')).toBe(0)
})
for (const mode of ['cancel', 'timeout', 'overflow', 'pipe failure']) {
  it(`guards both installer pipes before and after exit following ${mode}`, async () => {
    const endpoints = [], subprocess = fakeSubprocess(), controller = new AbortController()
    const off = apply({ connection: { fetch: { register: route => endpoints.push(route) } }, subprocess },
      { dirs: [], installTimeoutMs: mode === 'timeout' ? 30 : 5000 })
    const response = endpoints[1].fetch(new Request(fakeRequest({ family: 'typescript' }), { signal: controller.signal }))
    await subprocess.started
    const child = subprocess.spawns[0]
    let stops = 0
    child.terminate = () => { stops++ }
    const guard = setTimeout(() => controller.abort(), 2000)
    try {
      if (mode === 'cancel') controller.abort()
      if (mode === 'overflow') child.stdout.write(Buffer.alloc(300000))
      if (mode === 'pipe failure') child.stdout.emit('error', Error('read failed'))
      const body = await (await response).json()
      expect(mode === 'timeout' ? body.value.timedOut : !body.ok).toBe(true)
      child.stderr.emit('error', Error('late stderr'))
      child.stdout.emit('error', Error('late stdout'))
      child.exit(1)
      await new Promise(resolve => setImmediate(resolve))
      child.stderr.destroy(Error('stderr after exit'))
      child.stdout.destroy(Error('stdout after exit'))
      expect(stops).toBe(1)
    } finally {
      clearTimeout(guard)
      child.finish(1)
      off()
    }
    await new Promise(resolve => setImmediate(resolve))
    for (const pipe of [child.stdout, child.stderr]) expect(pipe.listenerCount('error')).toBe(0)
  })
}
describe('lsp admin pure logic', () => {
  it('lspStatusFor reports installed/missing per family with versions', async () => {
    const subprocess = fakeSubprocess({ present: ['typescript-language-server', 'gopls'] })
    const servers = await lspStatusFor(DEFAULT_SERVERS, subprocess, { probeTimeoutMs: 40, dirs: [], platform: 'darwin' })
    expect(servers).toHaveLength(Object.keys(DEFAULT_SERVERS).length)
    const typescript = servers.find((server) => server.family === 'typescript')
    expect(typescript.installed).toBe(true)
    expect(typescript.installCommand).toBe('npm install -g typescript-language-server typescript')
    expect(typescript.languageIds).toContain('typescript')
    const lua = servers.find((server) => server.family === 'lua')
    expect(lua.installed).toBe(false)
    expect(lua.installCommand).toBe(displayInstallCommand(DEFAULT_SERVERS.lua, 'darwin'))
    expect(lua.installerAvailable).toBe(false)
    expect(typescript.installerAvailable).toBe(false) // npm not present in the fake
    // version probes consumed the spawned handles (any present command resolves)
    expect(subprocess.spawns.length).toBeGreaterThanOrEqual(2)
  })

  it('probeVersion returns the first plausible output line and null on garbage', async () => {
    const subprocess = fakeSubprocess()
    const pending = probeVersion(subprocess, '/resolved/npm', ['--version'])
    await subprocess.next()
    subprocess.spawns[0].finish(0, ['10.2.3', 'extra'])
    expect(await pending).toBe('10.2.3')
    const empty = probeVersion(subprocess, '/resolved/npm', ['--version'])
    await subprocess.next()
    subprocess.spawns[1].finish(0, [])
    expect(await empty).toBe(null)
    // stack traces from servers without --version support are not versions
    const garbage = probeVersion(subprocess, '/resolved/npm', ['--version'])
    await subprocess.next()
    subprocess.spawns[2].stderr.write('/Users/x/.npm-global/lib/node_modules/vscode-langservers-extracted/node_modules/vscode-languageserver/lib/node/main.js:214\n')
    subprocess.spawns[2].finish(0, ['  throw new Error(\'Connection input stream is not set\')'])
    expect(await garbage).toBe(null)
    // gopls-style module paths with a version are still accepted
    const gopls = probeVersion(subprocess, '/resolved/gopls', ['version'])
    await subprocess.next()
    subprocess.spawns[3].finish(0, ['golang.org/x/tools/gopls v0.16.2'])
    expect(await gopls).toBe('golang.org/x/tools/gopls v0.16.2')
    // empty versionArgs skip the probe entirely
    expect(await probeVersion(subprocess, '/resolved/x', [])).toBe(null)
  })

  it('runInstall validates families and installer availability', async () => {
    const subprocess = fakeSubprocess()
    await expect(async () => runInstall(DEFAULT_SERVERS, subprocess, 'bogus', undefined, [])).rejects.toThrow(/unknown language family/)
    // a family whose entry carries no install spec for this platform
    const custom = { command: 'custom-ls', installHint: 'see the docs' }
    await expect(async () => runInstall({ custom }, subprocess, 'custom', undefined, [])).rejects.toThrow(/no installer/)
    // the installer that IS selected is the REQUESTED platform's, never the
    // host's: darwin resolves brew, win32 resolves winget (D2/D3)
    expect(installSpecFor(DEFAULT_SERVERS.cpp, 'darwin')).toEqual({ command: 'brew', args: ['install', 'llvm'] })
    await expect(async () => runInstall(DEFAULT_SERVERS, subprocess, 'cpp', undefined, [], 'darwin')).rejects.toThrow(`installer 'brew' not found`)
    expect(installSpecFor(DEFAULT_SERVERS.cpp, 'win32').command).toBe('winget')
    await expect(async () => runInstall(DEFAULT_SERVERS, subprocess, 'cpp', undefined, [], 'win32')).rejects.toThrow(`installer 'winget' not found`)
  })

  it('reports the Windows recipe for a win32 host', async () => {
    const subprocess = fakeSubprocess({ present: ['winget'] })
    const servers = await lspStatusFor(DEFAULT_SERVERS, subprocess, { probeTimeoutMs: 20, dirs: [], platform: 'win32' })
    const cpp = servers.find((server) => server.family === 'cpp')
    expect(cpp.installCommand.startsWith('winget install --id LLVM.LLVM')).toBe(true)
    expect(cpp.installerAvailable).toBe(true)
    expect(cpp.installHint).not.toContain('brew')
    expect(cpp.installCommand).not.toContain('apt-get')
    const lua = servers.find((server) => server.family === 'lua')
    expect(lua.installCommand.startsWith('winget install --id LuaLS.lua-language-server')).toBe(true)
    expect(lua.installHint).not.toContain('brew')
    // the same catalog resolves the macOS recipe when the host is darwin
    const darwin = await lspStatusFor(DEFAULT_SERVERS, fakeSubprocess({ present: ['winget'] }), { probeTimeoutMs: 20, dirs: [], platform: 'darwin' })
    const darwinCpp = darwin.find((server) => server.family === 'cpp')
    expect(darwinCpp.installCommand).toBe('brew install llvm')
    expect(darwinCpp.installerAvailable).toBe(false) // no brew in the fake
  })

  it('runs the win32 install spec through the launch shape', async () => {
    const subprocess = fakeSubprocess({ present: ['winget'] })
    const pending = runInstall(DEFAULT_SERVERS, subprocess, 'cpp', 5_000, [], 'win32')
    await subprocess.started
    const handle = subprocess.spawns[0]
    const installArgs = ['install', '--id', 'LLVM.LLVM', '-e', '--accept-source-agreements', '--accept-package-agreements']
    expect(await launched(handle.spec, resolvedAs('winget'), installArgs)).toBe(true)
    handle.finish(0, ['Successfully installed LLVM'])
    const result = await pending
    expect(result.exitCode).toBe(0)
    expect(result.timedOut).toBe(false)
    expect(result.output).toContain('Successfully installed LLVM')
  })

  it('runInstall captures output and normalizes the exit code', async () => {
    const subprocess = fakeSubprocess({ present: ['npm'] })
    const pending = runInstall(DEFAULT_SERVERS, subprocess, 'typescript', 5_000, [])
    await subprocess.started
    const handle = subprocess.spawns[0]
    // npm installs pin a user-writable prefix (root-owned /usr/local → EACCES)
    const installer = resolvedAs('npm')
    const installArgs = ['--prefix', npmGlobalPrefix(), 'install', '-g', 'typescript-language-server', 'typescript']
    // the installer goes through the shipped launch shape (on win32 that means
    // the resolved .cmd is unwrapped or wrapped — never handed to CreateProcess raw)
    expect(await launched(handle.spec, installer, installArgs)).toBe(true)
    expect(handle.spec.argv).toContain('--prefix')
    expect(handle.spec.argv).toContain(npmGlobalPrefix())
    expect(handle.spec.argv.slice(-4)).toEqual(['install', '-g', 'typescript-language-server', 'typescript'])
    // the child env carries the augmented PATH so `env node` scripts resolve
    expect(handle.spec.env.PATH).toBe(await augmentedPath())
    handle.stderr.write('warning line\n')
    handle.finish(0, ['added 2 packages'])
    const result = await pending
    expect(result.exitCode).toBe(0)
    expect(result.timedOut).toBe(false)
    expect(result.output).toContain('warning line')
    expect(result.output).toContain('added 2 packages')
  })

  it('runInstall terminates on timeout', async () => {
    const subprocess = fakeSubprocess({ present: ['npm'] })
    const pending = runInstall(DEFAULT_SERVERS, subprocess, 'typescript', 30, [])
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setTimeout(resolve, 60))
    const result = await pending
    expect(result.timedOut).toBe(true)
    expect(result.exitCode).toBe(null)
    expect(subprocess.spawns[0].terminated).toBe(1)
  })

  it('jsonResponse and errorResponse carry the wire shape', () => {
    const ok = jsonResponse({ ok: true, value: { x: 1 } })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toContain('application/json')
    const bad = errorResponse('nope')
    expect(bad.status).toBe(400)
  })
})

describe('lsp admin plugin', () => {
  it('mounts harmlessly without connection/subprocess', () => {
    const ctx = { get: () => undefined, logger: { warn: () => {} } }
    apply(ctx) // must not throw
  })

  it('registers status and install endpoints when services exist', async () => {
    const endpoints = []
    const subprocess = fakeSubprocess({ present: ['npm'] })
    const ctx = {
      get: (name) => (name === 'connection' ? { fetch: { register: (definition) => endpoints.push(definition) } } : name === 'subprocess' ? subprocess : undefined),
    }
    apply(ctx, { dirs: [] })
    expect(endpoints.map((definition) => definition.path)).toEqual(['/api/weir-lsp/status', '/api/weir-lsp/install'])

    // status endpoint returns the catalog
    const statusResponse = await endpoints[0].fetch(fakeRequest({}))
    const statusBody = JSON.parse(await statusResponse.text())
    expect(statusBody.ok).toBe(true)
    expect(statusBody.value.servers.some((server) => server.family === 'cpp')).toBe(true)

    // install endpoint: bad body → 400; bad family → 400
    const badBody = await endpoints[1].fetch(fakeRequest({}))
    expect(badBody.status).toBe(400)
    const badFamily = await endpoints[1].fetch(fakeRequest({ family: 'bogus' }))
    expect(badFamily.status).toBe(400)

    // install endpoint: valid family runs and reports output
    const pending = endpoints[1].fetch(fakeRequest({ family: 'typescript' }))
    await subprocess.started
    subprocess.spawns[0].finish(0, ['done'])
    const installResponse = await pending
    const installBody = JSON.parse(await installResponse.text())
    expect(installBody.ok).toBe(true)
    expect(installBody.value.exitCode).toBe(0)
    expect(installBody.value.output).toContain('done')
  })

  it('serves a live custom registry through the provider and installs custom families', async () => {
    const endpoints = []
    const subprocess = fakeSubprocess({ present: ['npm'] })
    const ctx = {
      get: (name) => (name === 'connection' ? { fetch: { register: (definition) => {
        endpoints.push(definition)
        return () => {}
      } } } : name === 'subprocess' ? subprocess : undefined),
    }
    let custom = {
      zig: { command: 'zls', args: [], installHint: 'npm install -g zls', install: { command: 'npm', args: ['install', '-g', 'zls'] } },
    }
    apply(ctx, { dirs: [], registry: () => ({ ...DEFAULT_SERVERS, ...custom }) })

    // the custom family appears in status with its install command
    const statusBody = JSON.parse(await (await endpoints[0].fetch(fakeRequest({}))).text())
    const zig = statusBody.value.servers.find((server) => server.family === 'zig')
    expect(zig).toBeTruthy()
    expect(zig.installed).toBe(false)
    expect(zig.installCommand).toBe('npm install -g zls')
    expect(zig.installerAvailable).toBe(true)

    // installing the custom family runs its own install spec
    const installPending = endpoints[1].fetch(fakeRequest({ family: 'zig' }))
    await subprocess.started
    subprocess.spawns[0].finish(0, ['zls added'])
    const installBody = JSON.parse(await (await installPending).text())
    expect(installBody.ok).toBe(true)
    expect(installBody.value.output).toContain('zls added')

    // dropping the custom entry removes it from the live catalog
    custom = {}
    const statusBody2 = JSON.parse(await (await endpoints[0].fetch(fakeRequest({}))).text())
    expect(statusBody2.value.servers.some((server) => server.family === 'zig')).toBe(false)
  })
})

describe('wireLspAdmin', () => {
  it('wires the endpoints through the inject tuple when connection/subprocess exist', async () => {
    const { wireLspAdmin } = await import('../src/lsp/admin.js')
    const endpoints = []
    let injectCallback
    const ctx = {
      inject: (dependencies, callback) => {
        injectCallback = { dependencies, callback }
        // simulate the injection resolving: the scope carries direct props
        const scope = {
          connection: { fetch: { register: (definition) => {
            endpoints.push(definition)
            return () => {}
          } } },
          subprocess: { spawns: [] },
        }
        callback(scope)
        return () => {}
      },
    }
    const dispose = wireLspAdmin(ctx, () => undefined)
    expect(injectCallback.dependencies).toEqual(['connection', 'subprocess'])
    expect(endpoints.map((definition) => definition.path)).toEqual(['/api/weir-lsp/status', '/api/weir-lsp/install'])
    expect(typeof dispose).toBe('function')
    dispose()
    dispose() // idempotent
  })

  it('registers nothing and disposes harmlessly when inject is absent', async () => {
    const { wireLspAdmin } = await import('../src/lsp/admin.js')
    const dispose = wireLspAdmin({}, () => undefined)
    expect(typeof dispose).toBe('function')
    dispose() // no throw
  })
})

it('a plausible line from a failed version command is not a version', async () => {
  const subprocess = fakeSubprocess()
  const pending = probeVersion(subprocess, '/mock/server')
  await subprocess.started
  subprocess.spawns[0].finish(1, ['v1.2.3'])
  expect(await pending).toBe(null)
})

it('installer discovery cannot spend the launch deadline then still start', async () => {
  const subprocess = fakeSubprocess()
  subprocess.resolveExecutable = async () => {
    await new Promise(resolve => setTimeout(resolve, 100))
    return '/late/npm'
  }
  await augmentedPath()
  const guard = setTimeout(() => {}, 500)
  try {
    const result = await runInstall(DEFAULT_SERVERS, subprocess, 'typescript', 30, [])
    expect(result.timedOut).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 120))
    expect(subprocess.spawns).toHaveLength(0)
  } finally { clearTimeout(guard) }
})

it('status cannot publish a missing server from a late executable check', async () => {
  const subprocess = fakeSubprocess()
  subprocess.resolveExecutable = async () => {
    await new Promise(resolve => setTimeout(resolve, 90))
    return undefined
  }
  await expect(async () => lspStatusFor({ sample: { command: 'sample' } }, subprocess, {
    dirs: [], timeoutMs: 30,
  })).rejects.toThrow(/timed out/)
})
