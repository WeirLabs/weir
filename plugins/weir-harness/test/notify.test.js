import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clearStatusBridge, emitSupervisionSettled, registerStatusProbe } from '../src/status/bridge.js'
import { emitTaskExecutionChanged } from '../src/status/task-events.js'
import { createAsk } from '../src/worktree/index.js'
import { describe, expect, it } from './helpers.js'
import {
  attentionOfToolCall,
  classifyTurnEnd,
  createCoalescer,
  DEFAULTS,
  isChildSession,
} from '../src/notify/policy.js'
import { clean, compose, formatDuration } from '../src/notify/messages.js'
import { buildCommand } from '../src/notify/commands.js'
import { createNotifier } from '../src/notify/notifier.js'
import { apply, usesPageDelivery, wire } from '../src/notify/index.js'

describe('classifyTurnEnd', () => {
  const cases = [
    { name: 'completed', reason: { kind: 'completed' }, expected: { kind: 'completed' } },
    { name: 'error carries the failure message', reason: { kind: 'error', error: { message: 'rate limited', code: 'x' } }, expected: { kind: 'failed', detail: 'rate limited' } },
    { name: 'error without a message', reason: { kind: 'error', error: {} }, expected: { kind: 'failed' } },
    { name: 'blocked', reason: { kind: 'blocked' }, expected: { kind: 'stopped', detail: 'blocked' } },
    { name: 'max-tokens', reason: { kind: 'max-tokens' }, expected: { kind: 'stopped', detail: 'max-tokens' } },
    { name: 'hook abort', reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'policy' } }, expected: { kind: 'stopped', detail: 'hook' } },
    { name: 'user abort is silent', reason: { kind: 'aborted', reason: { kind: 'user' } }, expected: { kind: 'none' } },
    { name: 'parent abort is silent', reason: { kind: 'aborted', reason: { kind: 'parent' } }, expected: { kind: 'none' } },
    { name: 'disposed abort is silent', reason: { kind: 'aborted', reason: { kind: 'disposed' } }, expected: { kind: 'none' } },
    { name: 'abort without a cause is silent', reason: { kind: 'aborted' }, expected: { kind: 'none' } },
    { name: 'interrupted is silent', reason: { kind: 'interrupted' }, expected: { kind: 'none' } },
    { name: 'forked is silent', reason: { kind: 'forked' }, expected: { kind: 'none' } },
    { name: 'unknown kind is silent', reason: { kind: 'some-new-kind' }, expected: { kind: 'none' } },
    { name: 'missing reason is silent', reason: undefined, expected: { kind: 'none' } },
  ]
  for (const { name, reason, expected } of cases) {
    it(name, () => {
      expect(classifyTurnEnd(reason)).toEqual(expected)
    })
  }
})

describe('isChildSession', () => {
  it('recognises delegated children by origin or parent', () => {
    expect(isChildSession({ header: { origin: 'subagent' } })).toBe(true)
    expect(isChildSession({ header: { parentSession: 'root' } })).toBe(true)
    expect(isChildSession({ header: {} })).toBe(false)
    expect(isChildSession(undefined)).toBe(false)
  })
})

describe('attentionOfToolCall', () => {
  it('extracts the first question of ask_user_question', () => {
    const args = JSON.stringify({ questions: [{ id: 'a', question: '  Which database?  ' }, { id: 'b', question: 'second' }] })
    expect(attentionOfToolCall('ask_user_question', args)).toEqual({ kind: 'question', question: 'Which database?' })
  })

  it('degrades to a bare question on unusable arguments', () => {
    expect(attentionOfToolCall('ask_user_question', '{not json')).toEqual({ kind: 'question' })
    expect(attentionOfToolCall('ask_user_question', '{"questions":[]}')).toEqual({ kind: 'question' })
  })

  it('maps exit_plan_mode to plan review and ignores other tools', () => {
    expect(attentionOfToolCall('exit_plan_mode', '{"plan":"# x"}')).toEqual({ kind: 'plan' })
    expect(attentionOfToolCall('bash', '{}')).toBeUndefined()
  })
})

describe('createCoalescer', () => {
  it('drops a repeat inside the window and accepts again after it', () => {
    let time = 1000
    const coalescer = createCoalescer(3000, () => time)
    expect(coalescer.accept('s:approval')).toBe(true)
    time = 2500
    expect(coalescer.accept('s:approval')).toBe(false)
    expect(coalescer.accept('s:question')).toBe(true)
    time = 4000
    expect(coalescer.accept('s:approval')).toBe(true)
  })

  it('restarts the window only from an accepted hit', () => {
    let time = 0
    const coalescer = createCoalescer(1000, () => time)
    expect(coalescer.accept('k')).toBe(true)
    time = 900
    expect(coalescer.accept('k')).toBe(false)
    time = 1100
    expect(coalescer.accept('k')).toBe(true)
  })
})

describe('message composition', () => {
  it('flattens whitespace and control characters and truncates on a code point', () => {
    expect(clean('a\n\tb\u0007  c', 20)).toBe('a b c')
    expect(clean('x'.repeat(10), 5)).toBe('xxxx…')
    expect(Array.from(clean('😀'.repeat(10), 4))).toHaveLength(4)
    expect(clean(undefined, 5)).toBe('')
  })

  it('formats durations', () => {
    expect(formatDuration(45_000)).toBe('45s')
    expect(formatDuration(130_000)).toBe('2m 10s')
    expect(formatDuration(120_000)).toBe('2m')
    expect(formatDuration(3_900_000)).toBe('1h 5m')
  })

  it('composes each kind with the session label verbatim', () => {
    expect(compose({ type: 'completed', durationMs: 130_000 }, '修复登录')).toEqual({
      title: 'Task finished', body: '修复登录 — finished in 2m 10s', urgent: false,
    })
    expect(compose({ type: 'approval', toolName: 'bash' }, 'T').body).toBe('T — wants to use bash')
    expect(compose({ type: 'question', question: 'Which database?' }, 'T').body).toBe('T — Which database?')
    expect(compose({ type: 'plan' }, 'T').title).toBe('Plan ready for review')
    expect(compose({ type: 'failed', detail: 'boom' }, 'T')).toEqual({ title: 'Task failed', body: 'T — boom', urgent: true })
    expect(compose({ type: 'stopped', detail: 'max-tokens' }, 'T').body).toBe('T — reached the output limit')
  })

  it('omits the separator when the session has no label', () => {
    expect(compose({ type: 'approval' }, '').body).toBe('waiting for your approval')
  })

  it('bounds the body length', () => {
    const note = compose({ type: 'question', question: 'q'.repeat(500) }, 't'.repeat(500))
    expect(Array.from(note.body).length <= 160).toBe(true)
  })
})

