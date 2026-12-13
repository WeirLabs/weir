// Scenario: blackboard-fork — fork blackboard seeding end to end. The probe
// seeds two entries on the main session's durable root board (one promoted,
// both carrying usage counts), forks the session through the real host path
// (`session/fork` dispatched by the gateway into the Session Controller), and
// asserts the fork's board opened as a one-time snapshot of the source root
// board: entries, counts, supersession and the promotion marker cross;
// volatile tokens and subscriptions never do. The source board keeps exactly
// its own entries, and the seeded fork board serves product reads.
//
// It also pins the host's actual fork shape, so a host change that drops
// provenance again fails loudly here instead of silently emptying fork boards:
// the seeded child has no parentSession, on RC1 or in legacy recordings.
import { lastOfRole, textChunks, toolCallChunks } from '../mock-kit.js'

const id = 'blackboard-fork'
const prompt = 'blackboard-fork-probe'

function decide(_options, obs) {
  if (!obs.toolNames.includes('blackboard_fork_check')) return textChunks('blackboard fork probe surface not ready')
  if (/^Error[: ]/.test(lastOfRole(_options, 'tool'))) return textChunks('blackboard fork acceptance failed')
  if (obs.transcript.includes('BLACKBOARD_FORK_CHECK')) return textChunks('blackboard fork seeding verified')
  return toolCallChunks('blackboard_fork_check', {})
}

function assert(run) {
  const row = run.records.find(record => record.kind === 'blackboard-fork-check')
  run.check('headless run exited cleanly', run.code === 0, `code=${run.code} stderr=${run.stderr.slice(-400)}`)
  run.check('the flow completed', run.stdout.includes('blackboard fork seeding verified'), run.stdout.slice(-400))
  run.check('the fork probe tapped its report', Boolean(row), JSON.stringify(run.records.slice(-5)))
  run.check('the fork board is rooted at the fork itself at revision 0', Boolean(row) && row.rootSessionId === row.forkId && row.revision === 0, JSON.stringify(row))
  run.check('seeded entries carry bodies, counts and the promotion marker', row?.knowledge?.content === 'durable body' && row?.knowledge?.readCount === 1 && row?.knowledge?.promoted?.destination === 'runtime-map' && row?.editable?.content === 'editable body' && row?.editable?.subscribeCount === 1, JSON.stringify(row))
  run.check('fork copies supersedes and derives supersededBy from the snapshot', row?.editable?.supersedes?.length === 1 && row.editable.supersedes[0] === 'knowledge' && row?.forkSupersededBy?.length === 1 && row.forkSupersededBy[0] === 'editable', JSON.stringify(row))
  run.check('no volatile authority or subscriptions cross the fork', row?.forkTokensEmpty === true && row?.forkSubscriptionsEmpty === true, JSON.stringify(row))
  run.check('the source board keeps exactly its own entries', JSON.stringify(row?.sourceKeys) === JSON.stringify(['editable', 'knowledge']), JSON.stringify(row))
  run.check('the seeded board serves product reads', row?.forkReadContent === 'durable body', JSON.stringify(row))
  run.check('the host forked a parentless seeded Session', row?.childHeader?.parentSession === null && row?.childHeader?.isSeeded === true, JSON.stringify(row?.childHeader))
  const meta = row?.forkMeta
  const keys = meta?.metaKeys
  const valid = meta?.method === 'createFromData'
    ? meta.mode === 'create' && meta.parentSession === null && meta.isSeeded === true
    : (meta?.method === 'create' || meta?.method === undefined) && Array.isArray(keys) && keys.includes('cwd') && keys.includes('isSeeded') && keys.every(key => ['agentPreset', 'cwd', 'isSeeded'].includes(key))
  run.check('the host fork passes a parentless seed to the agent registry', valid && meta.sessionId === row.forkId, JSON.stringify(meta))
}

// The observation key reuses the established `probeOk` convention (the
// blackboard/blackboard-persistence scenarios) so the trace record key union
// stays inside the pinned pre-migration set.
const observe = obs => ({ probeOk: (obs?.transcript ?? '').includes('BLACKBOARD_FORK_CHECK') })

export default { id, prompt, decide, observe, assert, env: { WEIR_IT_BLACKBOARD: '1', WEIR_IT_BLACKBOARD_FORK: '1' } }
