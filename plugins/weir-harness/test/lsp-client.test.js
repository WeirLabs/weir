import { describe, expect, it } from './helpers.js'
import { PassThrough, Writable } from 'node:stream'
import { createLspClient, handshake, shutdownClient } from '../src/lsp/client.js'
import { pathToUri, uriToPath } from '../src/lsp/uri.js'
import { DEFAULT_SERVERS, buildRegistry, displayInstallCommand, familyForLanguageId, installSpecFor, languageIdForFile, serverForPlatform } from '../src/lsp/registry.js'

function fakeChannel() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  return { stdin, stdout }
}

function framed(message) {
  const body = JSON.stringify(message)
  return `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`
}

describe('lsp client framing', () => {
  it('routes a response to its request', async () => {
    const { stdin, stdout } = fakeChannel()
    const client = createLspClient({ stdin, stdout })
    const pendingRequest = client.request('textDocument/definition', { textDocument: { uri: 'file:///x' } })
    stdout.write(framed({ jsonrpc: '2.0', id: 1, result: [{ uri: 'file:///x', range: {} }] }))
    const result = await pendingRequest
    expect(result).toEqual([{ uri: 'file:///x', range: {} }])
  })

  it('parses frames split across chunks and batched in one chunk', async () => {
    const { stdin, stdout } = fakeChannel()
    const client = createLspClient({ stdin, stdout })
    const first = client.request('m/one', {})
    const second = client.request('m/two', {})
    const r1 = framed({ jsonrpc: '2.0', id: 1, result: 'one' })
    const r2 = framed({ jsonrpc: '2.0', id: 2, result: 'two' })
    const joined = r1 + r2
    stdout.write(joined.slice(0, 10))
    stdout.write(joined.slice(10))
    expect(await first).toBe('one')
    expect(await second).toBe('two')
  })

  it('rejects malformed headers without resyncing into a false success', async () => {
    const { stdin, stdout } = fakeChannel()
    const client = createLspClient({ stdin, stdout })
    const pendingRequest = client.request('m/x', {})
    stdout.write('garbage-header\r\n\r\n')
    stdout.write(framed({ jsonrpc: '2.0', id: 1, result: 'ok' }))
    await expect(async () => pendingRequest).rejects.toThrow(/header/)
  })

  it('dispatches notifications and answers server requests with null', async () => {
    const { stdin, stdout } = fakeChannel()
    const notifications = []
    const client = createLspClient({ stdin, stdout, onNotification: (method, params) => notifications.push({ method, params }) })
    stdout.write(framed({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: 'file:///d', diagnostics: [] } }))
    stdout.write(framed({ jsonrpc: '2.0', id: 99, method: 'workspace/configuration', params: { items: [] } }))
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10))
    expect(notifications).toHaveLength(1)
    expect(notifications[0].method).toBe('textDocument/publishDiagnostics')
    const answered = stdin.read()?.toString() ?? ''
    expect(answered).toContain('"id":99')
    expect(answered).toContain('"result":null')
  })

  it('rejects on LSP error responses and on timeout', async () => {
    const { stdin, stdout } = fakeChannel()
    const client = createLspClient({ stdin, stdout, timeoutMs: 20 })
    const withError = client.request('m/bad', {})
    stdout.write(framed({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'method not found' } }))
    await expect(async () => withError).rejects.toThrow(/method not found/)
    await expect(async () => client.request('m/slow', {})).rejects.toThrow(/timed out/)
  })

  it('handshake sends initialize then initialized', async () => {
    const { stdin, stdout } = fakeChannel()
    const client = createLspClient({ stdin, stdout })
    const shake = handshake(client, 'file:///ws')
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5))
    stdout.write(framed({ jsonrpc: '2.0', id: 1, result: { capabilities: { definitionProvider: true } } }))
    const capabilities = await shake
    expect(capabilities.definitionProvider).toBe(true)
    const sent = stdin.read()?.toString() ?? ''
    expect(sent).toContain('"method":"initialize"')
    expect(sent).toContain('"method":"initialized"')
  })

  it('handshake declares rename and changes-only workspaceEdit capabilities', async () => {
    const { stdin, stdout } = fakeChannel()
    const client = createLspClient({ stdin, stdout })
    const shake = handshake(client, 'file:///ws')
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5))
    stdout.write(framed({ jsonrpc: '2.0', id: 1, result: { capabilities: {} } }))
    await shake
    const sent = stdin.read()?.toString() ?? ''
    const headerEnd = sent.indexOf('\r\n\r\n')
    const length = Number.parseInt(/Content-Length:[ \t]*(\d+)/i.exec(sent.slice(0, headerEnd))?.[1] ?? '0', 10)
    const initialize = JSON.parse(sent.slice(headerEnd + 4, headerEnd + 4 + length))
    const capabilities = initialize.params.capabilities
    expect(capabilities.textDocument.rename).toEqual({})
    expect(capabilities.workspace).toEqual({ workspaceEdit: { documentChanges: false } })
  })

  it('shutdownClient requests shutdown, notifies exit, terminates', async () => {
    const { stdin, stdout } = fakeChannel()
    const client = createLspClient({ stdin, stdout })
    let terminated = 0
    const shutdown = shutdownClient(client, () => terminated++)
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5))
    stdout.write(framed({ jsonrpc: '2.0', id: 1, result: null }))
    await shutdown
    expect(terminated).toBe(1)
    const sent = stdin.read()?.toString() ?? ''
    expect(sent).toContain('"method":"shutdown"')
    expect(sent).toContain('"method":"exit"')
  })

  it('handles asynchronous stdin EPIPE after the exit notification', async () => {
    const error = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
    const stdin = new Writable({ write(_chunk, _encoding, done) { setImmediate(done, error) } })
    const client = createLspClient({ stdin, stdout: new PassThrough() })
    client.notify('exit')
    await new Promise(resolve => stdin.once('close', resolve))
    expect(stdin.errored).toBe(error)
  })
})