describe('platform commands', () => {
  const note = { title: 'Approval needed', body: '-rf "quoted" $(whoami) \\ — wants bash', urgent: true }

  it('macOS passes text as argv, never inside script source', () => {
    const command = buildCommand('darwin', note, { sound: true })
    expect(command.file).toBe('osascript')
    const source = command.args.filter((_, index) => command.args[index - 1] === '-e').join('\n')
    expect(source).toContain('item 2 of argv')
    expect(source.includes('quoted')).toBe(false)
    expect(source).toContain('sound name "Glass"')
    expect(command.args.slice(-2)).toEqual([note.title, note.body])
    expect(command.args[command.args.length - 2].startsWith('-')).toBe(false)
  })

  it('macOS drops the sound clause when sound is off', () => {
    const command = buildCommand('darwin', note, { sound: false })
    expect(command.args.join(' ').includes('sound name')).toBe(false)
  })

  it('Linux ends option parsing before the text', () => {
    const command = buildCommand('linux', note, { sound: false })
    expect(command.file).toBe('notify-send')
    const dashes = command.args.indexOf('--')
    expect(command.args.slice(dashes + 1)).toEqual([note.title, note.body])
    expect(command.args).toContain('--urgency=normal')
    expect(buildCommand('linux', { ...note, urgent: false }, { sound: false }).args).toContain('--urgency=low')
  })

  it('Windows hands the text over through the environment with an encoded script', () => {
    const command = buildCommand('win32', note, { sound: false })
    expect(command.file).toBe('powershell.exe')
    expect(command.env).toEqual({ DSH_NOTIFY_TITLE: note.title, DSH_NOTIFY_BODY: note.body, DSH_NOTIFY_SILENT: '1',
      DSH_NOTIFY_AUMID: 'DeepSeek.Harness.Weir', DSH_NOTIFY_DISPLAY_NAME: 'DeepSeek Harness',
      DSH_NOTIFY_ICON_ICO: '', DSH_NOTIFY_ICON_PNG_URI: '', DSH_NOTIFY_ATTRIBUTION: 'DeepSeek Harness' })
    const encoded = command.args[command.args.indexOf('-EncodedCommand') + 1]
    const script = Buffer.from(encoded, 'base64').toString('utf16le')
    expect(script).toContain('$env:DSH_NOTIFY_TITLE')
    expect(script.includes('quoted')).toBe(false)
    expect(buildCommand('win32', note, { sound: true }).env.DSH_NOTIFY_SILENT).toBe('0')
    // the OS switch is the only synchronous failure signal in WinRT
    expect(script).toContain('$notifier.Setting')
    expect(script).toContain('exit 3')
    expect(script).toContain('$notifier.Show($toast)')
    expect(script.includes(').Show(')).toBe(false)
  })

  it('has no command for unsupported platforms', () => {
    expect(buildCommand('freebsd', note, { sound: true })).toBeUndefined()
  })
})

describe('createNotifier', () => {
  const note = { title: 'T', body: 'B', urgent: false }

  it('starts the platform command with a timeout and merges command env over the base env', () => {
    const calls = []
    const notifier = createNotifier({
      platform: 'win32',
      env: { PATH: 'p' },
      execFile: (file, args, options, callback) => {
        calls.push({ file, options })
        callback(null)
      },
    })
    expect(notifier.supported).toBe(true)
    expect(notifier.send(note, { sound: true })).toBe(true)
    expect(calls[0].file).toBe('powershell.exe')
    expect(calls[0].options.timeout).toBeGreaterThan(0)
    expect(calls[0].options.env.PATH).toBe('p')
    expect(calls[0].options.env.DSH_NOTIFY_TITLE).toBe('T')
  })

  it('warns once per cause when the tool is missing and never throws', () => {
    const warnings = []
    const notifier = createNotifier({
      platform: 'linux',
      logger: { warn: (message) => warnings.push(message) },
      execFile: (_file, _args, _options, callback) => callback(Object.assign(new Error('spawn notify-send ENOENT'), { code: 'ENOENT' })),
    })
    notifier.send(note, { sound: false })
    notifier.send(note, { sound: false })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('notify-send')
  })

  it('survives a synchronous spawn failure', () => {
    const warnings = []
    const notifier = createNotifier({
      platform: 'darwin',
      logger: { warn: (message) => warnings.push(message) },
      execFile: () => { throw new Error('EPERM') },
    })
    expect(notifier.send(note, { sound: false })).toBe(false)
    expect(warnings).toHaveLength(1)
  })

  it('reports an unsupported platform without starting anything', () => {
    let started = false
    const warnings = []
    const notifier = createNotifier({
      platform: 'aix',
      logger: { warn: (message) => warnings.push(message) },
      execFile: () => { started = true },
    })
    expect(notifier.supported).toBe(false)
    expect(notifier.send(note, { sound: false })).toBe(false)
    expect(started).toBe(false)
    expect(warnings).toHaveLength(1)
  })
})

