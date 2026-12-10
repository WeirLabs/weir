import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export const contents = '/Applications/DeepSeek Harness.app/Contents'
export const binary = join(contents, 'MacOS/DeepSeek Harness')
export const cli = join(contents, 'Resources/runtime/cli/bin/dsh')
const hostEntry = '/dsh-desktop-host/lib/index.js'
export const redact = value => String(value).replace(/([?&]token=)[^\s&"']+/g, '$1[redacted]')

export async function reservePort() {
  // Ask Darwin for an ephemeral port. After release, live lsof ownership is
  // the gate, not the assumption that the port stayed free.
  const server = createServer()
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    assert.notEqual(port, 59720, 'Reserved personal Desktop port')
    return port
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

function listeners(port) {
  assert(Number.isInteger(port) && port > 0 && port <= 65535 && port !== 59720, 'Unsafe port')
  const result = spawnSync('/usr/sbin/lsof', ['-nP', '-iTCP:' + port, '-sTCP:LISTEN', '-Fpni'], { encoding: 'utf8', timeout: 5000 })
  assert(!result.error && [0, 1].includes(result.status) && !result.stderr, `lsof failed on ${port}`)
  assert.equal(result.status, result.stdout ? 0 : 1, 'Incomplete listener inventory')
  let pid
  return result.stdout.trim().split('\n').flatMap(line => {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    return line.startsWith('n') ? [{ pid, address: line.slice(1) }] : []
  })
}

function processes() {
  const output = execFileSync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,pgid=,stat=,lstart=,command='], { encoding: 'utf8', timeout: 5000 })
  return output.split('\n').flatMap(line => {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(.*)$/)
    return m && !m[4].startsWith('Z') ? [{ pid: +m[1], ppid: +m[2], pgid: +m[3], started: m[5], command: m[6] }] : []
  })
}
const sameProcess = (a, b) => Boolean(a && b && a.pid === b.pid && a.started === b.started && a.command === b.command)

export function launchDesktop({ root, profile, userData, leaseSocket, env, port, save, phase = 'desktop' }) {
  const log = join(root, `${phase}.log`)
  const args = [`--user-data-dir=${userData}`, '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${port}`, '--lang=en-US']
  assert.deepEqual(listeners(port), [], 'CDP port already occupied')
  assert(!existsSync(leaseSocket), 'Isolated lease socket already occupied')
  const child = spawn(binary, args, { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let error
  child.on('error', cause => { error = cause })
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8')
    // Never save the Host startup bearer, even if it spans stream chunks.
    let pending = ''
    stream.on('data', chunk => {
      pending += chunk
      const newline = pending.lastIndexOf('\n')
      if (newline < 0) return
      appendFileSync(log, redact(pending.slice(0, newline + 1)))
      pending = pending.slice(newline + 1)
    })
    stream.on('end', () => { if (pending) appendFileSync(log, redact(pending)) })
  }
  const owned = new Map()
  const hostPorts = new Set()
  const alive = (row, table) => table.some(candidate => sameProcess(candidate, row))
  const census = () => {
    const table = processes()
    const main = table.find(row => row.pid === child.pid && row.ppid === process.pid && row.pgid === child.pid &&
      row.command.startsWith(binary + ' ') && args.every(arg => row.command.includes(arg)))
    const remember = row => owned.set(row.pid, row)
    if (main && (!owned.has(main.pid) || sameProcess(main, owned.get(main.pid)))) remember(main)
    let changed
    do {
      changed = false
      for (const row of table) {
        if (owned.has(row.pid)) continue
        if (main && row.pgid === main.pid || alive(owned.get(row.ppid), table)) {
          remember(row)
          changed = true
        }
      }
    } while (changed)
    return [...owned.values()].filter(row => alive(row, table))
  }
  const loopbackOwned = (value, owner) => {
    const live = listeners(value)
    if (!live.length) return null
    assert.deepEqual(live, [{ pid: owner.pid, address: `127.0.0.1:${value}` }], 'Unexpected listener owner or bind address; refusing connection')
    return live[0]
  }
  const readHostPorts = () => {
    const text = existsSync(log) ? readFileSync(log, 'utf8') : ''
    for (const match of text.matchAll(/dsh web: http:\/\/127\.0\.0\.1:(\d+)\//g)) {
      if (+match[1] !== 59720) hostPorts.add(+match[1])
    }
    return [...hostPorts]
  }
  function identity() {
    if (error || child.exitCode !== null || child.signalCode !== null) throw error ?? new Error('Isolated Desktop exited')
    const rows = census()
    const main = rows.find(row => row.pid === child.pid)
    if (!main) return null
    const hosts = rows.filter(row => row.ppid === main.pid && row.command.includes(hostEntry) && row.command.includes(profile))
    if (hosts.length !== 1) return null
    const host = hosts[0]
    const hostPort = readHostPorts().at(-1)
    if (!hostPort || hostPort === port) return null
    const cdpListener = loopbackOwned(port, main)
    const hostListener = loopbackOwned(hostPort, host)
    return cdpListener && hostListener ? { main, host, cdpListener, hostListener, hostPort } : null
  }
  const cleanupFacts = () => ({
    owned: [...owned.values()], remaining: census(),
    cdpPort: port, cdpListeners: listeners(port),
    hostListeners: readHostPorts().map(value => ({ port: value, listeners: listeners(value) })),
    leaseSocket, leaseSocketRemains: existsSync(leaseSocket), exit: { code: child.exitCode, signal: child.signalCode },
  })
  const assertClean = cleanup => assert(!cleanup.remaining.length && !cleanup.cdpListeners.length &&
    cleanup.hostListeners.every(item => !item.listeners.length) && !cleanup.leaseSocketRemains, 'Owned Desktop cleanup not confirmed')
  return {
    identity,
    async quitForRestart() {
      const owner = identity()
      assert(owner && alive(owner.main, processes()), 'Will not quit an unproven Desktop')
      // A normal Cocoa quit request by PID. No app-name resolution, global
      // keystroke, forced exit, or request to restart the user's Desktop.
      const script = `ObjC.import('AppKit');
        const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${owner.main.pid});
        if (ObjC.unwrap(app.executableURL.path) !== ${JSON.stringify(binary)} || !app.terminate) throw Error('Owned Desktop refused quit');`
      const output = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { encoding: 'utf8', timeout: 5000, cwd: root, env })
      const deadline = Date.now() + 15_000
      while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) await delay(100)
      if (child.exitCode === 0 && child.signalCode === null) {
        // The detached Weir broker outlives Desktop and self-exits on its
        // stock 60s idle timer. Wait for its real exit/socket cleanup too.
        const drained = Date.now() + 75_000
        while ((census().length || existsSync(leaseSocket)) && Date.now() < drained) await delay(250)
      }
      const cleanup = cleanupFacts()
      save('restart-quit.json', { owner, method: 'NSRunningApplication.terminate', output, ...cleanup })
      assert.deepEqual(cleanup.exit, { code: 0, signal: null }, 'Isolated Desktop did not quit normally; refusing relaunch')
      assertClean(cleanup)
    },
    async stop() {
      const signals = []
      const signal = (row, name) => {
        if (!alive(row, processes())) return
        try {
          process.kill(row.pid, name)
          signals.push({ pid: row.pid, started: row.started, signal: name })
        } catch (cause) { if (cause.code !== 'ESRCH') throw cause }
      }
      const main = census().find(row => row.pid === child.pid)
      if (main) signal(main, 'SIGTERM')
      for (const fallback of ['SIGTERM', 'SIGKILL', null]) {
        const deadline = Date.now() + 4000
        while (census().length && Date.now() < deadline) await delay(100)
        if (fallback) for (const row of census()) signal(row, fallback)
      }
      const cleanup = { ...cleanupFacts(), signals }
      save('cleanup.json', cleanup)
      assertClean(cleanup)
    },
  }
}