describe('lsp registry and uri helpers', () => {
  it('maps file extensions to languageIds and families', () => {
    expect(languageIdForFile('/x/a.ts')).toBe('typescript')
    expect(languageIdForFile('/x/b.tsx')).toBe('typescriptreact')
    expect(languageIdForFile('/x/c.py')).toBe('python')
    expect(languageIdForFile('/x/d.go')).toBe('go')
    expect(languageIdForFile('/x/e.rs')).toBe('rust')
    expect(languageIdForFile('/x/f.md')).toBe('markdown')
    expect(languageIdForFile('/x/g.yml')).toBe('yaml')
    expect(languageIdForFile('/x/h.lua')).toBe('lua')
    expect(languageIdForFile('/x/i.cpp')).toBe('cpp')
    expect(languageIdForFile('/x/j.sh')).toBe('bash')
    expect(languageIdForFile('/x/Dockerfile')).toBe('dockerfile')
    expect(languageIdForFile('/x/unknown.xyz')).toBe(undefined)
    expect(familyForLanguageId('typescriptreact')).toBe('typescript')
    expect(familyForLanguageId('python')).toBe('python')
    expect(familyForLanguageId('c')).toBe('cpp')
    expect(familyForLanguageId('jsonc')).toBe('json')
  })

  it('overlays user server config over defaults', () => {
    const registry = buildRegistry({ typescript: { command: '/custom/tsserver' }, kotlin: { command: 'kotlin-ls', args: [] } })
    expect(registry.typescript.command).toBe('/custom/tsserver')
    expect(registry.typescript.args).toEqual(['--stdio'])
    expect(registry.kotlin.command).toBe('kotlin-ls')
    expect(registry.go.command).toBe('gopls')
  })

  it('resolves platform install specs and display commands', () => {
    expect(installSpecFor(DEFAULT_SERVERS.typescript, 'darwin')).toEqual({ command: 'npm', args: ['install', '-g', 'typescript-language-server', 'typescript'] })
    expect(installSpecFor(DEFAULT_SERVERS.lua, 'darwin')).toEqual({ command: 'brew', args: ['install', 'lua-language-server'] })
    expect(installSpecFor(DEFAULT_SERVERS.lua, 'linux')).toBe(undefined)
    expect(installSpecFor(DEFAULT_SERVERS.cpp, 'linux')).toEqual({ command: 'sudo', args: ['apt-get', 'install', '-y', 'clangd'] })
    expect(installSpecFor({ command: 'x' }, 'darwin')).toBe(undefined)
    expect(displayInstallCommand(DEFAULT_SERVERS.typescript)).toBe('npm install -g typescript-language-server typescript')
    expect(displayInstallCommand(DEFAULT_SERVERS.lua, 'darwin')).toBe('brew install lua-language-server')
  })

  // Every case below drives the platform through the argument (never
  // process.platform), so the Windows/Linux rows are pinned on any host.
  it('declares the exact darwin/linux/win32 recipes for cpp and lua', () => {
    expect(installSpecFor(DEFAULT_SERVERS.cpp, 'darwin')).toEqual({ command: 'brew', args: ['install', 'llvm'] })
    expect(displayInstallCommand(DEFAULT_SERVERS.cpp, 'darwin')).toBe('brew install llvm')
    expect(installSpecFor(DEFAULT_SERVERS.cpp, 'linux')).toEqual({ command: 'sudo', args: ['apt-get', 'install', '-y', 'clangd'] })
    expect(displayInstallCommand(DEFAULT_SERVERS.cpp, 'linux')).toBe('sudo apt-get install -y clangd')
    expect(installSpecFor(DEFAULT_SERVERS.cpp, 'win32')).toEqual({
      command: 'winget',
      args: ['install', '--id', 'LLVM.LLVM', '-e', '--accept-source-agreements', '--accept-package-agreements'],
    })
    expect(displayInstallCommand(DEFAULT_SERVERS.cpp, 'win32')).toBe('winget install --id LLVM.LLVM -e --accept-source-agreements --accept-package-agreements')
    expect(DEFAULT_SERVERS.cpp.platforms.win32.installHint).toBe(displayInstallCommand(DEFAULT_SERVERS.cpp, 'win32'))

    expect(installSpecFor(DEFAULT_SERVERS.lua, 'darwin')).toEqual({ command: 'brew', args: ['install', 'lua-language-server'] })
    // Linux declares NO one-click installer: hint only, and the hint names no
    // other platform's installer (it used to fall back to the macOS `brew`).
    expect(installSpecFor(DEFAULT_SERVERS.lua, 'linux')).toBe(undefined)
    expect(displayInstallCommand(DEFAULT_SERVERS.lua, 'linux')).toBe(DEFAULT_SERVERS.lua.platforms.linux.installHint)
    expect(displayInstallCommand(DEFAULT_SERVERS.lua, 'linux')).toContain('LuaLS/lua-language-server/releases')
    expect(installSpecFor(DEFAULT_SERVERS.lua, 'win32')).toEqual({
      command: 'winget',
      args: ['install', '--id', 'LuaLS.lua-language-server', '-e', '--accept-source-agreements', '--accept-package-agreements'],
    })
    expect(displayInstallCommand(DEFAULT_SERVERS.lua, 'win32')).toBe('winget install --id LuaLS.lua-language-server -e --accept-source-agreements --accept-package-agreements')
  })

  it('never shows another platform\'s installer for any family', () => {
    const forbidden = {
      win32: ['brew', 'apt-get', 'sudo'],
      linux: ['brew', 'winget'],
      darwin: ['apt-get', 'winget'],
    }
    for (const [platform, words] of Object.entries(forbidden)) {
      for (const family of Object.keys(DEFAULT_SERVERS)) {
        const shown = displayInstallCommand(DEFAULT_SERVERS[family], platform)
        expect(shown.length).toBeGreaterThan(0)
        for (const word of words) {
          expect(shown, `${family} on ${platform} shows '${word}': ${shown}`).not.toContain(word)
        }
      }
    }
  })

  it('keeps a platform-neutral hint for an undeclared platform', () => {
    const cpp = serverForPlatform(DEFAULT_SERVERS.cpp, 'freebsd')
    expect(cpp.platforms).toBe(undefined)
    expect(cpp.install).toBe(undefined)
    expect(cpp.installHint).toBe(DEFAULT_SERVERS.cpp.installHint)
    expect(displayInstallCommand(DEFAULT_SERVERS.cpp, 'freebsd')).toBe(DEFAULT_SERVERS.cpp.installHint)
    for (const family of ['cpp', 'lua']) {
      const shown = displayInstallCommand(DEFAULT_SERVERS[family], 'freebsd')
      for (const word of ['brew', 'apt-get', 'sudo', 'winget']) {
        expect(shown, `${family} on freebsd shows '${word}': ${shown}`).not.toContain(word)
      }
    }
    // an entry without a platforms map is returned unchanged (identity preserved)
    expect(serverForPlatform(DEFAULT_SERVERS.typescript, 'win32')).toBe(DEFAULT_SERVERS.typescript)
  })

  it('builds the registry for the requested platform', () => {
    const win = buildRegistry(undefined, 'win32')
    expect(win.cpp.installHint).toContain('winget')
    expect(win.cpp.installHint).not.toContain('brew')
    expect(win.cpp.platforms).toBe(undefined)
    expect(win.typescript.command).toBe('typescript-language-server')
    const darwin = buildRegistry(undefined, 'darwin')
    expect(darwin.cpp.installHint).toBe('brew install llvm')
    expect(darwin.cpp.installHint).not.toContain('winget')
  })

  it('a user platform row overrides only the fields it declares', () => {
    const servers = { cpp: { platforms: { darwin: { command: '/opt/homebrew/opt/llvm/bin/clangd' } } } }
    const darwin = buildRegistry(servers, 'darwin').cpp
    expect(darwin.command).toBe('/opt/homebrew/opt/llvm/bin/clangd')
    // undeclared fields keep the built-in darwin row
    expect(darwin.args).toEqual([])
    expect(darwin.installHint).toBe('brew install llvm')
    expect(installSpecFor(darwin, 'darwin')).toEqual({ command: 'brew', args: ['install', 'llvm'] })
    // the same user entry leaves win32 on the built-in win32 recipe
    const win = buildRegistry(servers, 'win32').cpp
    expect(win.command).toBe('clangd')
    expect(displayInstallCommand(win, 'win32')).toContain('winget')
    expect(displayInstallCommand(win, 'win32')).not.toContain('brew')
    // a user WIN32 row wins over the built-in win32 row
    const override = buildRegistry({ cpp: { platforms: { win32: { installHint: 'winget install --id LLVM.LLVM --silent', install: { command: 'winget', args: ['install', '--id', 'LLVM.LLVM', '--silent'] } } } } }, 'win32').cpp
    expect(displayInstallCommand(override, 'win32')).toBe('winget install --id LLVM.LLVM --silent')
  })

  it('a user entry without platforms is identical on all three platforms', () => {
    const servers = { kotlin: { command: 'kotlin-ls', args: ['--stdio'], installHint: 'sdkman install kotlin', install: { command: 'sdk', args: ['install', 'kotlin'] } } }
    const shapes = ['darwin', 'linux', 'win32'].map((platform) => {
      const entry = buildRegistry(servers, platform).kotlin
      return { entry, spec: installSpecFor(entry, platform), display: displayInstallCommand(entry, platform) }
    })
    expect(shapes[0].entry).toEqual(shapes[1].entry)
    expect(shapes[1].entry).toEqual(shapes[2].entry)
    expect(shapes[0].spec).toEqual(shapes[1].spec)
    expect(shapes[1].spec).toEqual(shapes[2].spec)
    expect(shapes[0].display).toBe('sdk install kotlin')
    expect(shapes[2].display).toBe('sdk install kotlin')
  })

  it('still resolves the legacy install platform map and a bare single spec', () => {
    const legacy = {
      command: 'x-ls',
      install: { darwin: { command: 'brew', args: ['install', 'x'] }, default: { command: 'pkg', args: ['install', 'x'] } },
    }
    expect(installSpecFor(legacy, 'darwin')).toEqual({ command: 'brew', args: ['install', 'x'] })
    expect(installSpecFor(legacy, 'linux')).toEqual({ command: 'pkg', args: ['install', 'x'] })
    expect(displayInstallCommand(legacy, 'win32')).toBe('pkg install x')
    // D7: a spec without args is a SPEC, not a platform map
    const bare = { command: 'y-ls', install: { command: 'pkg' } }
    expect(installSpecFor(bare, 'win32')).toEqual({ command: 'pkg' })
    expect(displayInstallCommand(bare, 'win32')).toBe('pkg')
  })

  it('round-trips file URIs', () => {
    expect(pathToUri('/tmp/a b/x.ts')).toBe('file:///tmp/a%20b/x.ts')
    expect(uriToPath('file:///tmp/a%20b/x.ts')).toBe('/tmp/a b/x.ts')
  })

  it('strips the leading slash on win32 drive-letter URIs only', () => {
    expect(uriToPath('file:///C:/ws/a.ts')).toBe('C:/ws/a.ts')
    expect(uriToPath('file:///c:/ws/a.ts')).toBe('c:/ws/a.ts')
    // POSIX paths (no drive-letter shape) keep their leading slash
    expect(uriToPath('file:///tmp/a%20b/x.ts')).toBe('/tmp/a b/x.ts')
    expect(uriToPath('file:///home/u/x.ts')).toBe('/home/u/x.ts')
  })
})