describe('notify plugin wiring', () => {
  /** A controllable clock + timer so settle windows are deterministic. */
  function harness({ settings, config = {}, sessions = {} } = {}) {
    const handlers = {}
    const sent = []
    const timers = new Map()
    let nextTimer = 1
    let time = 1_000_000
    const ctx = {
      on: (name, handler) => {
        handlers[name] = handler
        return () => delete handlers[name]
      },
      get: (service) => {
        if (service === 'weirSettings' && settings) return { get: (key) => settings[key] }
        if (service === 'sessions') return { get: (id) => sessions[id] }
        return undefined
      },
      logger: { warn: () => {} },
    }
    const dispose = wire(ctx, config, {
      notifier: { send: (note, options) => { sent.push({ note, options }); return true } },
      now: () => time,
      setTimer: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id },
      clearTimer: (id) => timers.delete(id),
    })
    return {
      handlers, sent, timers, dispose,
      advance: (ms) => { time += ms },
      now: () => time,
      fire: () => { for (const [id, timer] of [...timers]) { timers.delete(id); timer.fn() } },
      emit: (session, type, data = {}, at = time) => handlers['session/event'](session, { type, data, time: at }),
    }
  }

  const root = { id: 'root', header: { cwd: '/work/project-x' } }

  it('holds a finished long turn for the settle window, then reports its duration', () => {
    const h = harness()
    h.emit(root, 'turn/start', { turn: 1 })
    h.advance(130_000)
    h.emit(root, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(h.sent).toHaveLength(0)
    expect([...h.timers.values()][0].ms).toBe(DEFAULTS.settleMs)
    h.fire()
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0].note.title).toBe('Task finished')
    expect(h.sent[0].note.body).toBe('project-x — finished in 2m 10s')
    expect(h.sent[0].options).toEqual({ sound: true })
  })

  it('skips a turn shorter than the minimum', () => {
    const h = harness()
    h.emit(root, 'turn/start')
    h.advance(5_000)
    h.emit(root, 'turn/end', { reason: { kind: 'completed' } })
    expect(h.timers.size).toBe(0)
    expect(h.sent).toHaveLength(0)
  })

  it('retracts the held completion when the agent runs again', () => {
    const h = harness()
    h.emit(root, 'turn/start')
    h.advance(60_000)
    h.emit(root, 'turn/end', { reason: { kind: 'completed' } })
    expect(h.timers.size).toBe(1)
    h.handlers['agent/status']({ agent: { id: 'root' }, status: 'running' })
    expect(h.timers.size).toBe(0)
    h.fire()
    expect(h.sent).toHaveLength(0)
  })

  it('retracts the held completion when a new turn starts', () => {
    const h = harness()
    h.emit(root, 'turn/start')
    h.advance(60_000)
    h.emit(root, 'turn/end', { reason: { kind: 'completed' } })
    h.emit(root, 'turn/start')
    expect(h.timers.size).toBe(0)
  })

  it('never reports a delegated child turn or a user abort', () => {
    const h = harness()
    const child = { id: 'kid', header: { origin: 'subagent', parentSession: 'root' } }
    h.emit(child, 'turn/start')
    h.advance(60_000)
    h.emit(child, 'turn/end', { reason: { kind: 'completed' } })
    h.emit(root, 'turn/start')
    h.advance(60_000)
    h.emit(root, 'turn/end', { reason: { kind: 'aborted', reason: { kind: 'user' } } })
    expect(h.timers.size).toBe(0)
    expect(h.sent).toHaveLength(0)
  })

  it('reports a failed turn as needing attention regardless of its length', () => {
    const h = harness()
    h.emit(root, 'turn/start')
    h.advance(1_000)
    h.emit(root, 'turn/end', { reason: { kind: 'error', error: { message: 'upstream 503', code: 'E' } } })
    h.fire()
    expect(h.sent[0].note).toEqual({ title: 'Task failed', body: 'project-x — upstream 503', urgent: true })
  })

  it('reports an approval request immediately and coalesces a burst', () => {
    const h = harness()
    h.emit(root, 'approval/asked', { id: 'a', toolName: 'bash' })
    h.emit(root, 'approval/asked', { id: 'b', toolName: 'write' })
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0].note.title).toBe('Approval needed')
    expect(h.sent[0].note.body).toBe('project-x — wants to use bash')
    h.advance(DEFAULTS.coalesceMs + 1)
    h.emit(root, 'approval/asked', { id: 'c', toolName: 'write' })
    expect(h.sent).toHaveLength(2)
  })

  it('attributes a child approval to its top-level session', () => {
    const titled = { id: 'root', header: { cwd: '/work/project-x' } }
    const child = { id: 'kid', header: { origin: 'subagent', parentSession: 'root' } }
    const h = harness({ sessions: { root: titled } })
    h.emit(child, 'approval/asked', { id: 'a', toolName: 'bash' })
    expect(h.sent[0].note.body).toBe('project-x — wants to use bash')
  })

  it('reports ask_user_question and exit_plan_mode as soon as the call is logged', () => {
    const h = harness()
    h.emit(root, 'tool/call', { name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ id: 'q', question: 'Which database?' }] }) })
    expect(h.sent[0].note).toEqual({ title: 'Question for you', body: 'project-x — Which database?', urgent: true })
    h.emit(root, 'tool/call', { name: 'exit_plan_mode', arguments: '{"plan":"# p"}' })
    expect(h.sent[1].note.title).toBe('Plan ready for review')
    h.emit(root, 'tool/call', { name: 'bash', arguments: '{}' })
    expect(h.sent).toHaveLength(2)
  })

  it('delivers a worktree decision-card question immediately with the trimmed text', () => {
    const h = harness()
    h.handlers['worktree/question'](root, { question: '  Merge lane "Fix login" into main?  ' })
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0].note).toEqual({ title: 'Question for you', body: 'project-x — Merge lane "Fix login" into main?', urgent: true })
  })

  it('degrades to a bare question when the worktree payload carries no usable text', () => {
    const h = harness()
    h.handlers['worktree/question'](root, null)
    h.handlers['worktree/question'](root, { question: '   ' })
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0].note).toEqual({ title: 'Question for you', body: 'project-x — waiting for your answer', urgent: true })
  })

  it('drops the worktree question when onAttention is off', () => {
    const h = harness({ settings: { notify: { onAttention: false } } })
    h.handlers['worktree/question'](root, { question: 'Abandon lane "Fix login"?' })
    expect(h.sent).toHaveLength(0)
  })

  it('a throwing notifier never escapes the worktree question listener', () => {
    const handlers = {}
    const warnings = []
    wire(
      { on: (name, handler) => { handlers[name] = handler }, get: () => undefined, logger: { warn: (message) => warnings.push(message) } },
      {},
      { notifier: { send: () => { throw new Error('boom') } } },
    )
    handlers['worktree/question']({ id: 's' }, { question: 'q' })
    expect(warnings.some((message) => message.includes('boom'))).toBe(true)
  })

  it('a delegated child cannot raise a question notification', () => {
    const h = harness()
    const child = { id: 'kid', header: { origin: 'subagent', parentSession: 'root' } }
    h.emit(child, 'tool/call', { name: 'ask_user_question', arguments: '{}' })
    expect(h.sent).toHaveLength(0)
  })

  it('ignores replayed history', () => {
    const h = harness()
    h.emit(root, 'approval/asked', { id: 'old', toolName: 'bash' }, h.now() - 10 * 60_000)
    expect(h.sent).toHaveLength(0)
  })

  it('honours the settings overlay live: master switch, kinds, sound and minimum', () => {
    const settings = { notify: { enabled: false } }
    const h = harness({ settings })
    h.emit(root, 'approval/asked', { id: 'a', toolName: 'bash' })
    expect(h.sent).toHaveLength(0)

    settings.notify = { enabled: true, onAttention: false, sound: false, minTurnSeconds: 0 }
    h.emit(root, 'approval/asked', { id: 'b', toolName: 'bash' })
    expect(h.sent).toHaveLength(0)
    h.emit(root, 'turn/start')
    h.advance(1_000)
    h.emit(root, 'turn/end', { reason: { kind: 'completed' } })
    h.fire()
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0].options).toEqual({ sound: false })

    settings.notify = { onComplete: false }
    h.emit(root, 'turn/start')
    h.advance(60_000)
    h.emit(root, 'turn/end', { reason: { kind: 'completed' } })
    expect(h.timers.size).toBe(0)
  })

  it('falls back to defaults for unusable setting values instead of throwing', () => {
    const h = harness({ settings: { notify: { enabled: 'yes', minTurnSeconds: -3, onAttention: 1 } } })
    h.emit(root, 'approval/asked', { id: 'a', toolName: 'bash' })
    expect(h.sent).toHaveLength(1)
  })

  it('drops pending notifications and listeners on dispose', () => {
    const h = harness()
    h.emit(root, 'turn/start')
    h.advance(60_000)
    h.emit(root, 'turn/end', { reason: { kind: 'completed' } })
    expect(h.timers.size).toBe(1)
    h.dispose()
    expect(h.timers.size).toBe(0)
    expect(Object.keys(h.handlers)).toHaveLength(0)
  })

  it('a throwing notifier never escapes the event listener', () => {
    const handlers = {}
    const warnings = []
    wire(
      { on: (name, handler) => { handlers[name] = handler }, get: () => undefined, logger: { warn: (message) => warnings.push(message) } },
      {},
      { notifier: { send: () => { throw new Error('boom') } } },
    )
    handlers['session/event']({ id: 's' }, { type: 'approval/asked', data: { toolName: 'bash' } })
    expect(warnings.some((message) => message.includes('boom'))).toBe(true)
  })

  it('apply returns a disposer and registers lifecycle listeners', () => {
    const handlers = {}
    const dispose = apply({ on: (name, handler) => { handlers[name] = handler }, get: () => undefined, logger: { warn: () => {} } }, {})
    expect(Object.keys(handlers).sort()).toEqual(['agent/disposed', 'agent/status', 'session/disposed', 'session/event', 'subagent/start', 'worktree/question'])
    expect(typeof dispose).toBe('function')
    dispose()
  })
})

