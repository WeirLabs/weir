import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { formatObservationPointer } from '../src/context-guard/observation-masking.js'
import { contextTrackerProjection } from '../src/context-guard/tracker.js'

// Use both the actual released definition and its released imports, without
// copying a previous bundle to disk or substituting its fold with a mock.
async function releasedTracker(tag) {
  const scheme = 'weir-release:'
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith(scheme)) return { url: specifier, shortCircuit: true }
      if (context.parentURL?.startsWith(scheme) && specifier.startsWith('.')) {
        return { url: new URL(specifier, context.parentURL).href, shortCircuit: true }
      }
      return next(specifier, context)
    },
    load(url, context, next) {
      if (!url.startsWith(scheme)) return next(url, context)
      const { hostname, pathname } = new URL(url)
      const source = execFileSync('git', ['show', `${hostname}:plugins/weir-harness/src${pathname}`], {
        cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8',
      })
      return { format: 'module', source, shortCircuit: true }
    },
  })
  try { return (await import(`${scheme}//${tag}/context-guard/tracker.js`)).contextTrackerProjection }
  finally { hooks.deregister() }
}

const oldKey = 'weirContextTracker'
const currentKey = 'weirContextTrackerV3'
const position = { turn: 1, step: 1 }
const text = text => [{ type: 'text', text }]
function result(session, name, args, body) {
  const callId = `call-${session.seq}`
  const call = session.append('tool/call', { ...position, name, arguments: JSON.stringify(args), callId })
  return session.append('tool/result', { ...position, message: { id: callId, role: 'tool', source: { kind: 'tool', callId },
    toolCallId: callId, content: text(body) } }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
}

// Opt-in like the installed observation-masking canary. No profile, model,
// persistence writes or Desktop app launch; SessionStore runs in memory.
const nativePackages = process.env.WEIR_MASK_NATIVE_PACKAGES
for (const [tag, oldVersion] of [['v2.7.3', 2], ['v2.7.4', 3]]) {
  test(`DSH keeps the current tracker separate from retained ${tag} and refolds history under its own key`, {
    skip: !process.versions.electron || !nativePackages,
  }, async t => {
    const load = name => import(`${nativePackages}/${name}/lib/index.js`)
    const { Context } = await load('cordis')
    const { SessionStore } = await load('dsh-session')
    const { SessionProjectionRegistry } = await load('dsh-session-projection')
    const released = await releasedTracker(tag)
    assert.equal(released.key, oldKey)
    assert.equal(released.stateVersion, oldVersion)
    assert.equal(Boolean(released.wire), oldVersion === 3)

    const ctx = new Context()
    const sessionsPlugin = ctx.plugin(SessionStore)
    await sessionsPlugin
    const registryPlugin = ctx.plugin(SessionProjectionRegistry)
    await registryPlugin
    t.after(async () => { await registryPlugin.dispose(); await sessionsPlugin.dispose() })
    const sessions = ctx.get('sessions')
    const projections = ctx.get('sessionProjections')
    const oldHandle = await projections.register(released)
    const retained = sessions.create('retained')
    retained.append('step/start', position)
    const original = result(retained, 'read', { file_path: 'retained.txt' }, 'original-body\n'.repeat(50))
    const pointer = formatObservationPointer({ toolName: 'read', originalSeq: original.seq, originalCharCount: 700, absoluteStep: 1 }, 5)
    retained.append([
      ['compaction/prune', { shadowedRange: { start: original.seq, end: original.seq }, shadowedSeqs: [original.seq], shadowedTokenCount: 175 }],
      ['tool/result', { ...original.data, message: { ...original.data.message, content: text(pointer) } }, {
        surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq }, sourceEventSeqs: [original.seq],
      }],
    ])
    const history = JSON.stringify(retained.snapshotEvents())
    const checkpoint = JSON.parse(JSON.stringify(projections.checkpoint(retained)))
    const oldState = oldHandle.stateOf(retained)
    assert.deepEqual(Object.keys(checkpoint), [oldKey])
    assert.equal(checkpoint[oldKey].ver, oldVersion)
    const oldWire = projections.snapshot(retained).values
    assert.deepEqual(Object.keys(oldWire), oldVersion === 2 ? [] : [oldKey])

    const currentHandle = await projections.register(contextTrackerProjection)
    assert.deepEqual(Object.keys(projections.checkpoint(retained)).sort(), [oldKey, currentKey].sort())
    assert.equal(projections.checkpoint(retained)[currentKey].ver, 3)
    assert.strictEqual(oldHandle.stateOf(retained), oldState)
    assert.notStrictEqual(currentHandle.stateOf(retained), oldState)
    const currentWire = projections.snapshot(retained, [currentKey]).values[currentKey]
    assert.equal(currentWire.summary.maskedCount, 1)
    assert.equal(currentWire.batches[0].items[0].originalSeq, original.seq)
    assert.deepEqual(projections.snapshot(retained, [oldKey]).values, oldWire)
    assert.deepEqual(projections.viewCheckpoint(checkpoint), oldWire)
    assert.equal(projections.restoreFloor(checkpoint), 0, 'a legacy row is never a current seed, even when its version is 3')
    const events = JSON.parse(history)
    const restore = (rows, events, base) => projections.restore(rows, events, base, retained.header, retained.inheritedEventCount)
    const replay = restore(checkpoint, events, 0)
    assert.deepEqual(replay.snapshot.values, { ...oldWire, [currentKey]: currentWire })
    assert.deepEqual(replay.checkpoint[oldKey], checkpoint[oldKey])
    assert.deepEqual(replay.checkpoint[currentKey].val, currentHandle.stateOf(retained))
    assert.equal(JSON.stringify(retained.snapshotEvents()), history)

    const fresh = sessions.create('fresh')
    result(fresh, 'read', { file_path: 'fresh.txt' }, 'fresh-body')
    assert.deepEqual(oldHandle.stateOf(fresh).readPaths, ['fresh.txt'])
    assert.deepEqual(currentHandle.stateOf(fresh).readPaths, ['fresh.txt'])
    assert.equal(projections.snapshot(fresh).values[currentKey].summary.maskedCount, 0)
    await oldHandle.dispose()
    assert.deepEqual(projections.snapshot(retained).values, { [currentKey]: currentWire })
    assert.deepEqual(restore(checkpoint, events, 0).snapshot.values, { [currentKey]: currentWire })
    result(retained, 'reread_observation', { seq: original.seq }, 'original-body\n'.repeat(50))
    const tailFloor = projections.restoreFloor(replay.checkpoint)
    assert.ok(tailFloor > 0, 'the matching current checkpoint can resume from a suffix')
    const resumed = restore(replay.checkpoint, retained.snapshotEvents().slice(tailFloor), tailFloor)
    assert.deepEqual(resumed.snapshot.values, projections.snapshot(retained).values)
    assert.deepEqual(resumed.snapshot.values[currentKey].rereadSeqs, [original.seq])
    assert.equal(JSON.stringify(retained.snapshotEvents().slice(0, events.length)), history)
  })
}