describe('usesPageDelivery', () => {
  it('allows the page leg only where the page can also confirm a notification', () => {
    expect(usesPageDelivery('darwin')).toBe(true)
    expect(usesPageDelivery('linux')).toBe(true)
    expect(usesPageDelivery('win32')).toBe(false)
    expect(usesPageDelivery('freebsd')).toBe(false)
  })
})

describe('apply routing by platform', () => {
  /**
   * A ctx carrying the two seams `apply` uses: the cordis event registry and
   * the real `ctx.inject(['connection'])` permission-endpoint seam. Routes are
   * recorded and nothing spawns a process (no session event is emitted here).
   */
  function routedCtx() {
    const handlers = {}
    const paths = []
    const routes = new Map()
    const ctx = {
      on: (name, handler) => { handlers[name] = handler; return () => delete handlers[name] },
      get: () => undefined,
      logger: { warn: () => {} },
      inject: (services, callback) => {
        expect(services).toEqual(['connection'])
        const off = callback({
          connection: {
            fetch: {
              register: (route) => { paths.push(route.path); routes.set(route.path, route); return () => {} },
            },
          },
          logger: { warn: () => {} },
        })
        return typeof off === 'function' ? off : () => {}
      },
    }
    return { ctx, paths, routes, handlers }
  }
  const commonPaths = ['/api/weir-notify/permissions/action', '/api/weir-notify/permissions/status', '/api/weir-status/view', '/api/weir-status/sidebar']

  it('Windows registers status and permission endpoints without a page leg', async () => {
    const { ctx, paths, routes } = routedCtx()
    const dispose = apply(ctx, {}, { platform: 'win32' })
    expect([...paths].sort()).toEqual([...commonPaths].sort())
    expect(paths).not.toContain('/api/weir-notify/web/pull')
    expect(paths).not.toContain('/api/weir-notify/web/ack')
    // the injected platform reaches the endpoints, so the panel stays hidden there
    const status = await routes.get('/api/weir-notify/permissions/status').fetch({ json: async () => ({}) })
    expect((await status.json()).value).toEqual({ supported: false, platform: 'win32' })
    dispose()
  })

  it('macOS registers the page endpoints as well', () => {
    const { ctx, paths } = routedCtx()
    const dispose = apply(ctx, {}, { platform: 'darwin' })
    const expected = [...commonPaths, '/api/weir-notify/web/ack', '/api/weir-notify/web/pull']
    expect([...paths].sort()).toEqual(expected.sort())
    dispose()
  })

  it('the disposer tolerates the absent channel and shuts the listeners down', () => {
    const { ctx, handlers } = routedCtx()
    const dispose = apply(ctx, {}, { platform: 'win32' })
    expect(Object.keys(handlers).sort()).toEqual(['agent/disposed', 'agent/status', 'session/disposed', 'session/event', 'subagent/start', 'worktree/question'])
    dispose()
    expect(Object.keys(handlers)).toHaveLength(0)
  })
})

describe('notify routing through the web channel', () => {
  /** The wire() harness again, but with a recording channel instead of the system notifier. */
  function routed({ settings, sessions = {} } = {}) {
    const handlers = {}
    const channelSent = []
    const systemSent = []
    let time = 1_000_000
    const ctx = {
      on: (name, handler) => { handlers[name] = handler; return () => delete handlers[name] },
      get: (service) => {
        if (service === 'weirSettings' && settings) return { get: (key) => settings[key] }
        if (service === 'sessions') return { get: (id) => sessions[id] }
        return undefined
      },
      logger: { warn: () => {} },
    }
    wire(ctx, {}, {
      notifier: { send: (note, options) => { systemSent.push({ note, options }); return true } },
      channel: { send: (note) => { channelSent.push(note); return 'queued' } },
      now: () => time,
      setTimer: () => 1,
      clearTimer: () => {},
    })
    return {
      channelSent, systemSent,
      advance: (ms) => { time += ms },
      emit: (session, type, data = {}) => handlers['session/event'](session, { type, data, time }),
    }
  }
  const sessionA = { id: 'a', header: { cwd: '/work/a' } }
  const sessionB = { id: 'b', header: { cwd: '/work/b' } }

  it('sends through the channel with a tag, re-alert and the foreground policy, not directly', () => {
    const r = routed()
    r.emit(sessionA, 'approval/asked', { toolName: 'bash' })
    expect(r.systemSent).toHaveLength(0)
    expect(r.channelSent).toHaveLength(1)
    const note = r.channelSent[0]
    expect(note.title).toBe('Approval needed')
    expect(note.tag).toBe('weir:a:approval')
    expect(note.renotify).toBe(true)
    expect(note.sound).toBe(true)
    expect(note.foreground).toBe('skip')
  })

  it('uses the same tag for the same session and type, and different tags otherwise', () => {
    const r = routed()
    r.emit(sessionA, 'approval/asked', { toolName: 'bash' })
    r.advance(10_000)
    r.emit(sessionA, 'approval/asked', { toolName: 'write' })
    r.emit(sessionB, 'approval/asked', { toolName: 'bash' })
    r.emit(sessionA, 'tool/call', { name: 'exit_plan_mode', arguments: '{}' })
    const tags = r.channelSent.map((note) => note.tag)
    expect(tags[0]).toBe(tags[1])
    expect(tags[2]).not.toBe(tags[0])
    expect(tags[3]).not.toBe(tags[0])
    expect(new Set(tags).size).toBe(3)
  })

  it('tags a delegated child under its top-level session, so it merges with the parent', () => {
    const r = routed({ sessions: { a: sessionA } })
    const child = { id: 'kid', header: { origin: 'subagent', parentSession: 'a' } }
    r.emit(sessionA, 'approval/asked', { toolName: 'bash' })
    r.advance(10_000)
    r.emit(child, 'approval/asked', { toolName: 'bash' })
    expect(r.channelSent[0].tag).toBe(r.channelSent[1].tag)
  })

  it('passes the foreground setting through, live, and falls back to skip on a bad value', () => {
    const settings = { notify: { foreground: 'always' } }
    const r = routed({ settings })
    r.emit(sessionA, 'approval/asked', { toolName: 'bash' })
    expect(r.channelSent[0].foreground).toBe('always')
    settings.notify = { foreground: 'sometimes' }
    r.advance(10_000)
    r.emit(sessionA, 'approval/asked', { toolName: 'bash' })
    expect(r.channelSent[1].foreground).toBe('skip')
  })

  it('still honours the master switch before reaching the channel', () => {
    const r = routed({ settings: { notify: { enabled: false } } })
    r.emit(sessionA, 'approval/asked', { toolName: 'bash' })
    expect(r.channelSent).toHaveLength(0)
    expect(r.systemSent).toHaveLength(0)
  })

  it('keeps the host-side merge window, so a burst queues one note', () => {
    const r = routed()
    r.emit(sessionA, 'approval/asked', { toolName: 'bash' })
    r.emit(sessionA, 'approval/asked', { toolName: 'write' })
    expect(r.channelSent).toHaveLength(1)
  })

  it('without a channel it behaves as before: the system notifier directly', () => {
    const handlers = {}
    const systemSent = []
    wire({ on: (name, handler) => { handlers[name] = handler; return () => {} }, get: () => undefined, logger: { warn: () => {} } }, {}, {
      notifier: { send: (note) => { systemSent.push(note); return true } },
    })
    handlers['session/event']({ id: 'a', header: {} }, { type: 'approval/asked', data: { toolName: 'bash' }, time: Date.now() })
    expect(systemSent).toHaveLength(1)
  })
})

test('Windows custom identity sends data only and falls back through the same guarded Toast XML', () => {
  const note = { title: '"<&', body: '$(whoami)', urgent: true }
  const command = buildCommand('win32', note, { sound: false, branding: {
    aumid: 'DeepSeek.Test', displayName: 'Title & brand',
    icoPath: '\\\\?\\C:\\cache\\icon.ico', pngPath: 'C:\\cache space\\logo.png',
  } })
  const script = Buffer.from(command.args.at(-1), 'base64').toString('utf16le')
  assert.equal(command.env.DSH_NOTIFY_AUMID, 'DeepSeek.Test')
  assert.equal(command.env.DSH_NOTIFY_DISPLAY_NAME, 'Title & brand')
  assert.equal(command.env.DSH_NOTIFY_ATTRIBUTION, 'Title & brand')
  assert.equal(command.env.DSH_NOTIFY_ICON_ICO, 'C:\\cache\\icon.ico')
  assert.equal(command.env.DSH_NOTIFY_ICON_PNG_URI, 'file:///C:/cache%20space/logo.png')
  for (const key of ['TITLE', 'BODY', 'ICON_PNG_URI', 'ATTRIBUTION']) {
    assert.ok(script.includes(`::Escape($env:DSH_NOTIFY_${key})`))
  }
  for (const text of [note.body, note.title, command.env.DSH_NOTIFY_DISPLAY_NAME, command.env.DSH_NOTIFY_ICON_ICO]) assert.ok(!script.includes(text))
  assert.ok(script.includes('HKCU:\\Software\\Classes\\AppUserModelId\\$customAppId'))
  assert.match(script, /if \(\$env:DSH_NOTIFY_ICON_ICO\) \{\s+Set-ItemProperty -LiteralPath \$key -Name IconUri/)
  assert.match(script, /-Name DisplayName -Value \$env:DSH_NOTIFY_DISPLAY_NAME/)
  assert.match(script, /-Name IconBackgroundColor -Value '0'/)
  assert.match(script, /appLogoOverride/)
  assert.ok(!script.includes('hint-crop'))
  assert.match(script, /placement='attribution'/)
  assert.match(script, /try \{ \$setting = \$notifier\.Setting \} catch \{[^}]+0x80070490[^}]+\{ throw \}/)
  assert.match(script, /'DisabledForUser', 'DisabledForApplication', 'DisabledByGroupPolicy', 'DisabledByManifest'/)
  assert.match(script, /if \(\$disabled -contains "\$setting"\) \{[^}]+exit 3[^}]+\}\s+\$notifier\.Show\(\$toast\)/)
  assert.match(script, /Show-Toast \$customAppId\s+\} catch \{[^}]+Show-Toast '\{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7\}\\WindowsPowerShell\\v1.0\\powershell.exe'/)
})

test('Windows uses a completed background icon only for future deliveries and warns once for fallback', () => {
  const calls = [], warnings = []
  let resolved = 0, complete
  const notifier = createNotifier({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Test' }, logger: { warn: message => warnings.push(message) },
    execBranding: (file, args, options, callback) => { resolved++; complete = callback },
    execFile: (_file, _args, options, callback) => {
      calls.push(options.env.DSH_NOTIFY_ICON_ICO)
      callback(null, '', 'Custom toast identity failed; using PowerShell: cannot register\n')
    },
  })
  assert.equal(notifier.send({ title: 'T', body: 'B', urgent: false }, { sound: true }), true)
  assert.deepEqual(calls, [''])
  complete(null, JSON.stringify({ ico: true, png: false }))
  assert.equal(calls.length, 1)
  assert.equal(notifier.send({ title: 'T', body: 'B', urgent: false }, { sound: true }), true)
  assert.equal(resolved, 1)
  assert.deepEqual(calls, ['', 'C:\\Test\\DeepSeekHarness\\weir-notify\\dsh-icon.ico'])
  notifier.close()
  assert.equal(warnings.length, 1)
})

function orchestration(t, { preset = 'weir', config = {}, idleTask = true } = {}) {
  let time = 1_000_000, next = 1, jobListener
  const timers = new Map(), handlers = new Map(), agents = new Map(), jobs = [], notes = []
  const root = { id: 'root', status: 'idle', session: { id: 'root', header: { cwd: '/work/协作', agentPreset: preset } } }
  agents.set(root.id, root)
  if (idleTask) registerStatusProbe('todoDriver', ({ agent }) => agent === root ? { state: 'idle', unresolved: false } : null)
  const ctx = {
    on(name, run) { handlers.set(name, run); return () => handlers.delete(name) },
    get(key) {
      if (key === 'agentPresets') return { presetForSession: session => session.header.agentPreset }
      if (key === 'sessions') return { get: id => agents.get(id)?.session }
      if (key === 'agents') return { get: id => agents.get(id), list: () => [...agents.values()] }
      if (key === 'jobs') return { list: () => jobs, events: { subscribe(filter, listener) {
        assert.deepEqual(filter, { owners: 'all' })
        jobListener = listener
        return () => { jobListener = undefined }
      } } }
    },
  }
  const dispose = wire(ctx, config, {
    notifier: { send(note) { notes.push(note); return true } }, now: () => time,
    setTimer(fn, ms) { const id = next++; timers.set(id, { fn, ms, at: time + ms }); return id },
    clearTimer: id => timers.delete(id),
  })
  t.after(() => { dispose(); clearStatusBridge() })
  const emit = (type, data, session = root.session) => handlers.get('session/event')(session, { type, data, time })
  const status = (agent, value) => { agent.status = value; handlers.get('agent/status')({ agent, status: value }) }
  return { ctx, agents, handlers, jobs, notes, root, timers, emit, status, dispose, state: () => dispose.getNotifyState(root.id),
    advance(ms) {
      const end = time + ms
      while (timers.size) {
        const [id, timer] = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0]
        if (timer.at > end) break
        time = timer.at
        timers.delete(id)
        timer.fn()
      }
      time = end
    },
    add(id, status = 'running') {
      const child = { id, status, session: { id, header: { parentSession: root.id, origin: 'subagent' } } }
      agents.set(id, child)
      return child
    },
    start() { emit('turn/start') }, end() { emit('turn/end', { reason: { kind: 'completed' } }) },
    startJob(id, childId) {
      const job = { id, childId, owner: root.id, status: 'running', kind: 'subagent' }
      jobs.push(job)
      jobListener({ type: 'registered', job })
      return job
    },
    settleJob(job) { job.status = 'completed'; jobListener?.({ type: 'settled', job }) },
  }
}

test('Weir without a plan waits through slow compaction and finishes once after the handoff', t => {
  const h = orchestration(t)
  let compactionState = 'idle'
  registerStatusProbe('contextGuard', ({ agent, session }) =>
    agent === h.root && session === h.root.session ? { compactionState } : null)
  h.start()
  h.advance(20_000)
  h.end()
  compactionState = 'pending'
  h.advance(10_000)
  assert.deepEqual(h.notes, [])

  compactionState = 'idle'
  h.start()
  h.advance(5_000)
  h.end()
  h.advance(2 * DEFAULTS.settleMs)
  assert.deepEqual(h.notes.map(note => note.body), ['协作 — finished in 35s'])
})

test('blocked compaction does not report completion or suppress a new ordinary conversation', t => {
  const h = orchestration(t)
  let compactionState = 'blocked'
  registerStatusProbe('contextGuard', () => ({ compactionState }))
  h.start()
  h.advance(20_000)
  h.end()
  h.advance(DEFAULTS.settleMs)
  assert.deepEqual(h.notes, [])

  compactionState = 'idle'
  h.emit('user/message', { source: { kind: 'user' } })
  h.start()
  h.advance(20_000)
  h.end()
  h.advance(DEFAULTS.settleMs)
  assert.deepEqual(h.notes.map(note => note.body), ['协作 — finished in 20s'])
})

test('Weir keeps a cross-turn episode, deduplicates collaborators and retracts the fallback on wake', t => {
  const h = orchestration(t, { preset: 'weir-creative' })
  h.emit('user/message', { source: { kind: 'user' } })
  h.start()
  const job = h.startJob('job')
  const kid = h.add('kid')
  h.handlers.get('subagent/start')({ id: kid.id, parentSessionId: 'root' })
  job.childId = kid.id
  const shortForeground = h.add('foreground')
  h.handlers.get('subagent/start')({ id: shortForeground.id, parentSessionId: 'root' })
  h.agents.delete(shortForeground.id)
  h.advance(20_000)
  h.end()
  assert.equal(h.timers.size, 0)
  assert.equal(h.state().awaitingChildren, true)
  h.advance(70_000)
  h.settleJob(job)
  h.status(kid, 'idle')
  assert.equal([...h.timers.values()][0].ms, DEFAULTS.childSettleMs)
  h.state().subagentIds.clear()
  assert.equal(h.state().subagentIds.size, 2)
  h.status(h.root, 'running')
  assert.equal(h.timers.size, 0)
  assert.equal(h.state().awaitingChildren, false)
  h.emit('user/message', { source: { kind: 'subagent-settled' } })
  h.start()
  h.advance(5_000)
  h.end()
  h.status(h.root, 'idle')
  h.advance(DEFAULTS.settleMs)
  assert.deepEqual(h.notes.map(note => note.body), ['协作 — finished in 1m 35s (2 subagents)'])
  assert.equal(h.state().startedAt, null)
})

test('Weir fallback converges once after settlement with no wake, against total episode duration', t => {
  const h = orchestration(t, { config: { childSettleMs: 2500 } })
  h.start()
  const kid = h.add('kid')
  h.end()
  h.advance(15_000)
  h.agents.delete(kid.id)
  h.handlers.get('agent/disposed')({ agent: kid })
  assert.equal(h.timers.size, 1)
  h.advance(2499)
  assert.equal(h.notes.length, 0)
  h.advance(1)
  h.handlers.get('agent/disposed')({ agent: kid })
  h.advance(10_000)
  assert.deepEqual(h.notes.map(note => note.body), ['协作 — finished in 18s (1 subagent)'])
})

test('a supervised retry gap blocks completion until coordinator settlement', t => {
  const h = orchestration(t, { config: { minTurnSeconds: 0 } })
  const kid = h.add('kid', 'idle')
  const member = { id: kid.id, status: 'running', retries: 1 }
  registerStatusProbe('delegate', () => ({ children: [member], groups: [] }))
  h.start()
  h.end()
  h.status(kid, 'idle')
  h.advance(100_000)
  assert.equal(h.notes.length + h.timers.size, 0)
  member.status = 'blocked'
  emitSupervisionSettled('root', kid.id)
  h.advance(DEFAULTS.childSettleMs)
  assert.match(h.notes[0].body, /1 subagent/)
})

test('bash daemons and idle residents do not block or inflate collaborator count', t => {
  const h = orchestration(t)
  h.jobs.push({ kind: 'bash', status: 'running', id: 'daemon' })
  h.add('resident', 'idle')
  h.start()
  h.advance(20_000)
  h.end()
  h.advance(DEFAULTS.settleMs)
  assert.deepEqual(h.notes.map(note => note.body), ['协作 — finished in 20s'])
})

test('non-Weir completion ignores live children and preserves single-turn timing', t => {
  const h = orchestration(t, { preset: 'standard' })
  h.emit('user/message', { source: { kind: 'user' } })
  h.advance(30_000)
  h.start()
  h.startJob('active')
  h.add('kid')
  h.advance(20_000)
  h.end()
  h.advance(DEFAULTS.settleMs)
  assert.deepEqual(h.notes.map(note => note.body), ['协作 — finished in 20s'])
  assert.equal(h.state(), null)
})

test('attention bypasses an active job and exact answers clear only their own pending prompt', async t => {
  const h = orchestration(t)
  h.start()
  const kid = h.add('kid')
  h.startJob('active')
  h.emit('approval/asked', { id: 'a', toolName: 'bash' }, kid.session)
  h.emit('tool/call', { name: 'exit_plan_mode', callId: 'b', arguments: '{}' })
  assert.equal(h.state().waitingUser, true)
  h.emit('approval/decided', { id: 'a' }, kid.session)
  assert.equal(h.state().waitingUser, true)
  h.emit('tool/result', { callId: 'b' })
  assert.equal(h.state().waitingUser, false)
  let answer
  const ask = createAsk({ get: () => ({ ask: () => new Promise(resolve => { answer = resolve }) }),
    emit: (key, ...args) => h.handlers.get(key)(...args) })
  const waiting = ask(h.root, [{ id: 'merge', question: 'Merge?' }])
  assert.equal(h.state().waitingUser, true)
  answer({ answers: [] })
  await waiting
  assert.equal(h.state().waitingUser, false)
  h.emit('turn/end', { reason: { kind: 'error', error: { message: '503' } } })
  assert.equal(h.notes.length, 3)
  h.advance(DEFAULTS.settleMs)
  assert.deepEqual(h.notes.map(note => note.title), ['Approval needed', 'Plan ready for review', 'Question for you', 'Task failed'])
  assert.equal(h.state().lastOutcome, 'failed')
})

for (const clear of ['abort', 'session/disposed']) {
  test(`Weir ${clear} clears episode and fallback timer`, t => {
    const h = orchestration(t, { config: { minTurnSeconds: 0 } })
    h.start()
    const job = h.startJob('j', 'j-child')
    h.end()
    h.settleJob(job)
    assert.equal(h.timers.size, 1)
    if (clear === 'abort') h.emit('turn/end', { reason: { kind: 'aborted', reason: { kind: 'user' } } })
    else h.handlers.get(clear)(h.root.session)
    h.advance(100_000)
    assert.equal(h.state(), null)
    assert.equal(h.timers.size + h.notes.length, 0)
  })
}

test('a short Weir turn keeps its start time if a follow-up supersedes the quiet window', t => {
  const h = orchestration(t)
  h.start()
  h.advance(5_000)
  h.end()
  h.status(h.root, 'running')
  h.start()
  h.advance(10_000)
  h.end()
  h.status(h.root, 'idle')
  h.advance(DEFAULTS.settleMs)
  assert.deepEqual(h.notes.map(note => note.body), ['协作 — finished in 15s'])
})

test('a new child job invalidates the old fallback quiet window', t => {
  const h = orchestration(t, { config: { minTurnSeconds: 0 } })
  h.start()
  const first = h.startJob('first', 'first-child')
  h.end()
  h.settleJob(first)
  h.advance(1_500)
  const second = h.startJob('second', 'second-child')
  h.settleJob(second)
  h.advance(500)
  assert.equal(h.notes.length, 0)
  h.advance(1_500)
  assert.deepEqual(h.notes.map(note => note.body), ['协作 — finished in 4s (2 subagents)'])
})

function taskEpisode(t, options) {
  const h = orchestration(t, { ...options, idleTask: false })
  let task = { state: 'idle', unresolved: false }
  registerStatusProbe('todoDriver', ({ agent, sessionId, session }) =>
    agent === h.root && sessionId === h.root.id && session === agent.session ? task : null)
  return Object.assign(h, {
    change(state, unresolved = true) {
      task = { state, unresolved, source: 'timeline', retrying: state === 'retrying', enabled: true }
      emitTaskExecutionChanged(h.root)
    },
    fail() { h.emit('turn/end', { reason: { kind: 'error', error: { message: '429\nlimited' } } }) },
  })
}

for (const driverFirst of [true, false]) {
  for (const final of ['done', 'failed']) {
    test(`delayed retry to ${final}, driver first: ${driverFirst}`, t => {
      const h = taskEpisode(t)
      h.start()
      if (driverFirst) h.change('retrying')
      h.fail()
      if (!driverFirst) h.change('retrying')
      h.advance(30_000)
      assert.deepEqual(h.notes, [])
      assert.equal(h.timers.size, 0)
      h.start()
      if (final === 'failed') h.startJob('unrelated')
      h.change(final, final !== 'done')
      if (final === 'done') h.end()
      else h.fail()
      h.advance(90_000)
      h.change(final)
      h.advance(30_000)
      assert.deepEqual(h.notes.map(note => note.title), [final === 'done' ? 'Task finished' : 'Task failed'])
      assert.match(h.notes[0].body, final === 'done' ? /30s/ : /429 limited/)
    })
  }
}

for (const next of ['paused', 'stopped', 'revoked', 'failed']) {
  test(`a reserved retry becomes ${next} without another turn`, t => {
    const h = taskEpisode(t)
    h.start(); h.fail(); h.change('retrying'); h.advance(30_000)
    h.change(next); h.advance(60_000)
    assert.deepEqual(h.notes.map(n => n.title), next === 'failed' ? ['Task failed'] : [])
  })
}

test('failed reservation still alerts; an enabled driver is not a reservation', t => {
  const h = taskEpisode(t)
  h.start(); h.change('active'); h.fail(); h.advance(DEFAULTS.settleMs)
  assert.deepEqual(h.notes.map(n => n.title), ['Task failed'])
})

test('a real new question supersedes backoff and starts its own duration', t => {
  const h = taskEpisode(t)
  h.start(); h.fail(); h.change('retrying'); h.advance(30_000)
  h.emit('user/message', { source: { kind: 'user' } })
  h.change('idle', false); h.start(); h.end(); h.advance(30_000)
  assert.deepEqual(h.notes, [])
  h.start(); h.advance(20_000); h.end(); h.advance(DEFAULTS.settleMs)
  assert.deepEqual(h.notes.map(n => n.title), ['Task finished'])
})

for (const state of ['review', 'done', 'paused', 'stopped', 'unknown', 'revoked', 'waiting']) {
  test(`no fallback completion for ${state} with unresolved work`, t => {
    const h = taskEpisode(t, { preset: 'weir-creative' })
    h.start(); const job = h.startJob('bound'); h.end(); h.advance(30_000)
    h.settleJob(job); h.change(state); h.advance(30_000)
    assert.deepEqual(h.notes, [])
    if (state === 'review') {
      h.change('done', false); h.advance(DEFAULTS.settleMs)
      assert.deepEqual(h.notes.map(n => n.title), ['Task finished'])
    }
  })
}

for (const state of ['stalled', 'blocked']) {
  for (const mode of ['on', 'off', 'prompt']) {
    test(`${state} attention: ${mode}`, t => {
      const h = taskEpisode(t, { config: { onAttention: mode !== 'off', onComplete: false } })
      h.start()
      if (mode === 'prompt') h.emit('approval/asked', { id: 'a' })
      h.change(state); h.end(); h.advance(30_000); h.change(state); h.advance(30_000)
      assert.deepEqual(h.notes.map(n => n.title), mode === 'off' ? [] : [mode === 'on' ? 'Task stopped' : 'Approval needed'])
    })
  }
}

test('missing execution facts do not certify a completed Weir episode', t => {
  const h = orchestration(t, { idleTask: false })
  h.start(); h.advance(20_000); h.end(); h.advance(30_000)
  assert.deepEqual(h.notes, [])
  assert.equal(h.timers.size, 0)
})

test('paused episodes cannot complete on a later idle invalidation', t => {
  const h = taskEpisode(t)
  h.start(); h.advance(20_000); h.end(); h.change('paused'); h.advance(30_000)
  h.change('idle', false); h.advance(30_000)
  assert.deepEqual(h.notes, [])
})

test('disposing an instance retires its retry and ignores same-ID invalidation', t => {
  const h = taskEpisode(t)
  h.start(); h.fail(); h.change('retrying'); h.advance(30_000)
  h.handlers.get('agent/disposed')({ agent: h.root })
  h.agents.set('root', { ...h.root })
  h.change('failed'); h.advance(30_000)
  assert.deepEqual(h.notes, [])
  assert.equal(h.timers.size, 0)
})
